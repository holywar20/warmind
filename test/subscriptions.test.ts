// Subscriptions ( TASK-5288, plan 191 step 6.a ) — through app.inject(),
// against a MIGRATED database. Needs db-up, warmind-migrate and
// DATABASE_URL_ADMIN ( the only writer of the gate column ).
//
// THE DECISIVE TEST IS THE CONCURRENT ONE. Three POSTs fired together for one
// user: a COUNT(*) pre-check lets all three through under concurrency and still
// passes a sequential test, so concurrency is the proof, not a flourish. The
// pool is sized so the three really do run on separate connections.
//
// Fixtures: a fresh activated user per test ( deleted afterwards, which
// cascades its subscriptions ), and RI seeded configured-but-DISABLED for the
// duration — a state no other test file touches, so a parallel file cannot
// delete it from under a live subscription. MA is seeded by 002.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import '../src/env.js';
import { requireEnv } from '../src/env.js';
import { buildApp } from '../src/app.js';
import { closeApi, connectApi, type Db } from '../src/db.js';
import { isEnvelope, type Envelope } from '../src/envelope.js';
import { SLOT_CAP, type Subscription } from '../src/routes/subscriptions.js';
import { sessionCookie, systemUserId, TEST_SESSION_SECRET } from './session.js';

let admin: postgres.Sql;
let db: Db;
let app: FastifyInstance;
let seededRI = false;
let userId: string;
let cookie: string;

const MA_PEOPLE = { jurisdiction: 'MA', endpoint: 'people' };
const MA_BILLS = { jurisdiction: 'MA', endpoint: 'bills' };
const RI_PEOPLE = { jurisdiction: 'RI', endpoint: 'people' };

beforeAll(async () => {
  admin = postgres(requireEnv('DATABASE_URL_ADMIN'), { max: 1, onnotice: () => {} });
  const inserted = await admin`
    INSERT INTO source_config (connector, jurisdiction, os_jurisdiction, enabled)
    VALUES ('openstates', 'RI', 'ocd-jurisdiction/country:us/state:ri/government', FALSE)
    ON CONFLICT (connector, jurisdiction) DO NOTHING
    RETURNING jurisdiction`;
  seededRI = inserted.length === 1;
  db = connectApi(4); // > 3, so the concurrent POSTs are not serialised by the pool
  app = buildApp({ db, sessionSecret: TEST_SESSION_SECRET });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await closeApi(db);
  if (admin) {
    if (seededRI) {
      await admin`DELETE FROM subscription WHERE connector = 'openstates' AND jurisdiction = 'RI'`;
      await admin`DELETE FROM source_config WHERE connector = 'openstates' AND jurisdiction = 'RI'`;
    }
    await admin.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  const email = `subs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@warmind.invalid`;
  const [row] = await admin<{ id: string }[]>`
    INSERT INTO app_user (email, activated) VALUES (${email}, TRUE) RETURNING id::text AS id`;
  userId = row!.id;
  cookie = await sessionCookie(app, userId);
});

afterEach(async () => {
  if (userId) await admin`DELETE FROM app_user WHERE id = ${userId}`; // cascades subscriptions
});

const post = (payload: object, c = cookie) =>
  app.inject({ method: 'POST', url: '/api/subscriptions', headers: { cookie: c }, payload });
const list = (c = cookie) => app.inject({ method: 'GET', url: '/api/subscriptions', headers: { cookie: c } });
const cancel = (id: string, c = cookie) =>
  app.inject({ method: 'DELETE', url: `/api/subscriptions/${id}`, headers: { cookie: c } });

describe('the cap is the index', () => {
  it('THREE CONCURRENT claims: exactly two land, the third is a clean refusal naming the cap', async () => {
    const results = await Promise.all([post(MA_PEOPLE), post(MA_BILLS), post(RI_PEOPLE)]);
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, 201, 409]);

    const won = results.filter((r) => r.statusCode === 201).map((r) => r.json() as Envelope<Subscription>);
    for (const b of won) expect(isEnvelope(b)).toBe(true);
    expect(won.map((b) => b.data[0]!.slot).sort()).toEqual([1, 2]);

    const lost = results.find((r) => r.statusCode === 409)!;
    expect(lost.json()).toMatchObject({ error: 'no_free_slots', cap: SLOT_CAP });
    expect(lost.json().message).toMatch(/cap is 2/);

    // And the database agrees: two live rows, never three.
    const [n] = await admin<{ n: string }[]>`
      SELECT count(*) AS n FROM subscription WHERE user_id = ${userId} AND cancelled_at IS NULL`;
    expect(Number(n!.n)).toBe(2);
  });

  it('cancelling frees the slot for immediate reuse — the partial index ignores cancelled rows', async () => {
    const a = (await post(MA_PEOPLE)).json() as Envelope<Subscription>;
    const b = (await post(MA_BILLS)).json() as Envelope<Subscription>;
    expect((await post(RI_PEOPLE)).statusCode).toBe(409);

    const freed = a.data[0]!;
    const c = await cancel(freed.id);
    expect(c.statusCode).toBe(200);
    expect((c.json() as Envelope<Subscription>).data[0]!.cancelled_at).not.toBeNull();

    const again = await post(RI_PEOPLE);
    expect(again.statusCode).toBe(201);
    expect((again.json() as Envelope<Subscription>).data[0]!.slot).toBe(freed.slot);

    // The cancelled row is kept as history, not deleted.
    const [kept] = await admin<{ cancelled_at: Date | null }[]>`
      SELECT cancelled_at FROM subscription WHERE id = ${freed.id}`;
    expect(kept?.cancelled_at).toBeInstanceOf(Date);

    // Re-claiming what was cancelled is fine too, once a slot is free.
    expect((await cancel(b.data[0]!.id)).statusCode).toBe(200);
    expect((await post(MA_PEOPLE)).statusCode).toBe(201);
  });

  it('claiming the same thing twice is refused by subscription_once_idx', async () => {
    expect((await post(MA_PEOPLE)).statusCode).toBe(201);
    const dup = await post({ jurisdiction: 'ma', endpoint: 'people' }); // case does not dodge it
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toMatchObject({ error: 'already_subscribed' });
    // The refused duplicate did not waste the second slot.
    expect((await post(MA_BILLS)).statusCode).toBe(201);
  });
});

