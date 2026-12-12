// The read endpoints ( TASK-5283, plan 191 step 4.b ) against REAL MA data —
// through app.inject() and the read-only pool. Needs db-up, warmind-migrate and
// `warmind-ingest MA`; run by `npm run test:live`, never by `npm run test`.
// No MA data is a failure here, not a skip.
//
// The half that needs no ingested data — parameter refusals and the
// never_ingested answers — lives in read-endpoints.test.ts ( task:5395 ).

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import '../src/env.js';
import { buildApp } from '../src/app.js';
import { closeApi, connectApi, type Db } from '../src/db.js';
import { isEnvelope, type Envelope } from '../src/envelope.js';
import type { Legislator, LegislatorDetail } from '../src/routes/legislators.js';
import type { IngestRun } from '../src/routes/runs.js';
import { activatedUserId, sessionCookie, TEST_SESSION_SECRET } from './session.js';

let db: Db;
let userId: string;

beforeAll(async () => {
  db = connectApi(1);
  userId = await activatedUserId(db); // past the gate ( TASK-5285 )
});

afterAll(async () => {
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

function expectProvenance(records: { provenance: { source_url: string; fetched_at: string; ingest_run: string } }[]) {
  for (const r of records) {
    expect(r.provenance.source_url).toBeTruthy();
    expect(r.provenance.source_url).not.toMatch(/apikey|X-API-KEY/i);
    expect(Number.isNaN(Date.parse(r.provenance.fetched_at))).toBe(false);
    expect(r.provenance.ingest_run).toMatch(/^\d+$/);
  }
}

describe('GET /api/legislators', () => {
  it('returns real MA records, EVERY one with a source URL and fetched_at', async () => {
    const res = await get('/api/legislators');
    expect(res.statusCode).toBe(200);
    const body = res.json() as Envelope<Legislator>;
    expect(isEnvelope(body)).toBe(true);
    expect(body.data.length).toBeGreaterThan(0);
    expectProvenance(body.data);
    for (const r of body.data) expect(r.provenance.source_url).toMatch(/^https:\/\/v3\.openstates\.org\//);
  });

  it('carries name, chamber, the RAW district string and public contact — and no geography', async () => {
    const body = (await get('/api/legislators?jurisdiction=MA')).json() as Envelope<Legislator>;
    expect(body.data.length).toBeGreaterThan(0);
    const withChamber = body.data.filter((r) => r.chamber !== null);
    expect(withChamber.length).toBeGreaterThan(0);
    for (const r of withChamber) {
      expect(typeof r.name).toBe('string');
      expect(['upper', 'lower']).toContain(r.chamber);
      expect(typeof r.district).toBe('string'); // e.g. "3rd Suffolk", exactly as the source printed it
    }
    expect(body.data.some((r) => r.contacts.some((c) => c.kind === 'email'))).toBe(true);
    for (const r of body.data) {
      expect(r).not.toHaveProperty('home_geoid');
      expect(r.jurisdiction).toBe('MA');
    }
  });

  it('the district string agrees with the capture the record cites', async () => {
    const body = (await get('/api/legislators?jurisdiction=MA')).json() as Envelope<Legislator>;
    const r = body.data.find((x) => x.district !== null)!;
    const [raw] = await db.read<{ district: string }[]>`
      SELECT p->'current_role'->>'district' AS district
      FROM entity e JOIN raw_fetch f ON f.id = e.raw_fetch_id
      CROSS JOIN LATERAL jsonb_array_elements(f.body->'results') p
      WHERE e.id = ${r.id} AND p->>'id' = e.source_id`;
    expect(r.district).toBe(raw!.district);
  });

  it('filters by chamber', async () => {
    const all = (await get('/api/legislators?jurisdiction=MA')).json() as Envelope<Legislator>;
    const upper = (await get('/api/legislators?jurisdiction=MA&chamber=upper')).json() as Envelope<Legislator>;
    const lower = (await get('/api/legislators?jurisdiction=MA&chamber=lower')).json() as Envelope<Legislator>;
    expect(upper.data.length).toBeGreaterThan(0);
    expect(lower.data.length).toBeGreaterThan(upper.data.length); // 160 reps vs 40 senators
    expect(upper.data.every((r) => r.chamber === 'upper')).toBe(true);
    expect(lower.data.every((r) => r.chamber === 'lower')).toBe(true);
    expect(upper.data.length + lower.data.length).toBeLessThanOrEqual(all.data.length);
  });
});

describe('GET /api/legislators/:id', () => {
  it('one legislator, with provenance and its sponsorship edges', async () => {
    const list = (await get('/api/legislators?jurisdiction=MA&chamber=upper')).json() as Envelope<Legislator>;
    const one = list.data[0]!;
    const res = await get(`/api/legislators/${one.id}`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as Envelope<LegislatorDetail>;
    expect(isEnvelope(body)).toBe(true);
    expect(body.data).toHaveLength(1);
    const d = body.data[0]!;
    const { sponsorships, ...rest } = d;
    expect(rest).toEqual(one);
    expect(Array.isArray(sponsorships)).toBe(true);
    const [count] = await db.read<{ n: string }[]>`
      SELECT count(*) AS n FROM entity_rel
      WHERE rel = 'sponsored' AND (from_entity = ${one.id} OR to_entity = ${one.id})`;
    expect(sponsorships).toHaveLength(Number(count!.n));
  });
});

describe('GET /api/ingest-runs', () => {
  it('lists runs with provenance on every record, and the drop counts the ingest recorded', async () => {
    const res = await get('/api/ingest-runs');
    expect(res.statusCode).toBe(200);
    const body = res.json() as Envelope<IngestRun>;
    expect(isEnvelope(body)).toBe(true);
    expect(body.data.length).toBeGreaterThan(0);
    expectProvenance(body.data);

    const recorded = await db.read<{ id: string; drop_count: string | null; records_read: string | null }[]>`
      SELECT id, drop_count, records_read FROM ingest_run`;
    const byId = new Map(recorded.map((r) => [String(r.id), r]));
    for (const run of body.data) {
      const db_ = byId.get(run.id)!;
      expect(run.drop_count).toBe(db_.drop_count === null ? null : Number(db_.drop_count));
      expect(run.records_read).toBe(db_.records_read === null ? null : Number(db_.records_read));
    }

    const map = body.data.find((r) => r.stage === 'map' && r.status === 'ok' && r.scope.state === 'MA');
    expect(map, 'an ok MA map run').toBeDefined();
    expect(typeof map!.drop_count).toBe('number');
    expect(map!.drops).not.toBeNull();
    expect(Array.isArray(map!.drops!.dropped)).toBe(true);
    expect(Array.isArray(map!.drops!.nulled)).toBe(true);
    // A map run is cited by the fetch it read.
    expect(map!.provenance.ingest_run).toBe(map!.input_run);
    expect(map!.provenance.source_url).toMatch(/^https:\/\//);
  });

  it('filters by jurisdiction', async () => {
    const ma = (await get('/api/ingest-runs?jurisdiction=ma')).json() as Envelope<IngestRun>;
    expect(ma.data.length).toBeGreaterThan(0);
    expect(ma.data.every((r) => r.scope.state === 'MA')).toBe(true);
  });
});
