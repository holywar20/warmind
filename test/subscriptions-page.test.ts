// The subscriptions page and the sources page ( TASK-5290, plan 191 step 6.c ).
//
// Two halves:
//  - PURE: the slots rendered from fabricated views, asserted by STRUCTURE —
//    exactly two slots, each tagged used / disabled / free, the claim form a
//    descendant of a FREE slot and never of a used one, the cancel form a
//    descendant of its own used slot. A page that drew one slot, or put the
//    claim form outside the slot, fails here.
//  - AGAINST THE DATABASE ( needs db-up, warmind-migrate ): the boundary is
//    the endpoint, not the page. An activated NON-developer asking
//    POST /api/sources/ma/enable is refused and MA is unchanged. A developer
//    disables a subscribed state through the same /:id/disable spelling, the
//    subscription row survives and enabled_by is written.
//
// The hold-on-disable half uses a FIXTURE state ( ZT ), not MA: test files run
// in parallel and roster-page / read-endpoints read MA live ( note 27 ). The
// /:id/enable route resolves `ma` and `zt` through the same toggle function.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import '../src/env.js';
import { requireEnv } from '../src/env.js';
import { buildApp } from '../src/app.js';
import { closeApi, connectApi, type Db } from '../src/db.js';
import { isEnvelope, type Envelope, type Sourced } from '../src/envelope.js';
import type { SourceConfig } from '../src/routes/sources.js';
import type { Subscription } from '../src/routes/subscriptions.js';
import type { IngestRun } from '../src/routes/runs.js';
import { renderSubscriptions, type SubscriptionsView } from '../src/views/subscriptions.js';
import { renderSources } from '../src/views/sources.js';
import { sessionCookie, TEST_SESSION_SECRET } from './session.js';

const dom = (h: string) => new JSDOM(h).window.document;

// ---------------------------------------------------------------- pure

const viewer = { email: 'v@warmind.test', developer: false };
const sub = (over: Partial<Subscription>): Sourced<Subscription> => ({
  id: '11',
  slot: 1,
  connector: 'openstates',
  jurisdiction: 'MA',
  endpoint: 'people',
  created_at: '2026-12-08T10:00:00.000Z',
  cancelled_at: null,
  source_enabled: true,
  provenance: { source_url: 'warmind:subscription/11', fetched_at: '2026-12-08T10:00:00.000Z', ingest_run: 'none' },
  ...over,
});
const run: Sourced<IngestRun> = {
  id: '42',
  connector: 'openstates',
  stage: 'map',
  scope: { state: 'MA', vintage: null, level: null },
  status: 'ok',
  row_count: 200,
  records_read: 202,
  drop_count: 2,
  drops: { dropped: [], nulled: [] },
  failure_reason: null,
  input_run: '41',
  capture_pages: 5,
  started_at: '2026-12-08T09:00:00.000Z',
  finished_at: '2026-12-08T09:01:00.000Z',
  provenance: { source_url: 'https://v3.openstates.org/people', fetched_at: '2026-12-08T09:00:00.000Z', ingest_run: '41' },
};

