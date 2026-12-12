// The read endpoints ( TASK-5283, plan 191 step 4.b ) — the half that needs NO
// ingested data, so it passes on a freshly migrated database: parameter
// refusals, unknown ids, and the never_ingested answer. Through app.inject()
// and the read-only pool. Needs db-up and warmind-migrate.
//
// Everything that reads real MA records is in read-endpoints-live.test.ts,
// run by `npm run test:live` after `warmind-ingest MA` ( task:5395 ).
//
// NY is seeded configured-and-enabled for the duration ( as warmind_app ) if
// it is not already configured, and removed afterwards only if this file put
// it there — a real NY row is never touched.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import '../src/env.js';
import { requireEnv } from '../src/env.js';
import { buildApp } from '../src/app.js';
import { closeApi, connectApi, type Db } from '../src/db.js';
import { activatedUserId, sessionCookie, TEST_SESSION_SECRET } from './session.js';

let seed: postgres.Sql;
let db: Db;
let seededNY = false;
let userId: string;

beforeAll(async () => {
  seed = postgres(requireEnv('DATABASE_URL'), { max: 1, onnotice: () => {} });
  const inserted = await seed`
    INSERT INTO source_config (connector, jurisdiction, os_jurisdiction, enabled)
    VALUES ('openstates', 'NY', 'ocd-jurisdiction/country:us/state:ny/government', TRUE)
    ON CONFLICT (connector, jurisdiction) DO NOTHING
    RETURNING jurisdiction`;
  seededNY = inserted.length === 1;
  db = connectApi(1);
  userId = await activatedUserId(db); // past the gate ( TASK-5285 )
});

afterAll(async () => {
  if (seed) {
    if (seededNY) await seed`DELETE FROM source_config WHERE connector = 'openstates' AND jurisdiction = 'NY'`;
    await seed.end({ timeout: 5 });
  }
  if (db) await closeApi(db);
});

async function get(url: string) {
  const app = buildApp({ db, sessionSecret: TEST_SESSION_SECRET });
  try {
    return await app.inject({ method: 'GET', url, headers: { cookie: await sessionCookie(app, userId) } });
  } finally {
    await app.close();
  }
}

describe('GET /api/legislators', () => {
  it('a bad chamber or jurisdiction is a 400', async () => {
    expect((await get('/api/legislators?chamber=house')).statusCode).toBe(400);
    expect((await get('/api/legislators?jurisdiction=MASS')).statusCode).toBe(400);
  });

  it('NY — configured, never ingested — answers never_ingested, not []', async () => {
    const res = await get('/api/legislators?jurisdiction=NY');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: [], reason: 'never_ingested' });
  });
});

describe('GET /api/legislators/:id', () => {
  it('an unknown id is a 404; a non-numeric id is a 400', async () => {
    expect((await get('/api/legislators/999999999999')).statusCode).toBe(404);
    expect((await get('/api/legislators/MA')).statusCode).toBe(400);
  });
});

describe('GET /api/ingest-runs', () => {
  it('an un-ingested jurisdiction says why', async () => {
    expect((await get('/api/ingest-runs?jurisdiction=NY')).json()).toEqual({ data: [], reason: 'never_ingested' });
  });

  it('bad parameters are a 400', async () => {
    expect((await get('/api/ingest-runs?limit=0')).statusCode).toBe(400);
    expect((await get('/api/ingest-runs?limit=abc')).statusCode).toBe(400);
    expect((await get('/api/ingest-runs?jurisdiction=New')).statusCode).toBe(400);
  });
});
