// The roster page ( TASK-5284, plan 191 step 4.c ), parsed as a DOM.
//
// This file needs NO ingested data, so it passes on a freshly migrated database
// ( db-up, warmind-migrate ):
//  - AGAINST THE DATABASE: refusals, assets, the signed-in chrome, and the empty
//    states reachable without an ingest.
//  - PURE: every empty state rendered from a fabricated view, and each one
//    required to say something different.
//
// The rows-against-records checks need real MA data and live in
// roster-page-live.test.ts, run by `npm run test:live` ( task:5395 ).

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import postgres from 'postgres';
import '../src/env.js';
import { requireEnv } from '../src/env.js';
import { buildApp } from '../src/app.js';
import { closeApi, connectApi, type Db } from '../src/db.js';
import type { Sourced } from '../src/envelope.js';
import type { Legislator } from '../src/routes/legislators.js';
import { renderRoster, type EmptyState, type RosterView } from '../src/views/roster.js';
import { activatedUserId, sessionCookie, TEST_SESSION_SECRET } from './session.js';

const dom = (html: string) => new JSDOM(html).window.document;

describe('GET /legislators — no ingest needed', () => {
  let db: Db;
  let seed: postgres.Sql;
  let seededVT = false;
  let userId: string;

  beforeAll(async () => {
    db = connectApi(1);
    userId = await activatedUserId(db);
    seed = postgres(requireEnv('DATABASE_URL'), { max: 1, onnotice: () => {} });
    // VT: configured and switched OFF, for the not_enabled state. Removed only if put here.
    const inserted = await seed`
      INSERT INTO source_config (connector, jurisdiction, os_jurisdiction, enabled)
      VALUES ('openstates', 'VT', 'ocd-jurisdiction/country:us/state:vt/government', FALSE)
      ON CONFLICT (connector, jurisdiction) DO NOTHING
      RETURNING jurisdiction`;
    seededVT = inserted.length === 1;
  });

  afterAll(async () => {
    if (seed) {
      if (seededVT) await seed`DELETE FROM source_config WHERE connector = 'openstates' AND jurisdiction = 'VT'`;
      await seed.end({ timeout: 5 });
    }
    if (db) await closeApi(db);
  });

  async function get(url: string, signedIn = true) {
    const app = buildApp({ db, sessionSecret: TEST_SESSION_SECRET });
    try {
      const headers = signedIn ? { cookie: await sessionCookie(app, userId) } : {};
      return await app.inject({ method: 'GET', url, headers });
    } finally {
      await app.close();
    }
  }

  it('the empty states that need no ingest render against the database', async () => {
    const state = async (url: string) => dom((await get(url)).body).querySelector('[data-empty]')?.getAttribute('data-empty');
    // `filtered` needs rows to filter, so it is asserted in roster-page-live.test.ts.
    expect(await state('/legislators?jurisdiction=ZZ')).toBe('not_configured');
    expect(await state('/legislators?jurisdiction=VT')).toBe('not_enabled');
  });

  it('bad parameters are a 400, and the stylesheet is served', async () => {
    expect((await get('/legislators?jurisdiction=MASS')).statusCode).toBe(400);
    expect((await get('/legislators?chamber=house')).statusCode).toBe(400);
    // Assets are public by the gate's existing /assets/* line; the page is not.
    const css = await get('/assets/warmind.css', false);
    expect(css.statusCode).toBe(200);
    expect(css.headers['content-type']).toMatch(/text\/css/);
    expect((await get('/assets/roster.js', false)).statusCode).toBe(200);
    expect((await get('/assets/../package.json', false)).statusCode).not.toBe(200);
    expect((await get('/assets/package.json', false)).statusCode).toBe(404);
    expect((await get('/legislators', false)).statusCode).toBe(401);
  });
});

