// Google sign-in, the agent half ( TASK-5286, plan 191 step 5.b, seams D3 + D4 ).
//
// THE OIDC CLIENT IS REAL; ONLY THE NETWORK IS FAKE. openid-client runs its
// genuine discovery, code exchange and ID-token validation, with every HTTP
// request routed through `customFetch` to an in-process issuer that signs
// RS256 tokens with node:crypto and serves the matching JWKS. So the forged-
// signature test exercises the library's real signature check — a stub that
// merely returned claims would pass it while proving nothing.
//
// Needs db-up and warmind-migrate ( 002 + 004 ), and DATABASE_URL_ADMIN for
// seeding, flipping and cleanup — the only kind of writer the gate column has.
//
// What this CANNOT settle: a real Google account in a real browser, and a
// reload after a flip in SQL. That is the human half of the card.

import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import '../src/env.js';
import { requireEnv } from '../src/env.js';
import { buildApp } from '../src/app.js';
import { closeApi, connectApi, type Db } from '../src/db.js';
import { createOidc } from '../src/auth/oidc.js';
import { SESSION_COOKIE } from '../src/auth/gate.js';
import { CHECKS_COOKIE } from '../src/routes/auth.js';
import { TEST_SESSION_SECRET } from './session.js';

const ISSUER = 'https://issuer.test';
const CLIENT_ID = 'warmind-test-client';
const REDIRECT = 'http://localhost:3000/auth/callback';
const SUB_PREFIX = 'test-signin-';
const EMAIL_DOMAIN = '@signin-test.warmind.invalid';

// ------------------------------------------------------------ fake issuer ---

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

function keypair(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

const good = keypair('k1');
const rogue = keypair('k1'); // SAME kid, different key — a forgery that names the real key

function jwt(claims: Record<string, unknown>, key: KeyObject, kid: string): string {
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const body = b64u(JSON.stringify(claims));
  return `${head}.${body}.${b64u(sign('sha256', Buffer.from(`${head}.${body}`), key))}`;
}

/** code → the ID token the token endpoint will hand back for it. */
const codes = new Map<string, string>();

const json = (v: unknown) =>
  new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });

async function fakeFetch(url: string, init: { body?: unknown }): Promise<Response> {
  const u = new URL(url);
  if (u.pathname === '/.well-known/openid-configuration') {
    return json({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/auth`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      code_challenge_methods_supported: ['S256'],
    });
  }
  if (u.pathname === '/jwks') return json({ keys: [good.jwk] });
  if (u.pathname === '/token') {
    const code = new URLSearchParams(String(init.body ?? '')).get('code') ?? '';
    const idToken = codes.get(code);
    if (!idToken) {
      return new Response(JSON.stringify({ error: 'invalid_grant' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    return json({ access_token: 'at', token_type: 'Bearer', expires_in: 3600, scope: 'openid email profile', id_token: idToken });
  }
  return new Response('not found', { status: 404 });
}

const oidc = createOidc({
  issuer: new URL(ISSUER),
  clientId: CLIENT_ID,
  clientSecret: 'test-secret',
  redirectUri: REDIRECT,
  fetch: fakeFetch as never,
});

// ---------------------------------------------------------------- helpers ---

let db: Db;
let admin: postgres.Sql;

beforeAll(async () => {
  db = connectApi(2);
  admin = postgres(requireEnv('DATABASE_URL_ADMIN'), { max: 1, onnotice: () => {} });
  await cleanup();
});

afterAll(async () => {
  if (admin) {
    await cleanup();
    await admin.end({ timeout: 5 });
  }
  if (db) await closeApi(db);
});

async function cleanup() {
  await admin`DELETE FROM app_user WHERE oauth_sub LIKE ${SUB_PREFIX + '%'} OR email LIKE ${'%' + EMAIL_DOMAIN}`;
}

async function withApp<T>(fn: (app: FastifyInstance) => Promise<T>): Promise<T> {
  const app = buildApp({ db, sessionSecret: TEST_SESSION_SECRET, oidc, secureCookies: false });
  try {
    await app.ready();
    return await fn(app);
  } finally {
    await app.close();
  }
}

function setCookies(res: { headers: Record<string, unknown> }): string[] {
  const h = res.headers['set-cookie'];
  return h === undefined ? [] : Array.isArray(h) ? (h as string[]) : [String(h)];
}

function cookieValue(res: { headers: Record<string, unknown> }, name: string): string | null {
  for (const c of setCookies(res)) {
    const [pair] = c.split(';');
    const eq = pair!.indexOf('=');
    if (pair!.slice(0, eq) === name) {
      const v = decodeURIComponent(pair!.slice(eq + 1));
      return v === '' ? null : v;
    }
  }
  return null;
}

interface Identity {
  sub: string;
  email: string;
  email_verified?: boolean;
  key?: typeof good;
  nonce?: string; // override the one /auth/login issued
  aud?: string;
}

let codeSeq = 0;

/** Drive /auth/login then /auth/callback, as a browser would. */
async function signIn(app: FastifyInstance, id: Identity, opts: { state?: string } = {}) {
  const login = await app.inject({ method: 'GET', url: '/auth/login' });
  expect(login.statusCode).toBe(302);
  const to = new URL(String(login.headers.location));
  expect(to.origin + to.pathname).toBe(`${ISSUER}/auth`);
  expect(to.searchParams.get('code_challenge_method')).toBe('S256');
  expect(to.searchParams.get('scope')).toBe('openid email profile');
  const checksCookie = setCookies(login).find((c) => c.startsWith(`${CHECKS_COOKIE}=`))!.split(';')[0]!;

  const now = Math.floor(Date.now() / 1000);
  const key = id.key ?? good;
  const code = `code-${++codeSeq}`;
  codes.set(
    code,
    jwt(
      {
        iss: ISSUER,
        aud: id.aud ?? CLIENT_ID,
        sub: id.sub,
        email: id.email,
        email_verified: id.email_verified ?? true,
        nonce: id.nonce ?? to.searchParams.get('nonce'),
        iat: now,
        exp: now + 600,
      },
      key.privateKey,
      key.kid,
    ),
  );

  const state = opts.state ?? to.searchParams.get('state')!;
  return app.inject({
    method: 'GET',
    url: `/auth/callback?code=${code}&state=${encodeURIComponent(state)}`,
    headers: { cookie: checksCookie },
  });
}

async function rowsFor(sub: string) {
  return admin<{ id: string; email: string; activated: boolean; developer: boolean }[]>`
    SELECT id::text AS id, email, activated, developer FROM app_user WHERE oauth_sub = ${sub}`;
}

// ------------------------------------------------------------------ tests ---

describe('ID-token validation rejects what it must', () => {
  it('a token signed by the wrong key ( same kid ) is rejected and creates nothing', async () => {
    const sub = `${SUB_PREFIX}forged`;
    await withApp(async (app) => {
      const res = await signIn(app, { sub, email: `forged${EMAIL_DOMAIN}`, key: rogue });
      expect(res.statusCode).toBe(400);
      expect(cookieValue(res, SESSION_COOKIE)).toBeNull();
    });
    expect(await rowsFor(sub)).toHaveLength(0);
  });

  it('a nonce mismatch, a wrong audience and a wrong state are each rejected', async () => {
    await withApp(async (app) => {
      for (const [i, res] of [
        await signIn(app, { sub: `${SUB_PREFIX}nonce`, email: `n${EMAIL_DOMAIN}`, nonce: 'not-the-nonce' }),
        await signIn(app, { sub: `${SUB_PREFIX}aud`, email: `a${EMAIL_DOMAIN}`, aud: 'someone-else' }),
        await signIn(app, { sub: `${SUB_PREFIX}state`, email: `s${EMAIL_DOMAIN}` }, { state: 'forged-state' }),
      ].entries()) {
        expect(res.statusCode, `case ${i}`).toBe(400);
        expect(cookieValue(res, SESSION_COOKIE), `case ${i}`).toBeNull();
      }
    });
    for (const s of ['nonce', 'aud', 'state']) expect(await rowsFor(`${SUB_PREFIX}${s}`)).toHaveLength(0);
  });

  it('a callback with no checks cookie is refused before anything is exchanged', async () => {
    await withApp(async (app) => {
      const res = await app.inject({ method: 'GET', url: '/auth/callback?code=x&state=y' });
      expect(res.statusCode).toBe(400);
      expect(cookieValue(res, SESSION_COOKIE)).toBeNull();
    });
  });
});

describe('the signup capture and binding', () => {
  it('an unknown sub creates exactly one row, not let in, and lands on /pending', async () => {
    const sub = `${SUB_PREFIX}new`;
    await withApp(async (app) => {
      const res = await signIn(app, { sub, email: `new${EMAIL_DOMAIN}` });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/pending');
    });
    const rows = await rowsFor(sub);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: `new${EMAIL_DOMAIN}`, activated: false, developer: false });
  });

  it('the same sub twice leaves count(*) = 1, and the same id in the cookie', async () => {
    const sub = `${SUB_PREFIX}twice`;
    const ids = await withApp(async (app) => {
      const a = await signIn(app, { sub, email: `twice${EMAIL_DOMAIN}` });
      const b = await signIn(app, { sub, email: `twice${EMAIL_DOMAIN}` });
      return [a, b].map((r) => app.unsignCookie(cookieValue(r, SESSION_COOKIE)!).value);
    });
    const [count] = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM app_user WHERE oauth_sub = ${sub}`;
    expect(count!.n).toBe(1);
    expect(ids[0]).toBe(ids[1]);
  });

  it('a pre-seeded row is bound by VERIFIED email, not duplicated', async () => {
    const email = `seeded${EMAIL_DOMAIN}`;
    const [seed] = await admin<{ id: string }[]>`INSERT INTO app_user (email) VALUES (${email}) RETURNING id::text AS id`;
    await withApp(async (app) => {
      const res = await signIn(app, { sub: `${SUB_PREFIX}seeded`, email });
      expect(res.statusCode).toBe(302);
      expect(app.unsignCookie(cookieValue(res, SESSION_COOKIE)!).value).toBe(seed!.id);
    });
    const [row] = await admin<{ n: number; sub: string }[]>`
      SELECT count(*) OVER ()::int AS n, oauth_sub AS sub FROM app_user WHERE email = ${email}`;
    expect(row).toEqual({ n: 1, sub: `${SUB_PREFIX}seeded` });
  });

  it('an UNVERIFIED email does not bind a seeded row', async () => {
    const email = `unverified${EMAIL_DOMAIN}`;
    await admin`INSERT INTO app_user (email) VALUES (${email})`;
    await withApp(async (app) => {
      const res = await signIn(app, { sub: `${SUB_PREFIX}unverified`, email, email_verified: false });
      expect(res.statusCode).toBe(403);
      expect(cookieValue(res, SESSION_COOKIE)).toBeNull();
    });
    const [row] = await admin<{ sub: string | null }[]>`SELECT oauth_sub AS sub FROM app_user WHERE email = ${email}`;
    expect(row!.sub).toBeNull();
  });

  it('a reissued address does not inherit a row already bound to another sub', async () => {
    const email = `reissued${EMAIL_DOMAIN}`;
    await withApp(async (app) => {
      expect((await signIn(app, { sub: `${SUB_PREFIX}first-owner`, email })).statusCode).toBe(302);
      const res = await signIn(app, { sub: `${SUB_PREFIX}second-owner`, email });
      expect(res.statusCode).toBe(409);
      expect(cookieValue(res, SESSION_COOKIE)).toBeNull();
    });
    expect(await rowsFor(`${SUB_PREFIX}second-owner`)).toHaveLength(0);
  });
});