describe('GET and DELETE', () => {
  it('no subscriptions says so', async () => {
    const res = await list();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: [], reason: 'no_subscriptions' });
  });

  it('lists live subscriptions; a configured-but-disabled state is held and flagged', async () => {
    expect((await post(RI_PEOPLE)).statusCode).toBe(201);
    const body = (await list()).json() as Envelope<Subscription>;
    expect(isEnvelope(body)).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({ jurisdiction: 'RI', endpoint: 'people', slot: 1, source_enabled: false });
  });

  it('an unconfigured state, or a bad body, is refused — not a 500', async () => {
    expect((await post({ jurisdiction: 'ZZ', endpoint: 'people' })).statusCode).toBe(404);
    expect((await post({ jurisdiction: 'MASS', endpoint: 'people' })).statusCode).toBe(400);
    expect((await post({ jurisdiction: 'MA', endpoint: 'votes' })).statusCode).toBe(400);
    expect((await post({})).statusCode).toBe(400);
  });

  it('cancelling an unknown or an already-cancelled id is a 404; a non-numeric one a 400', async () => {
    const mine = (await post(MA_PEOPLE)).json() as Envelope<Subscription>;
    const id = mine.data[0]!.id;
    expect((await cancel('999999999999')).statusCode).toBe(404);
    expect((await cancel('abc')).statusCode).toBe(400);
    expect((await cancel(id)).statusCode).toBe(200);
    expect((await cancel(id)).statusCode).toBe(404);
  });
});

describe('the gate', () => {
  it('an unactivated user gets nothing from any of the three endpoints', async () => {
    const sys = await sessionCookie(app, await systemUserId(db));
    expect((await list(sys)).statusCode).toBe(403);
    expect((await post(MA_PEOPLE, sys)).statusCode).toBe(403);
    expect((await cancel('1', sys)).statusCode).toBe(403);
    // And no session at all is a 401.
    expect((await app.inject({ method: 'GET', url: '/api/subscriptions' })).statusCode).toBe(401);
    const [n] = await admin<{ n: string }[]>`
      SELECT count(*) AS n FROM subscription s JOIN app_user u ON u.id = s.user_id
      WHERE u.email = 'system@warmind.invalid'`;
    expect(Number(n!.n)).toBe(0);
  });
});