describe('renderSubscriptions — the two slots', () => {
  const render = (v: Partial<SubscriptionsView>) =>
    dom(renderSubscriptions({ subs: [], runs: {}, notice: null, viewer, ...v }));

  it('nothing claimed: two FREE slots, each holding its own claim form', () => {
    const doc = render({});
    const slots = [...doc.querySelectorAll('.slots > [data-slot]')];
    expect(slots.map((s) => s.getAttribute('data-slot-state'))).toEqual(['free', 'free']);
    for (const s of slots) expect(s.querySelectorAll('form[data-claim]')).toHaveLength(1);
    expect(doc.querySelectorAll('form[data-claim]')).toHaveLength(2);
  });

  it('one used, one free: what it claims and when it last ran; cancel inside the used slot, claim only in the free one', () => {
    const doc = render({ subs: [sub({})], runs: { 'openstates/MA': [run] } });
    const [one, two] = [...doc.querySelectorAll('.slots > [data-slot]')];
    expect(one!.getAttribute('data-slot-state')).toBe('used');
    expect(one!.textContent).toContain('Massachusetts');
    expect(one!.textContent).toContain('people');
    expect(one!.querySelector('[data-last-run]')!.getAttribute('data-last-run')).toBe('42');
    expect(one!.textContent).toContain('2026-12-08 09:01 UTC');
    expect(one!.querySelector('form[data-claim]')).toBeNull();
    const cancel = one!.querySelector('button[data-cancel="11"]')!;
    expect(cancel.closest('form')!.getAttribute('action')).toBe('/subscriptions/11/cancel');
    expect(two!.getAttribute('data-slot-state')).toBe('free');
    expect(two!.querySelector('form[data-claim]')).not.toBeNull();
    expect(doc.querySelector('[data-used]')!.getAttribute('data-used')).toBe('1');
  });

  it('a disabled source: the slot is HELD and says "configured but not enabled", not broken', () => {
    const doc = render({
      subs: [sub({}), sub({ id: '12', slot: 2, jurisdiction: 'RI', endpoint: 'bills', source_enabled: false })],
    });
    const two = doc.querySelector('[data-slot="2"]')!;
    expect(two.getAttribute('data-slot-state')).toBe('disabled');
    expect(two.querySelector('[data-empty="not_enabled"]')!.textContent).toMatch(/configured but not enabled/i);
    expect(two.querySelector('[data-last-run]')!.getAttribute('data-last-run')).toBe('none');
    expect(two.querySelector('button[data-cancel="12"]')).not.toBeNull();
    expect(doc.querySelectorAll('form[data-claim]')).toHaveLength(0);
    // The used slot says nothing about being disabled.
    expect(doc.querySelector('[data-slot="1"] [data-empty]')).toBeNull();
  });

  it('BUG-13: a bills slot says "no data source built yet"; a people slot does not', () => {
    const doc = render({ subs: [sub({}), sub({ id: '12', slot: 2, endpoint: 'bills' })] });
    const bills = doc.querySelector('[data-slot="2"]')!;
    expect(bills.getAttribute('data-slot-state')).toBe('used');
    expect(bills.querySelector('[data-empty="not_built"]')!.textContent).toMatch(/no data source built yet/i);
    expect(bills.querySelector('[data-empty="not_enabled"]')).toBeNull();
    expect(doc.querySelector('[data-slot="1"] [data-empty="not_built"]')).toBeNull();
  });

  it('BUG-13: a bills slot whose source is ALSO disabled shows both notes', () => {
    const doc = render({ subs: [sub({ endpoint: 'bills', source_enabled: false })] });
    const one = doc.querySelector('[data-slot="1"]')!;
    expect(one.querySelector('[data-empty="not_enabled"]')).not.toBeNull();
    expect(one.querySelector('[data-empty="not_built"]')).not.toBeNull();
  });

  it('BUG-13: the free slot still submits bills, labelled not built yet', () => {
    const doc = render({});
    const opt = doc.querySelector('[data-slot="1"] form[data-claim] option[value="bills"]')!;
    expect(opt).not.toBeNull();
    expect(opt.textContent).toMatch(/not built/);
    expect(doc.querySelector('option[value="people"]')!.textContent).not.toMatch(/not built/);
  });

  it('a refusal from the API is shown, escaped', () => {
    const doc = render({ notice: 'Both subscription slots are in use <b>' });
    expect(doc.querySelector('[data-notice]')!.textContent).toContain('<b>');
  });
});

describe('renderSources — the columns and the add-is-not-a-click note', () => {
  const row: Sourced<SourceConfig> = {
    connector: 'openstates',
    jurisdiction: 'MA',
    os_jurisdiction: 'ocd-jurisdiction/country:us/state:ma/government',
    session: null,
    enabled: false,
    enabled_by: '3',
    enabled_by_email: 'dev@warmind.test',
    enabled_at: '2026-12-08T11:00:00.000Z',
    added_at: '2026-12-01T00:00:00.000Z',
    last_run: { id: '42', status: 'ok', started_at: run.started_at, finished_at: run.finished_at, row_count: 200, drop_count: 2 },
    live_subscriptions: 3,
    provenance: { source_url: 'warmind:source_config/openstates/MA', fetched_at: '2026-12-08T11:00:00.000Z', ingest_run: 'none' },
  };
  it('each row carries status, who, last run, records, drops and subscribers', () => {
    const doc = dom(renderSources({ rows: [row], viewer: { ...viewer, developer: true } }));
    const tr = doc.querySelector('tr.source[data-source="openstates/MA"]')!;
    expect(tr.querySelector('[data-status]')!.textContent).toMatch(/Configured, not enabled/);
    expect(tr.querySelector('[data-enabled-by]')!.textContent).toContain('dev@warmind.test');
    expect(tr.querySelector('[data-last-run]')!.getAttribute('data-last-run')).toBe('42');
    expect(tr.querySelector('[data-records]')!.textContent!.trim()).toBe('200');
    expect(tr.querySelector('[data-drops]')!.textContent!.trim()).toBe('2');
    expect(tr.querySelector('[data-subscriptions]')!.textContent!.trim()).toBe('3');
    expect(tr.querySelector('button[data-toggle]')!.getAttribute('data-toggle')).toBe('enable');
    expect(doc.querySelector('[data-add-note]')!.textContent).toMatch(/seeded INSERT/);
  });
});

