// The runner's scope ( TASK-5289, plan 191 step 6.b ) — connectors.md §1.4.
//
// THREE THINGS ARE PINNED HERE, each by a check that fails against the old build:
//
//  1. The runner's source contains no reference to the subscription table. A
//     green suite proves nothing about a join that is still there; this grep
//     passes only once the dedupe machinery is actually gone.
//  2. The scope is source_config WHERE enabled, read against the real database:
//     a disabled row is skipped, enabling it puts it in the next scope with no
//     code change. The old dedupe build returned nothing for a state with no
//     subscribers, so it fails the "enabled with zero subscribers" assertion.
//  3. --state narrows and NEVER enables: against a disabled row it yields zero
//     scopes, says why, and leaves `enabled` false.
//
// And click-to-enable, through app.inject(): a developer's toggle writes
// enabled_by / enabled_at; a non-developer cannot reach the endpoint at all;
// disabling leaves subscriptions to the state intact.
//
// Needs db-up, warmind-migrate and DATABASE_URL_ADMIN. Uses ZS ( committed,
// for the API half ) and ZT ( rolled back ) — states no other file touches.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import '../src/env.js';
import { requireEnv } from '../src/env.js';
import { parseIngestArgs, readScopes } from '../src/scope.js';
import { buildApp } from '../src/app.js';
import { closeApi, connectApi, type Db } from '../src/db.js';
import { isEnvelope, type Envelope } from '../src/envelope.js';
import type { SourceConfig } from '../src/routes/sources.js';
import { sessionCookie, TEST_SESSION_SECRET } from './session.js';

const SRC = (p: string) => fileURLToPath(new URL(`../src/${p}`, import.meta.url));
const RUNNER_FILES = ['scope.ts', 'ingest.ts', 'scripts/ingest.ts'];
const OCD = (s: string) => `ocd-jurisdiction/country:us/state:${s}/government`;

let admin: postgres.Sql;
beforeAll(() => {
  admin = postgres(requireEnv('DATABASE_URL_ADMIN'), { max: 2, onnotice: () => {} });
});
afterAll(async () => {
  await admin?.end({ timeout: 5 });
});

