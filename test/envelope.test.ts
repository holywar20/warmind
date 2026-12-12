// The response envelope ( TASK-5282, seam D9 ).
//
// Three layers of proof:
//   1. TYPE — the @ts-expect-error lines below are checked by warmind-typecheck
//      ( tsconfig includes test/ ). If `{ data: [], reason: null }` ever became
//      a legal Envelope, the directive would go unused and typecheck would fail.
//   2. CONSTRUCTORS — no input to envelope() or respond() yields empty data
//      with a null reason, and no record without provenance gets through.
//   3. A REAL HANDLER — through app.inject() and the read-only pool, a
//      configured, enabled, never-ingested state answers `never_ingested`,
//      not `[]`. Needs db-up and warmind-migrate.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import '../src/env.js';
import { requireEnv } from '../src/env.js';
import {
  EMPTY_REASONS,
  envelope,
  isEnvelope,
  ProvenanceMissing,
  respond,
  type EmptyReason,
  type Envelope,
  type Sourced,
} from '../src/envelope.js';
import { buildApp } from '../src/app.js';
import { closeApi, connectApi, type Db } from '../src/db.js';
import { activatedUserId, sessionCookie, TEST_SESSION_SECRET } from './session.js';

type Row = { name: string };
const prov = { source_url: 'https://v3.openstates.org/people?page=1', fetched_at: '2026-12-08T00:00:00.000Z', ingest_run: '6' };
const good: Sourced<Row> = { name: 'A', provenance: prov };

describe('the type admits no empty data without a reason', () => {
  it('compiles only the two legal arms', () => {
    const ok1: Envelope<Row> = { data: [good], reason: null };
    const ok2: Envelope<Row> = { data: [], reason: 'never_ingested' };
    // @ts-expect-error — empty data with a null reason is not an Envelope
    const bad1: Envelope<Row> = { data: [], reason: null };
    // @ts-expect-error — data with a reason is not an Envelope either
    const bad2: Envelope<Row> = { data: [good], reason: 'no_data' };
    // @ts-expect-error — the reason is a closed set
    const bad3: Envelope<Row> = { data: [], reason: 'empty' };
    // @ts-expect-error — a record without provenance is not Sourced
    const bad4: Envelope<Row> = { data: [{ name: 'A' }], reason: null };
    // @ts-expect-error — envelope() requires the empty-reason argument ( and refuses at runtime too )
    expect(() => envelope<Row>([])).toThrow(TypeError);
    expect([ok1, ok2, bad1, bad2, bad3, bad4]).toHaveLength(6);
  });
});

describe('the constructors', () => {
  it('every empty envelope carries the reason it was given', () => {
    for (const r of EMPTY_REASONS) {
      const e = envelope<Row>([], r);
      expect(e).toEqual({ data: [], reason: r });
      expect(isEnvelope(e)).toBe(true);
    }
  });

  it('refuses a null or unknown reason at runtime, for a caller the type cannot see', () => {
    expect(() => envelope<Row>([], null as unknown as EmptyReason)).toThrow(TypeError);
    expect(() => envelope<Row>([], 'empty' as unknown as EmptyReason)).toThrow(TypeError);
  });

  it('non-empty data has reason null', () => {
    expect(envelope([good], 'no_data')).toEqual({ data: [good], reason: null });
  });

  it('respond() asks why only when empty, and its answer lands', async () => {
    let asked = 0;
    const full = await respond([good], () => { asked++; return 'no_data'; });
    expect(full.reason).toBeNull();
    expect(asked).toBe(0);
    const empty = await respond<Row>([], async (): Promise<EmptyReason> => { asked++; return 'not_enabled'; });
    expect(empty).toEqual({ data: [], reason: 'not_enabled' });
    expect(asked).toBe(1);
  });

  it('a record missing any provenance field is refused, not sent', () => {
    for (const f of ['source_url', 'fetched_at', 'ingest_run'] as const) {
      const row = { name: 'A', provenance: { ...prov, [f]: '' } };
      expect(() => envelope([row], 'no_data')).toThrow(ProvenanceMissing);
    }
    expect(() => envelope([{ name: 'A' } as unknown as Sourced<Row>], 'no_data')).toThrow(ProvenanceMissing);
  });

  it('isEnvelope rejects the shapes that are bugs', () => {
    expect(isEnvelope({ data: [], reason: null })).toBe(false);
    expect(isEnvelope([])).toBe(false);
    expect(isEnvelope({ data: [{ name: 'A' }], reason: null })).toBe(false);
    expect(isEnvelope({ data: [good], reason: 'no_data' })).toBe(false);
  });
});