// TASK-5287: the sources link is OMITTED for a non-developer, not hidden or
// disabled. Asserted on the raw response string, so CSS or a disabled
// attribute would fail this.
describe('GET /legislators — signed-in chrome and the developer flag', () => {
  const NONDEV_EMAIL = 'nondev-5287@warmind.test';
  let db: Db;
  let admin: postgres.Sql;
  let nondevId: string;
  let devId: string;

  beforeAll(async () => {
    db = connectApi(1);
    // Superuser: only it may write `activated` and `developer` ( 002's column grants ).
    admin = postgres(requireEnv('DATABASE_URL_ADMIN'), { max: 1, onnotice: () => {} });
    const [nd] = await admin<{ id: string }[]>`
      INSERT INTO app_user (email, role, activated, developer, activated_at)
      VALUES (${NONDEV_EMAIL}, 'viewer', TRUE, FALSE, now())
      ON CONFLICT (email) DO UPDATE SET activated = TRUE, developer = FALSE
      RETURNING id::text AS id`;
    nondevId = nd!.id;
    const [dv] = await admin<{ id: string }[]>`
      SELECT id::text AS id FROM app_user WHERE activated AND developer ORDER BY id LIMIT 1`;
    if (!dv) throw new Error('no activated developer — has migration 002 run?');
    devId = dv.id;
  });

  afterAll(async () => {
    if (admin) {
      await admin`DELETE FROM app_user WHERE email = ${NONDEV_EMAIL}`;
      await admin.end({ timeout: 5 });
    }
    if (db) await closeApi(db);
  });

  async function getAs(id: string) {
    const app = buildApp({ db, sessionSecret: TEST_SESSION_SECRET });
    try {
      return await app.inject({ method: 'GET', url: '/legislators', headers: { cookie: await sessionCookie(app, id) } });
    } finally {
      await app.close();
    }
  }

  it('an activated non-developer gets HTML with no /sources anywhere in it', async () => {
    const res = await getAs(nondevId);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('/sources');
    const doc = dom(res.body);
    expect(doc.querySelector('[data-signed-in]')!.getAttribute('data-signed-in')).toBe(NONDEV_EMAIL);
    expect(doc.querySelector('a[data-signout]')!.getAttribute('href')).toBe('/auth/logout');
  });

  it('a developer gets the sources link', async () => {
    const res = await getAs(devId);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('href="/sources"');
    expect(dom(res.body).querySelector('nav a[data-nav="sources"]')!.getAttribute('href')).toBe('/sources');
  });
});

describe('layout — pure render of the flag guard', () => {
  const base: RosterView = {
    jurisdiction: 'MA',
    filters: { chamber: null, q: '' },
    rows: [],
    empty: 'no_data',
    total: 0,
    runs: [],
    viewer: { email: 'a@b.test', developer: false },
  };
  it('omits /sources for a non-developer and shows it for a developer', () => {
    expect(renderRoster(base)).not.toContain('/sources');
    expect(renderRoster({ ...base, viewer: { ...base.viewer, developer: true } })).toContain('href="/sources"');
  });
  it('escapes the signed-in email', () => {
    const out = renderRoster({ ...base, viewer: { email: '<i>x</i>@b.test', developer: false } });
    expect(out).not.toContain('<i>x</i>');
    expect(out).toContain('&lt;i&gt;x&lt;/i&gt;@b.test');
  });
});

describe('renderRoster — the empty states read differently', () => {
  const base: RosterView = {
    jurisdiction: 'MA',
    filters: { chamber: null, q: '' },
    rows: [],
    empty: null,
    total: 0,
    runs: [],
    viewer: { email: 'viewer@warmind.test', developer: false },
  };
  const states: [EmptyState, Partial<RosterView>][] = [
    ['never_ingested', {}],
    ['not_enabled', {}],
    ['no_data', {}],
    ['filtered', { filters: { chamber: 'upper', q: 'smith' }, total: 203 }],
    ['not_configured', {}],
  ];

  const rendered = states.map(([s, over]) => {
    const doc = dom(renderRoster({ ...base, ...over, empty: s }));
    const el = doc.querySelector('[data-empty]')!;
    return { s, el, doc };
  });

  it('each renders exactly one empty block, tagged with its own state, and no table', () => {
    for (const { s, el, doc } of rendered) {
      expect(doc.querySelectorAll('[data-empty]')).toHaveLength(1);
      expect(el.getAttribute('data-empty')).toBe(s);
      expect(doc.querySelector('table.roster')).toBeNull();
    }
  });

  it('no two share a headline or a body', () => {
    const heads = rendered.map((r) => r.el.querySelector('.empty-h')!.textContent!.trim());
    const bodies = rendered.map((r) => r.el.querySelector('.empty-d')!.textContent!.trim());
    expect(new Set(heads).size).toBe(heads.length);
    expect(new Set(bodies).size).toBe(bodies.length);
  });

  it('filtered-to-nothing names the filters and the unfiltered total', () => {
    const f = rendered.find((r) => r.s === 'filtered')!.el.textContent!;
    expect(f).toContain('203');
    expect(f).toContain('Senate');
    expect(f).toContain('smith');
  });

  it('escapes what it prints', () => {
    const rec: Sourced<Legislator> = {
      id: '1',
      name: '<script>x</script>',
      source_id: null,
      jurisdiction: 'MA',
      chamber: 'lower',
      district: '1st "Suffolk"',
      contacts: [],
      provenance: { source_url: 'https://v3.openstates.org/people?a=1&b=2', fetched_at: '2026-12-01T00:00:00.000Z', ingest_run: '7' },
    };
    const doc = dom(renderRoster({ ...base, rows: [rec], total: 1 }));
    expect(doc.querySelectorAll('script:not([src])')).toHaveLength(0);
    expect(doc.querySelector('tr.leg')!.textContent).toContain('<script>x</script>');
    expect(doc.querySelector('.prov a')!.getAttribute('href')).toBe(rec.provenance.source_url);
  });
});
