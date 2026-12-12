// The default-deny gate ( TASK-5285, plan 191 step 5.a, seam D4 ).
//
// THE DECISIVE TEST IS THE CANARY. A route registered with no auth decoration
// whatsoever must be refused. An opt-in guard passes every other assertion in
// this file and returns 200 here — this is the one check that tells the two
// designs apart.
//
// The first block needs no database. The second needs db-up and
// warmind-migrate ( 002 seeds the unactivated system row and one activated
// row ); its fresh-read test also needs DATABASE_URL_ADMIN, the only kind of
// writer the gate column is meant to have.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import '../src/env.js';
import { APP_DIR, requireEnv } from '../src/env.js';
import { buildApp } from '../src/app.js';
import { closeApi, connectApi, type Db } from '../src/db.js';
import { canUseApp, isDeveloper, PUBLIC_ROUTES, SESSION_COOKIE } from '../src/auth/gate.js';
import { activatedUserId, sessionCookie, systemUserId, TEST_SESSION_SECRET } from './session.js';

/** Build the app and add a route nobody decorated — the thing somebody forgets. */
function withCanary(db?: Db): FastifyInstance {
  const app = buildApp({ db, sessionSecret: TEST_SESSION_SECRET });
  app.get('/__canary', async () => ({ reached: true }));
  app.post('/__canary', async () => ({ reached: true }));
  return app;
}

async function inject(app: FastifyInstance, url: string, cookie?: string, method: 'GET' | 'POST' = 'GET') {
  return app.inject({ method, url, headers: cookie ? { cookie } : {} });
}

describe('canUseApp and isDeveloper', () => {
  it('canUseApp is the one field', () => {
    expect(canUseApp({ activated: true })).toBe(true);
    expect(canUseApp({ activated: false })).toBe(false);
    // Anything that is not literally true is not in.
    expect(canUseApp({ activated: 'true' as unknown as boolean })).toBe(false);
    expect(canUseApp({ activated: undefined as unknown as boolean })).toBe(false);
  });

  it('isDeveloper requires canUseApp first', () => {
    expect(isDeveloper({ activated: true, developer: true })).toBe(true);
    expect(isDeveloper({ activated: false, developer: true })).toBe(false);
    expect(isDeveloper({ activated: true, developer: false })).toBe(false);
  });
});

describe('the allowlist is short and complete', () => {
  it('names exactly the public routes and nothing else', () => {
    expect([...PUBLIC_ROUTES].sort()).toEqual(
      ['/assets/*', '/auth/callback', '/auth/login', '/auth/logout', '/health', '/pending'].sort(),
    );
  });
});