const ROLLBACK = new Error('rollback');
async function inRollback(fn: (tx: postgres.Sql) => Promise<void>) {
  try {
    await admin.begin(async (tx) => {
      // One snapshot for the whole test: other files seed source_config rows in
      // parallel, and two reads must see the same table to be compared.
      await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
      await fn(tx as unknown as postgres.Sql);
      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
}

describe('the runner has no join to user interests', () => {
  it.each(RUNNER_FILES)('src/%s never names the subscription table', async (f) => {
    const text = await readFile(SRC(f), 'utf8');
    expect(text).not.toMatch(/subscription/i);
  });
});

describe('readScopes — source_config WHERE enabled, and nothing else', () => {
  it('skips a disabled row; enabling it puts it in the next scope with no code change', async () => {
    await inRollback(async (tx) => {
      await tx`INSERT INTO source_config (connector, jurisdiction, os_jurisdiction, enabled)
               VALUES ('openstates', 'ZT', ${OCD('zt')}, FALSE)`;
      const before = await readScopes(tx);
      expect(before.refused).toBeNull();
      expect(before.scopes.map((s) => s.jurisdiction)).not.toContain('ZT');

      // Exactly the enabled rows — compared against the table itself.
      const enabled = await tx<{ jurisdiction: string }[]>`
        SELECT jurisdiction FROM source_config WHERE enabled ORDER BY connector, jurisdiction`;
      expect(before.scopes.map((s) => s.jurisdiction)).toEqual(enabled.map((r) => r.jurisdiction));

      // Enabled with ZERO subscribers: the old dedupe build returned nothing here.
      await tx`UPDATE source_config SET enabled = TRUE WHERE jurisdiction = 'ZT'`;
      const after = await readScopes(tx);
      expect(after.scopes).toContainEqual({
        connector: 'openstates',
        jurisdiction: 'ZT',
        os_jurisdiction: OCD('zt'),
        session: null,
      });
      expect(after.scopes.length).toBe(before.scopes.length + 1);
    });
  });

  it('--state narrows to one enabled state', async () => {
    await inRollback(async (tx) => {
      await tx`INSERT INTO source_config (connector, jurisdiction, os_jurisdiction, enabled)
               VALUES ('openstates', 'ZT', ${OCD('zt')}, TRUE)`;
      const r = await readScopes(tx, { state: 'zt' });
      expect(r.refused).toBeNull();
      expect(r.scopes.map((s) => s.jurisdiction)).toEqual(['ZT']);
    });
  });

  it('--state against a configured-but-DISABLED row fetches nothing, says why, and does not enable it', async () => {
    await inRollback(async (tx) => {
      await tx`INSERT INTO source_config (connector, jurisdiction, os_jurisdiction, enabled)
               VALUES ('openstates', 'ZT', ${OCD('zt')}, FALSE)`;
      const r = await readScopes(tx, { state: 'ZT' });
      expect(r.scopes).toEqual([]);
      expect(r.refused).toMatch(/configured but not enabled/);
      expect(r.refused).toMatch(/cannot enable/);
      const [row] = await tx<{ enabled: boolean; enabled_by: string | null; enabled_at: Date | null }[]>`
        SELECT enabled, enabled_by, enabled_at FROM source_config WHERE jurisdiction = 'ZT'`;
      expect(row).toEqual({ enabled: false, enabled_by: null, enabled_at: null });
    });
  });

  it('--state against an unconfigured state says so', async () => {
    const r = await readScopes(admin, { state: 'ZW' });
    expect(r.scopes).toEqual([]);
    expect(r.refused).toMatch(/not configured/);
  });
});

describe('parseIngestArgs', () => {
  it('no state is every enabled row; `all` is the same', () => {
    expect(parseIngestArgs([])).toEqual({ state: null, mapOnly: false });
    expect(parseIngestArgs(['all', '--map-only'])).toEqual({ state: null, mapOnly: true });
  });
  it('--state XX, --state=XX and a bare XX all narrow', () => {
    for (const a of [['--state', 'ma'], ['--state=MA'], ['MA']]) {
      expect(parseIngestArgs(a)).toEqual({ state: 'MA', mapOnly: false });
    }
  });
  it('refuses two states, an unknown flag, and a non-code', () => {
    expect(parseIngestArgs(['MA', 'NY'])).toMatch(/two states/);
    expect(parseIngestArgs(['--enable'])).toMatch(/unknown flag/);
    expect(parseIngestArgs(['--state'])).toMatch(/needs/);
    expect(parseIngestArgs(['MAS'])).toMatch(/two-letter/);
  });
});

// ---------------------------------------------------------------- click-to-enable

describe('click-to-enable on /sources', () => {
  let db: Db;
  let app: FastifyInstance;
  let devId: string;
  let viewerId: string;
  let devCookie: string;
  let viewerCookie: string;

  beforeAll(async () => {
    await admin`INSERT INTO source_config (connector, jurisdiction, os_jurisdiction, enabled)
                VALUES ('openstates', 'ZS', ${OCD('zs')}, FALSE)
                ON CONFLICT (connector, jurisdiction) DO UPDATE SET enabled = FALSE, enabled_by = NULL, enabled_at = NULL`;
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const [dv] = await admin<{ id: string }[]>`
      INSERT INTO app_user (email, activated, developer) VALUES (${`dev-${tag}@warmind.invalid`}, TRUE, TRUE)
      RETURNING id::text AS id`;
    const [vw] = await admin<{ id: string }[]>`
      INSERT INTO app_user (email, activated, developer) VALUES (${`viewer-${tag}@warmind.invalid`}, TRUE, FALSE)
      RETURNING id::text AS id`;
    devId = dv!.id;
    viewerId = vw!.id;
    db = connectApi(2);
    app = buildApp({ db, sessionSecret: TEST_SESSION_SECRET });
    await app.ready();
    devCookie = await sessionCookie(app, devId);
    viewerCookie = await sessionCookie(app, viewerId);
  });

  afterAll(async () => {
    if (app) await app.close();
    if (db) await closeApi(db);
    await admin`DELETE FROM subscription WHERE connector = 'openstates' AND jurisdiction = 'ZS'`;
    // enabled_by references app_user, so the row goes before the users.
    await admin`DELETE FROM source_config WHERE connector = 'openstates' AND jurisdiction = 'ZS'`;
    if (devId) await admin`DELETE FROM app_user WHERE id = ${devId}`;
    if (viewerId) await admin`DELETE FROM app_user WHERE id = ${viewerId}`;
  });

  const toggle = (enabled: boolean, cookie: string, j = 'ZS') =>
    app.inject({ method: 'POST', url: `/api/sources/openstates/${j}`, headers: { cookie }, payload: { enabled } });
  const zs = () =>
    admin<{ enabled: boolean; enabled_by: string | null; enabled_at: Date | null }[]>`
      SELECT enabled, enabled_by::text AS enabled_by, enabled_at FROM source_config WHERE jurisdiction = 'ZS'`;

  it('a non-developer cannot reach the endpoint or the page at all, and nothing is written', async () => {
    expect((await toggle(true, viewerCookie)).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/sources', headers: { cookie: viewerCookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/sources', headers: { cookie: viewerCookie } })).statusCode).toBe(403);
    const form = await app.inject({
      method: 'POST',
      url: '/sources/openstates/ZS',
      headers: { cookie: viewerCookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'enabled=true',
    });
    expect(form.statusCode).toBe(403);
    expect((await zs())[0]).toEqual({ enabled: false, enabled_by: null, enabled_at: null });
  });

  it('a signed-out caller is refused by the gate', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/sources/openstates/ZS', payload: { enabled: true } });
    expect(r.statusCode).toBe(401);
  });

  it('a developer enables a configured state: enabled_by and enabled_at are written, and the runner picks it up', async () => {
    const r = await toggle(true, devCookie);
    expect(r.statusCode).toBe(200);
    const body = r.json() as Envelope<SourceConfig>;
    expect(isEnvelope(body)).toBe(true);
    expect(body.data[0]).toMatchObject({ jurisdiction: 'ZS', enabled: true, enabled_by: devId });

    const [row] = await zs();
    expect(row!.enabled).toBe(true);
    expect(row!.enabled_by).toBe(devId);
    expect(row!.enabled_at).toBeInstanceOf(Date);

    const { scopes } = await readScopes(admin);
    expect(scopes.map((s) => s.jurisdiction)).toContain('ZS');
  });

  it('disabling holds: the runner stops fetching it, and a subscription to it is untouched', async () => {
    await toggle(true, devCookie);
    const claim = await app.inject({
      method: 'POST',
      url: '/api/subscriptions',
      headers: { cookie: devCookie },
      payload: { jurisdiction: 'ZS', endpoint: 'people' },
    });
    expect(claim.statusCode).toBe(201);

    const off = await toggle(false, devCookie);
    expect(off.statusCode).toBe(200);
    const [row] = await zs();
    expect(row).toMatchObject({ enabled: false, enabled_by: devId });
    expect(row!.enabled_at).toBeInstanceOf(Date);

    const { scopes } = await readScopes(admin);
    expect(scopes.map((s) => s.jurisdiction)).not.toContain('ZS');

    const subs = await admin<{ cancelled_at: Date | null }[]>`
      SELECT cancelled_at FROM subscription WHERE user_id = ${devId} AND jurisdiction = 'ZS'`;
    expect(subs).toEqual([{ cancelled_at: null }]);
  });

  it('a toggle cannot ADD a state: an unconfigured one is 404', async () => {
    const r = await toggle(true, devCookie, 'ZW');
    expect(r.statusCode).toBe(404);
    expect(await admin`SELECT 1 FROM source_config WHERE jurisdiction = 'ZW'`).toHaveLength(0);
  });

  it('refuses a body that is not a boolean', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/sources/openstates/ZS',
      headers: { cookie: devCookie },
      payload: { enabled: 'yes' },
    });
    expect(r.statusCode).toBe(400);
  });

  it('the page lists the row, and its plain form flips it and redirects back', async () => {
    const page = await app.inject({ method: 'GET', url: '/sources', headers: { cookie: devCookie, accept: 'text/html' } });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('data-source="openstates/ZS"');

    const form = await app.inject({
      method: 'POST',
      url: '/sources/openstates/ZS',
      headers: { cookie: devCookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'enabled=true',
    });
    expect(form.statusCode).toBe(303);
    expect(form.headers.location).toBe('/sources');
    expect((await zs())[0]).toMatchObject({ enabled: true, enabled_by: devId });
  });
});
