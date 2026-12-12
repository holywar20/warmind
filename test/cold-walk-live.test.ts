// The demo, walked in order ( TASK-5292 / AUDIT-5292, plan 191 step 7.b ).
//
// ONE ORDERED JOURNEY, not a set of independent checks: a brand-new account is
// held at /pending, the flag is flipped in SQL exactly as §09 tells Bryan to,
// a reload lets it in, the roster renders real MA rows with provenance on every
// one, a subscription is claimed through the page's own form, and the
// subscriptions page shows the slot used.
//
// RUN IT COLD: db-down → db-up → warmind-migrate → warmind-ingest MA →
// `npm run test:live` ( warmind-test-live ). Against a database that was never
// ingested the roster step fails, which is the point — and why this is a
// `-live` file, excluded from `npm run test` ( task:5395 ).
//
// buildApp() is called WITHOUT a test secret, so SESSION_SECRET must be in
// .env — the same configuration `npm run dev` boots with. The one thing this
// cannot do is the Google round trip in a real browser: the account is
// inserted as sign-in's callback would insert it ( unactivated ), and
// test/signin.test.ts covers the callback itself against a fake issuer.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import '../src/env.js';
import { requireEnv } from '../src/env.js';
import { buildApp } from '../src/app.js';
import { closeApi, connectApi, type Db } from '../src/db.js';
import { sessionCookie } from './session.js';

const EMAIL = `cold-walk-${Date.now()}@walk.warmind.invalid`;
const HTML = { accept: 'text/html' };
const dom = (h: string) => new JSDOM(h).window.document;

let db: Db;
let admin: postgres.Sql;
let app: FastifyInstance;
let cookie: string;
let userId: string;

beforeAll(async () => {
  admin = postgres(requireEnv('DATABASE_URL_ADMIN'), { max: 1, onnotice: () => {} });
  const [u] = await admin<{ id: string }[]>`
    INSERT INTO app_user (email) VALUES (${EMAIL}) RETURNING id::text AS id`;
  userId = u!.id;
  db = connectApi(2);
  app = buildApp({ db, secureCookies: false }); // real SESSION_SECRET from .env
  await app.ready();
  cookie = await sessionCookie(app, userId);
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await closeApi(db);
  if (admin) {
    await admin`DELETE FROM subscription WHERE user_id = ${userId}`;
    await admin`DELETE FROM app_user WHERE id = ${userId}`;
    await admin.end({ timeout: 5 });
  }
});

describe.sequential('the demo, cold, in order', () => {
  it('1 · a new account defaults to NOT activated', async () => {
    const [r] = await admin<{ activated: boolean; developer: boolean }[]>`
      SELECT activated, developer FROM app_user WHERE id = ${userId}`;
    expect(r).toEqual({ activated: false, developer: false });
  });

  it('2 · signed in but not let in: the roster sends the browser to /pending, which renders the holding page', async () => {
    const roster = await app.inject({ method: 'GET', url: '/legislators', headers: { ...HTML, cookie } });
    expect(roster.statusCode).toBe(302);
    expect(roster.headers.location).toBe('/pending');

    const pending = await app.inject({ method: 'GET', url: '/pending', headers: { ...HTML, cookie } });
    expect(pending.statusCode).toBe(200);
    expect(dom(pending.body).querySelector('h1')!.textContent).toContain('not let in yet');
  });

  it('3 · Bryan flips the flag in SQL, as §09 spells it', async () => {
    await admin`UPDATE app_user SET activated = true, activated_at = now() WHERE email = ${EMAIL}`;
  });

  it('4 · reload /pending: straight into the app, no new sign-in', async () => {
    const res = await app.inject({ method: 'GET', url: '/pending', headers: { ...HTML, cookie } });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/legislators');
  });

  it('5 · the roster renders real MA legislators, one source link per row', async () => {
    const res = await app.inject({ method: 'GET', url: '/legislators', headers: { ...HTML, cookie } });
    expect(res.statusCode).toBe(200);
    const doc = dom(res.body);
    const rows = [...doc.querySelectorAll('table.roster tbody tr.leg')];
    expect(rows.length).toBeGreaterThan(150); // MA has 200 seats; the live run mapped 203 people
    for (const tr of rows) {
      const a = tr.querySelector('td.prov a');
      expect(a, 'a row with no source link').not.toBeNull();
      expect(a!.getAttribute('href')).toMatch(/^https:\/\//);
    }
    expect(doc.querySelector('[data-empty]')).toBeNull();
  });

  it('6 · claim a subscription through the page form; it redirects back', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/subscriptions',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'jurisdiction=MA&endpoint=people',
    });
    expect(res.statusCode, res.body).toBe(303);
    expect(res.headers.location).toBe('/subscriptions');
  });

  it('7 · the subscriptions page shows slot one used by MA, slot two free', async () => {
    const res = await app.inject({ method: 'GET', url: '/subscriptions', headers: { ...HTML, cookie } });
    expect(res.statusCode).toBe(200);
    const slots = [...dom(res.body).querySelectorAll('.slots > [data-slot]')];
    expect(slots.map((s) => s.getAttribute('data-slot-state'))).toEqual(['used', 'free']);
    expect(slots[0]!.textContent).toContain('Massachusetts');
  });
});