describe('with no database — nobody can be shown to be activated', () => {
  it('THE CANARY: an undecorated route is refused with no session', async () => {
    const app = withCanary();
    try {
      for (const method of ['GET', 'POST'] as const) {
        const res = await inject(app, '/__canary', undefined, method);
        expect(res.statusCode).toBe(401);
        expect(res.body).not.toContain('reached');
      }
    } finally {
      await app.close();
    }
  });

  it('/health and /pending stay public', async () => {
    const app = withCanary();
    try {
      expect((await inject(app, '/health')).statusCode).toBe(200);
      const p = await inject(app, '/pending');
      expect(p.statusCode).toBe(200);
      expect(p.headers['content-type']).toMatch(/text\/html/);
    } finally {
      await app.close();
    }
  });

  it('the allowlist cannot be spelled around: query strings and unknown paths', async () => {
    const app = withCanary();
    try {
      expect((await inject(app, '/__canary?/health')).statusCode).toBe(401);
      expect((await inject(app, '/health/../__canary')).statusCode).not.toBe(200);
      expect((await inject(app, '/no-such-route')).statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe('against the database — seeded rows and forged cookies', () => {
  let db: Db;
  let systemId: string;
  let activeId: string;

  beforeAll(async () => {
    db = connectApi(1);
    systemId = await systemUserId(db);
    activeId = await activatedUserId(db);
  });

  afterAll(async () => {
    if (db) await closeApi(db);
  });

  async function run<T>(fn: (app: FastifyInstance) => Promise<T>): Promise<T> {
    const app = withCanary(db);
    try {
      return await fn(app);
    } finally {
      await app.close();
    }
  }

  it('THE CANARY: no session is 401, the unactivated system row is 403, an activated row is let in', async () => {
    await run(async (app) => {
      expect((await inject(app, '/__canary')).statusCode).toBe(401);

      const sys = await inject(app, '/__canary', await sessionCookie(app, systemId));
      expect(sys.statusCode).toBe(403);
      expect(sys.json()).toEqual({ error: 'pending' });

      const ok = await inject(app, '/__canary', await sessionCookie(app, activeId));
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ reached: true });
    });
  });

  it('the real /api routes are behind the same gate', async () => {
    await run(async (app) => {
      expect((await inject(app, '/api/legislators')).statusCode).toBe(401);
      expect((await inject(app, '/api/ingest-runs', await sessionCookie(app, systemId))).statusCode).toBe(403);
      expect((await inject(app, '/api/legislators', await sessionCookie(app, activeId))).statusCode).toBe(200);
    });
  });

  it('a cookie that is unsigned, tampered, or signed with another secret is no session', async () => {
    await run(async (app) => {
      await app.ready();
      // The bare id, no signature — what a forger without the secret can make.
      expect((await inject(app, '/__canary', `${SESSION_COOKIE}=${activeId}`)).statusCode).toBe(401);
      // A valid signature for the system row, with the id swapped for the activated one.
      const signed = app.signCookie(systemId);
      const swapped = activeId + signed.slice(systemId.length);
      expect((await inject(app, '/__canary', `${SESSION_COOKIE}=${encodeURIComponent(swapped)}`)).statusCode).toBe(401);
      // Signed by a different app with a different secret.
      const other = buildApp({ db, sessionSecret: 'some-other-secret' });
      try {
        const foreign = await sessionCookie(other, activeId);
        expect((await inject(app, '/__canary', foreign)).statusCode).toBe(401);
      } finally {
        await other.close();
      }
      // A signed id that names no row.
      expect((await inject(app, '/__canary', await sessionCookie(app, '999999999999'))).statusCode).toBe(401);
    });
  });

  it('/pending renders for an unactivated user', async () => {
    await run(async (app) => {
      const res = await inject(app, '/pending', await sessionCookie(app, systemId));
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/text\/html/);
      expect(res.body).toContain('not let in yet');
    });
  });

  it('the flag is read from the row on every request, never from the cookie', async () => {
    const admin = postgres(requireEnv('DATABASE_URL_ADMIN'), { max: 1, onnotice: () => {} });
    let id: string | undefined;
    try {
      const [row] = await admin<{ id: string }[]>`
        INSERT INTO app_user (email) VALUES ('gate-fresh-read@warmind.invalid') RETURNING id::text AS id`;
      id = row!.id;
      await run(async (app) => {
        const cookie = await sessionCookie(app, id!);
        expect((await inject(app, '/__canary', cookie)).statusCode).toBe(403);
        await admin`UPDATE app_user SET activated = TRUE WHERE id = ${id!}`;
        expect((await inject(app, '/__canary', cookie)).statusCode).toBe(200); // same cookie
        await admin`UPDATE app_user SET activated = FALSE WHERE id = ${id!}`;
        expect((await inject(app, '/__canary', cookie)).statusCode).toBe(403); // revocation is immediate
      });
    } finally {
      if (id) await admin`DELETE FROM app_user WHERE id = ${id}`;
      await admin.end({ timeout: 5 });
    }
  });
});

describe('the gate field is read in exactly one source file', () => {
  it('`activated` appears in src/ only in src/auth/gate.ts', () => {
    const src = path.join(APP_DIR, 'src');
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const p = path.join(dir, f);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
    const hits = walk(src)
      .filter((f) => /\.(ts|js|mts|cts)$/.test(f))
      .filter((f) => /\bactivated\b/.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(src, f).split(path.sep).join('/'));
    expect(hits).toEqual(['auth/gate.ts']);
  });
});