// ---------------------------------------------------------- the real handler
// ZZ is configured and enabled with no run; ZY is configured and disabled; QQ
// does not exist. Seeded as warmind_app ( which may INSERT source_config ) and
// removed afterwards; the handler itself reads through warmind_api_read.

let seed: postgres.Sql;
let db: Db;
let userId: string;

beforeAll(async () => {
  seed = postgres(requireEnv('DATABASE_URL'), { max: 1, onnotice: () => {} });
  await seed`
    INSERT INTO source_config (connector, jurisdiction, os_jurisdiction, enabled)
    VALUES ('openstates', 'ZZ', 'ocd-jurisdiction/test:zz', TRUE),
           ('openstates', 'ZY', 'ocd-jurisdiction/test:zy', FALSE)
    ON CONFLICT (connector, jurisdiction) DO UPDATE SET enabled = EXCLUDED.enabled`;
  db = connectApi(1);
  userId = await activatedUserId(db); // past the gate ( TASK-5285 )
});

afterAll(async () => {
  if (seed) {
    await seed`DELETE FROM source_config WHERE connector = 'openstates' AND jurisdiction IN ('ZZ', 'ZY')`;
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

describe('GET /api/legislators?jurisdiction=', () => {
  it('an enabled state that was never ingested answers never_ingested, not []', async () => {
    const res = await get('/api/legislators?jurisdiction=ZZ');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: [], reason: 'never_ingested' });
  });

  it('a configured but disabled state answers not_enabled', async () => {
    expect((await get('/api/legislators?jurisdiction=zy')).json()).toEqual({ data: [], reason: 'not_enabled' });
  });

  it('an unconfigured state answers not_configured', async () => {
    expect((await get('/api/legislators?jurisdiction=QQ')).json()).toEqual({ data: [], reason: 'not_configured' });
  });

  it('a bad code is a 400, not an envelope', async () => {
    expect((await get('/api/legislators?jurisdiction=MASS')).statusCode).toBe(400);
  });

  it('MA: every record carries the URL, fetched_at and fetch run it came from', async () => {
    const res = await get('/api/legislators?jurisdiction=MA');
    expect(res.statusCode).toBe(200);
    const body = res.json() as Envelope<{ id: string; name: string }>;
    expect(isEnvelope(body)).toBe(true);
    if (body.data.length === 0) {
      // Not ingested in this database — the reason must still say so.
      expect(body.reason).toBe('never_ingested');
      return;
    }
    // Cross-check one record's provenance against raw_fetch itself.
    const first = body.data[0]!;
    const [f] = await db.read<{ source_url: string; fetched_at: Date; run_id: string }[]>`
      SELECT f.source_url, f.fetched_at, f.run_id FROM entity e JOIN raw_fetch f ON f.id = e.raw_fetch_id
      WHERE e.id = ${first.id}`;
    expect(first.provenance).toEqual({
      source_url: f!.source_url,
      fetched_at: f!.fetched_at.toISOString(),
      ingest_run: String(f!.run_id),
    });
    for (const r of body.data) {
      expect(r.provenance.source_url).toMatch(/^https:\/\//);
      expect(r.provenance.source_url).not.toMatch(/apikey|X-API-KEY/i);
      expect(Number.isNaN(Date.parse(r.provenance.fetched_at))).toBe(false);
    }
  });
});