describe('the session cookie holds a user id and nothing else', () => {
  it('its decoded payload is exactly the row id — no flags, no email', async () => {
    const sub = `${SUB_PREFIX}cookie`;
    const email = `cookie${EMAIL_DOMAIN}`;
    const payload = await withApp(async (app) => {
      const res = await signIn(app, { sub, email });
      const raw = cookieValue(res, SESSION_COOKIE)!;
      const attrs = setCookies(res).find((c) => c.startsWith(`${SESSION_COOKIE}=`))!;
      expect(attrs).toMatch(/HttpOnly/i);
      expect(attrs).toMatch(/SameSite=Lax/i);
      const r = app.unsignCookie(raw);
      expect(r.valid).toBe(true);
      return r.value!;
    });
    const [row] = await rowsFor(sub);
    expect(payload).toBe(row!.id);
    expect(payload).toMatch(/^[1-9]\d*$/);
    for (const leak of ['activated', 'developer', 'true', 'false', email, sub]) expect(payload).not.toContain(leak);
  });
});

describe('flip it in SQL, reload, no logout', () => {
  it('the same cookie goes from /pending to the app the moment the row changes', async () => {
    const sub = `${SUB_PREFIX}flip`;
    await withApp(async (app) => {
      const res = await signIn(app, { sub, email: `flip${EMAIL_DOMAIN}` });
      expect(res.headers.location).toBe('/pending');
      const cookie = `${SESSION_COOKIE}=${encodeURIComponent(cookieValue(res, SESSION_COOKIE)!)}`;
      const browser = { cookie, accept: 'text/html' };

      // Before: /pending renders, and the app bounces a browser back to it.
      expect((await app.inject({ method: 'GET', url: '/pending', headers: browser })).statusCode).toBe(200);
      const blocked = await app.inject({ method: 'GET', url: '/legislators', headers: browser });
      expect(blocked.statusCode).toBe(302);
      expect(blocked.headers.location).toBe('/pending');

      await admin`UPDATE app_user SET activated = TRUE WHERE oauth_sub = ${sub}`;

      // After: reloading /pending goes into the app, and / reaches it too.
      const reload = await app.inject({ method: 'GET', url: '/pending', headers: browser });
      expect(reload.statusCode).toBe(302);
      expect(reload.headers.location).toBe('/legislators');
      const root = await app.inject({ method: 'GET', url: '/', headers: browser });
      expect(root.statusCode).toBe(302);
      expect(root.headers.location).toBe('/legislators');
    });
  });

  it('signing in when already let in lands on /legislators', async () => {
    const sub = `${SUB_PREFIX}flip`; // left on by the test above
    await withApp(async (app) => {
      const res = await signIn(app, { sub, email: `flip${EMAIL_DOMAIN}` });
      expect(res.headers.location).toBe('/legislators');
    });
  });

  it('a browser with no session is sent to sign in, not shown JSON', async () => {
    await withApp(async (app) => {
      const res = await app.inject({ method: 'GET', url: '/legislators', headers: { accept: 'text/html' } });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/auth/login');
    });
  });

  it('logout clears the session cookie', async () => {
    await withApp(async (app) => {
      const res = await app.inject({ method: 'GET', url: '/auth/logout' });
      expect(res.statusCode).toBe(200);
      const c = setCookies(res).find((x) => x.startsWith(`${SESSION_COOKIE}=`))!;
      expect(c).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    });
  });
});