// ---------------------------------------------------------------- database

describe('against the database', () => {
  let admin: postgres.Sql;
  let db: Db;
  let app: FastifyInstance;
  let devId: string;
  let viewerId: string;
  let devCookie: string;
  let viewerCookie: string;

  beforeAll(async () => {
    admin = postgres(requireEnv('DATABASE_URL_ADMIN'), { max: 1, onnotice: () => {} });
    await admin`INSERT INTO source_config (connector, jurisdiction, os_jurisdiction, enabled)
                VALUES ('openstates', 'ZT', 'ocd-jurisdiction/country:us/state:zt/government', TRUE)
                ON CONFLICT (connector, jurisdiction) DO UPDATE SET enabled = TRUE, enabled_by = NULL, enabled_at = NULL`;
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const [dv] = await admin<{ id: string }[]>`
      INSERT INTO app_user (email, activated, developer) VALUES (${`dev5290-${tag}@warmind.invalid`}, TRUE, TRUE)
      RETURNING id::text AS id`;
    const [vw] = await admin<{ id: string }[]>`
      INSERT INTO app_user (email, activated, developer) VALUES (${`view5290-${tag}@warmind.invalid`}, TRUE, FALSE)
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
    if (admin) {
      await admin`DELETE FROM subscription WHERE connector = 'openstates' AND jurisdiction = 'ZT'`;
      await admin`DELETE FROM source_config WHERE connector = 'openstates' AND jurisdiction = 'ZT'`;
      for (const id of [devId, viewerId]) if (id) await admin`DELETE FROM app_user WHERE id = ${id}`;
      await admin.end({ timeout: 5 });
    }
  });

  const ma = () =>
    admin<{ enabled: boolean; enabled_by: string | null; enabled_at: Date | null }[]>`
      SELECT enabled, enabled_by::text AS enabled_by, enabled_at FROM source_config
      WHERE connector = 'openstates' AND jurisdiction = 'MA'`;

  it('POST /api/sources/ma/enable as an ACTIVATED NON-DEVELOPER is refused, and MA is not written', async () => {
    const before = await ma();
    for (const verb of ['enable', 'disable']) {
      const r = await app.inject({ method: 'POST', url: `/api/sources/ma/${verb}`, headers: { cookie: viewerCookie } });
      expect(r.statusCode).toBe(403);
      expect(r.json()).toMatchObject({ error: 'developer_only' });
    }
    expect(await ma()).toEqual(before);
    // Signed out is the gate's 401, before the route is reached.
    expect((await app.inject({ method: 'POST', url: '/api/sources/ma/enable' })).statusCode).toBe(401);
  });

  it('a developer disables a SUBSCRIBED state via /:id/disable: the subscription row stays, enabled_by is written', async () => {
    const claim = await app.inject({
      method: 'POST',
      url: '/api/subscriptions',
      headers: { cookie: viewerCookie },
      payload: { jurisdiction: 'ZT', endpoint: 'people' },
    });
    expect(claim.statusCode).toBe(201);
    const subId = (claim.json() as Envelope<Subscription>).data[0]!.id;

    const off = await app.inject({ method: 'POST', url: '/api/sources/zt/disable', headers: { cookie: devCookie } });
    expect(off.statusCode).toBe(200);
    const body = off.json() as Envelope<SourceConfig>;
    expect(isEnvelope(body)).toBe(true);
    expect(body.data[0]).toMatchObject({ jurisdiction: 'ZT', enabled: false, enabled_by: devId, live_subscriptions: 1 });
    expect(body.data[0]!.enabled_by_email).toMatch(/^dev5290-/);

    const [cfg] = await admin<{ enabled: boolean; enabled_by: string | null; enabled_at: Date | null }[]>`
      SELECT enabled, enabled_by::text AS enabled_by, enabled_at FROM source_config WHERE jurisdiction = 'ZT'`;
    expect(cfg).toMatchObject({ enabled: false, enabled_by: devId });
    expect(cfg!.enabled_at).toBeInstanceOf(Date);
    const subs = await admin<{ cancelled_at: Date | null }[]>`SELECT cancelled_at FROM subscription WHERE id = ${subId}`;
    expect(subs).toEqual([{ cancelled_at: null }]);

    // The user's page now shows that slot HELD, not broken.
    const page = dom(
      (await app.inject({ method: 'GET', url: '/subscriptions', headers: { cookie: viewerCookie, accept: 'text/html' } })).body,
    );
    const slot = page.querySelector(`[data-subscription="${subId}"]`)!;
    expect(slot.getAttribute('data-slot-state')).toBe('disabled');
    expect(slot.textContent).toMatch(/configured but not enabled/i);

    // And back on.
    const on = await app.inject({ method: 'POST', url: '/api/sources/zt/enable', headers: { cookie: devCookie } });
    expect(on.statusCode).toBe(200);
    expect((on.json() as Envelope<SourceConfig>).data[0]).toMatchObject({ enabled: true, enabled_by: devId });
  });

  it('the enable spelling still cannot ADD a state', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/sources/zw/enable', headers: { cookie: devCookie } })).statusCode).toBe(404);
  });

  it('claim and cancel through the page forms, slot by slot', async () => {
    const form = (url: string, payload = '') =>
      app.inject({
        method: 'POST',
        url,
        headers: { cookie: devCookie, 'content-type': 'application/x-www-form-urlencoded' },
        payload,
      });
    const slots = async () =>
      [...dom((await app.inject({ method: 'GET', url: '/subscriptions', headers: { cookie: devCookie } })).body)
        .querySelectorAll('.slots > [data-slot]')].map((s) => s.getAttribute('data-slot-state'));

    expect(await slots()).toEqual(['free', 'free']);
    const c = await form('/subscriptions', 'jurisdiction=zt&endpoint=bills');
    expect(c.statusCode).toBe(303);
    expect(c.headers.location).toBe('/subscriptions');
    expect(await slots()).toEqual(['used', 'free']);

    // A refused claim re-renders the page with the API's own words.
    const dup = await form('/subscriptions', 'jurisdiction=ZT&endpoint=bills');
    expect(dup.statusCode).toBe(409);
    expect(dom(dup.body).querySelector('[data-notice]')!.textContent).toMatch(/already hold/);

    const [row] = await admin<{ id: string }[]>`
      SELECT id::text AS id FROM subscription WHERE user_id = ${devId} AND cancelled_at IS NULL`;
    const x = await form(`/subscriptions/${row!.id}/cancel`);
    expect(x.statusCode).toBe(303);
    expect(await slots()).toEqual(['free', 'free']);
  });

  it('the sources page is developer-only and shows the new columns; the subscriptions link is for everyone', async () => {
    const vpage = await app.inject({ method: 'GET', url: '/subscriptions', headers: { cookie: viewerCookie } });
    expect(vpage.statusCode).toBe(200);
    expect(vpage.body).not.toContain('/sources');
    expect(vpage.body).toContain('href="/subscriptions"');
    expect((await app.inject({ method: 'GET', url: '/sources', headers: { cookie: viewerCookie } })).statusCode).toBe(403);

    const page = dom((await app.inject({ method: 'GET', url: '/sources', headers: { cookie: devCookie } })).body);
    const tr = page.querySelector('tr.source[data-source="openstates/MA"]')!;
    expect(tr).not.toBeNull();
    expect(tr.querySelector('[data-records]')).not.toBeNull();
    expect(tr.querySelector('[data-drops]')).not.toBeNull();
    expect(page.querySelector('[data-add-note]')).not.toBeNull();
  });
});
