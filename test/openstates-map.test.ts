// The map verb ( TASK-5281 ) against the real database, as warmind_app, inside
// a rolled-back transaction — so nothing here disturbs the presented layer.
// Needs db-up and warmind-migrate ( through 003 ). No network, no credential.
//
// The fixture is page 1 of /people ( 50 records ). Each DB test stores it as a
// fresh fetch run, which makes it the latest capture and so the one map reads.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import '../src/env.js';
import { APP_DIR, requireEnv } from '../src/env.js';
import { storeRaw } from '../src/ingest.js';
import { mapPerson, runMap } from '../src/connectors/openstates/map.js';
import { RecordDrop, date, str, arr } from '../src/connectors/coerce.js';

const ROLLBACK = new Error('rollback');
let app: postgres.Sql;
let fixtureText: string;
let fixture: { results: Record<string, unknown>[] };

beforeAll(async () => {
  app = postgres(requireEnv('DATABASE_URL'), { max: 1, onnotice: () => {} });
  fixtureText = await readFile(path.join(APP_DIR, 'fixtures', 'openstates-people-ma.json'), 'utf8');
  fixture = JSON.parse(fixtureText);
});
afterAll(async () => {
  await app?.end({ timeout: 5 });
});

async function inRollback(fn: (db: postgres.Sql) => Promise<void>) {
  try {
    await app.begin(async (tx) => {
      await fn(tx as unknown as postgres.Sql);
      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
}

/** A fresh ok fetch run for MA holding the given pages, stored the way fetch stores them. */
async function seedCapture(db: postgres.Sql, pages: string[]): Promise<string> {
  const [run] = await db<{ id: string }[]>`
    INSERT INTO ingest_run (connector, stage, scope_state, status, finished_at)
    VALUES ('openstates', 'fetch', 'MA', 'ok', now()) RETURNING id`;
  for (const [i, bodyText] of pages.entries()) {
    await storeRaw(db, run!.id, { endpoint: 'people', sourceUrl: `fixture://people?page=${i + 1}`, httpStatus: 200, bodyText });
  }
  return run!.id;
}

async function presented(db: postgres.Sql) {
  const [r] = await db<{ n: number; ids: string; fields: string }[]>`
    SELECT count(*)::int AS n,
           md5(string_agg(source_id, ',' ORDER BY source_id)) AS ids,
           md5(string_agg(concat_ws('|', source_id, kind, name, name_norm, home_level, home_geoid,
                                    source_jurisdiction, raw_fetch_id), ',' ORDER BY source_id)) AS fields
    FROM entity WHERE source = 'openstates' AND source_jurisdiction = 'MA'`;
  const [c] = await db<{ n: number; vals: string }[]>`
    SELECT count(*)::int AS n, md5(string_agg(e.source_id || '|' || c.value, ',' ORDER BY e.source_id, c.value)) AS vals
    FROM entity_contact c JOIN entity e ON e.id = c.entity_id
    WHERE e.source = 'openstates' AND e.source_jurisdiction = 'MA'`;
  return { ...r!, contacts: c!.n, contactVals: c!.vals };
}

const quiet = () => {};

describe('coerce — R5 at the boundary', () => {
  it('"" is absence, never a value', () => {
    expect(str('')).toBeNull();
    expect(str('   ')).toBeNull();
    expect(date('', 'death_date')).toBeNull();
    expect(str(42)).toBe('42');
  });
  it('a present but malformed date is a drop, not a null', () => {
    expect(() => date('1978-13-45', 'birth_date')).toThrow(RecordDrop);
    expect(date('1978-06-07', 'birth_date')).toBe('1978-06-07');
  });
  it('a single object where an array was documented becomes an array', () => {
    expect(arr({ a: 1 })).toEqual([{ a: 1 }]);
    expect(arr(null)).toEqual([]);
  });
});

describe('mapPerson', () => {
  it('maps a legislator: chamber to level, office email kept, no geoid', () => {
    const row = mapPerson(fixture.results[0], '1', quiet);
    expect(row).toMatchObject({
      sourceId: 'ocd-person/4183f327-e2a6-4b1a-9d23-161da1b5e261',
      name: 'Aaron Michlewitz',
      homeLevel: 'sldl',
      email: 'aaron.m.michlewitz@mahouse.gov',
    });
  });
  it('keeps the executive ( Attorney General ) with home_level NULL, and says why', () => {
    const nulled: string[] = [];
    const ag = fixture.results.find((r) => (r.current_role as { org_classification?: string }).org_classification === 'executive');
    const row = mapPerson(ag, '1', (reason) => nulled.push(reason));
    expect(row.homeLevel).toBeNull();
    expect(row.email).toBeNull();
    expect(nulled).toEqual(['home_level: executive, no chamber', 'no email']);
  });
  it('a record with no id is the one per-record fatal', () => {
    const { id: _id, ...noId } = fixture.results[0]!;
    expect(() => mapPerson(noId, '1', quiet)).toThrow(/no id/);
  });
});

describe('runMap — flush and fill against the database', () => {
  it('fills from the latest capture; every row carries provenance; no "" anywhere; home_geoid NULL ( B2 )', async () => {
    await inRollback(async (db) => {
      const fetchRun = await seedCapture(db, [fixtureText]);
      const res = await runMap(db, { jurisdiction: 'MA', log: quiet });
      expect(res).toMatchObject({ status: 'ok', inputRunId: fetchRun, read: 50, mapped: 50, dropped: [] });

      const [r] = await db<{ n: number; nosrc: number; geoid: number; empty: number; noraw: number }[]>`
        SELECT count(*)::int AS n,
               count(*) FILTER (WHERE source IS NULL OR source_id IS NULL OR source_jurisdiction IS NULL)::int AS nosrc,
               count(*) FILTER (WHERE home_geoid IS NOT NULL)::int AS geoid,
               count(*) FILTER (WHERE name = '' OR home_level = '')::int AS empty,
               count(*) FILTER (WHERE raw_fetch_id IS NULL)::int AS noraw
        FROM entity WHERE source = 'openstates'`;
      expect(r).toEqual({ n: 50, nosrc: 0, geoid: 0, empty: 0, noraw: 0 });

      const [c] = await db<{ n: number; empty: number }[]>`
        SELECT count(*)::int AS n, count(*) FILTER (WHERE value = '')::int AS empty
        FROM entity_contact c JOIN entity e ON e.id = c.entity_id WHERE e.source = 'openstates' AND c.kind = 'email'`;
      expect(c).toEqual({ n: 49, empty: 0 }); // 49 of 50 have one — the AG does not
    });
  });

  it('R9: a second run leaves the presented layer identical — count, ids, field values, contacts', async () => {
    await inRollback(async (db) => {
      await seedCapture(db, [fixtureText]);
      await runMap(db, { jurisdiction: 'MA', log: quiet });
      const first = await presented(db);
      await runMap(db, { jurisdiction: 'MA', log: quiet });
      const second = await presented(db);
      expect(second).toEqual(first);
      expect(first.n).toBe(50);
      const [dup] = await db<{ n: number }[]>`
        SELECT count(*)::int AS n FROM (SELECT source, source_id FROM entity WHERE source = 'openstates'
          GROUP BY 1, 2 HAVING count(*) > 1) d`;
      expect(dup!.n).toBe(0);
    });
  });

  it('flush and fill is ONE transaction: a failure mid-fill leaves the previous contents intact', async () => {
    await inRollback(async (db) => {
      await seedCapture(db, [fixtureText]);
      await runMap(db, { jurisdiction: 'MA', log: quiet });
      const before = await presented(db);

      const res = await runMap(db, {
        jurisdiction: 'MA',
        log: quiet,
        hooks: { afterInsert: (n) => { if (n === 20) throw new Error('injected failure mid-fill'); } },
      });
      expect(res.status).toBe('failed');
      expect(res.failure).toMatch(/injected failure/);
      expect(await presented(db)).toEqual(before); // not empty, not 20 rows — the previous 50

      const [run] = await db<{ status: string; failure_reason: string }[]>`
        SELECT status, failure_reason FROM ingest_run WHERE id = ${res.runId}`;
      expect(run).toEqual({ status: 'failed', failure_reason: 'injected failure mid-fill' });
    });
  });

  it('R3 + R6: a no-id record and a bad-date record are dropped and counted, with two distinct reasons', async () => {
    await inRollback(async (db) => {
      const { id: _id, ...noId } = fixture.results[0]!;
      const badDate = { ...fixture.results[1]!, id: 'ocd-person/00000000-0000-4000-8000-000000000bad', birth_date: '1978-13-45' };
      const corrupt = JSON.stringify({ results: [noId, badDate], pagination: { per_page: 50, page: 6, max_page: 6, total_items: 52 } });
      await seedCapture(db, [fixtureText, corrupt]);

      const res = await runMap(db, { jurisdiction: 'MA', log: quiet });
      expect(res).toMatchObject({ status: 'ok', read: 52, mapped: 50 });
      expect(res.dropped.map((d) => [d.reason, d.count]).sort()).toEqual([['bad date', 1], ['no id', 1]]);
      expect(res.summary).toMatch(/dropped 2 \( 1 bad date, 1 no id \)/);

      const [run] = await db<{ drop_count: number; reasons: string[]; records_read: number; row_count: number }[]>`
        SELECT drop_count::int, records_read::int, row_count::int,
               ARRAY(SELECT d->>'reason' FROM jsonb_array_elements(drops->'dropped') d ORDER BY 1) AS reasons
        FROM ingest_run WHERE id = ${res.runId}`;
      expect(run).toEqual({ drop_count: 2, records_read: 52, row_count: 50, reasons: ['bad date', 'no id'] });

      const [n] = await db<{ n: number }[]>`SELECT count(*)::int AS n FROM entity WHERE source = 'openstates'`;
      expect(n!.n).toBe(50);
    });
  });

  it('R7: a drop rate over 10% fails the run and does not touch the presented layer', async () => {
    await inRollback(async (db) => {
      await seedCapture(db, [fixtureText]);
      await runMap(db, { jurisdiction: 'MA', log: quiet });
      const before = await presented(db);

      const broken = JSON.parse(fixtureText) as { results: Record<string, unknown>[] };
      broken.results = broken.results.map((r, i) => (i < 10 ? { ...r, id: '' } : r)); // 20% no id
      await seedCapture(db, [JSON.stringify(broken)]);
      const res = await runMap(db, { jurisdiction: 'MA', log: quiet });
      expect(res.status).toBe('failed');
      expect(res.failure).toMatch(/drop rate 20\.0%/);
      expect(await presented(db)).toEqual(before);
    });
  });

  // ---- the flush guard ( TASK-5393 ). Each case fails against the pre-guard
  // code, where the second map succeeds and the annotation is cascaded away.
  type Annotate = (db: postgres.Sql, entityId: string, sysId: string) => Promise<void>;
  type Survives = (db: postgres.Sql, entityId: string) => Promise<number>;
  const guardCases: [string, RegExp, Annotate, Survives][] = [
    [
      'field_claim',
      /1 field_claim/,
      async (db, id) => {
        await db`INSERT INTO field_claim (entity_id, field, value, actor_type, actor_ref)
                 VALUES (${id}, 'focus', 'housing', 'human', 'test')`;
      },
      async (db, id) => (await db<{ n: number }[]>`SELECT count(*)::int AS n FROM field_claim WHERE entity_id = ${id}`)[0]!.n,
    ],
    [
      'entity_keyword',
      /1 entity_keyword/,
      async (db, id, sys) => {
        await db`INSERT INTO entity_keyword (entity_id, keyword, added_by) VALUES (${id}, 'zoning', ${sys})`;
      },
      async (db, id) => (await db<{ n: number }[]>`SELECT count(*)::int AS n FROM entity_keyword WHERE entity_id = ${id}`)[0]!.n,
    ],
    [
      'alignment',
      /1 alignment/,
      async (db, id, sys) => {
        await db`UPDATE entity SET alignment = 'ally', alignment_by = ${sys}, alignment_at = now(),
                   alignment_note = 'test' WHERE id = ${id}`;
      },
      async (db, id) =>
        (await db<{ n: number }[]>`SELECT count(*)::int AS n FROM entity WHERE id = ${id} AND alignment = 'ally'`)[0]!.n,
    ],
    [
      'tag_assignment',
      /1 tag_assignment/,
      async (db, id) => {
        await db`INSERT INTO tag (slug, label, category, description)
                 VALUES ('test-flush-guard', 'Test', 'issue', 'flush guard test') ON CONFLICT DO NOTHING`;
        await db`INSERT INTO tag_assignment (subject_kind, subject_id, slug, actor_type, actor_ref)
                 VALUES ('entity', ${id}, 'test-flush-guard', 'human', 'test')`;
      },
      async (db, id) =>
        (await db<{ n: number }[]>`SELECT count(*)::int AS n FROM tag_assignment
                                   WHERE subject_kind = 'entity' AND subject_id = ${id}`)[0]!.n,
    ],
  ];

  for (const [what, reason, annotate, survives] of guardCases) {
    it(`flush guard: one ${what} on an in-scope entity fails the refill; the annotation and the surface survive`, async () => {
      await inRollback(async (db) => {
        await seedCapture(db, [fixtureText]);
        expect((await runMap(db, { jurisdiction: 'MA', log: quiet })).status).toBe('ok');
        const [e] = await db<{ id: string }[]>`
          SELECT id FROM entity WHERE source = 'openstates' AND source_jurisdiction = 'MA' ORDER BY source_id LIMIT 1`;
        const [sys] = await db<{ id: string }[]>`SELECT id FROM app_user WHERE email = 'system@warmind.invalid'`;
        await annotate(db, e!.id, sys!.id);
        const before = await presented(db);

        const res = await runMap(db, { jurisdiction: 'MA', log: quiet });
        expect(res.status).toBe('failed');
        expect(res.failure).toMatch(/flush refused/);
        expect(res.failure).toMatch(reason);

        expect(await survives(db, e!.id)).toBe(1);
        expect(await presented(db)).toEqual(before);

        const [run] = await db<{ status: string; failure_reason: string }[]>`
          SELECT status, failure_reason FROM ingest_run WHERE id = ${res.runId}`;
        expect(run!.status).toBe('failed');
        expect(run!.failure_reason).toMatch(reason);
      });
    });
  }

  it('flush guard: annotation OUTSIDE the scope does not block the refill', async () => {
    await inRollback(async (db) => {
      await seedCapture(db, [fixtureText]);
      await runMap(db, { jurisdiction: 'MA', log: quiet });
      const [sys] = await db<{ id: string }[]>`SELECT id FROM app_user WHERE email = 'system@warmind.invalid'`;
      const [other] = await db<{ id: string }[]>`
        INSERT INTO entity (kind, name, name_norm, created_by, alignment, source, source_id, source_jurisdiction)
        VALUES ('org', 'Elsewhere', 'elsewhere', ${sys!.id}, 'ally', 'openstates', 'test/elsewhere', 'NH') RETURNING id`;
      await db`INSERT INTO field_claim (entity_id, field, value, actor_type, actor_ref)
               VALUES (${other!.id}, 'focus', 'x', 'human', 'test')`;
      const res = await runMap(db, { jurisdiction: 'MA', log: quiet });
      expect(res).toMatchObject({ status: 'ok', mapped: 50 });
      const [n] = await db<{ n: number }[]>`SELECT count(*)::int AS n FROM field_claim WHERE entity_id = ${other!.id}`;
      expect(n!.n).toBe(1);
    });
  });

  it('migration 005: annotation FKs RESTRICT; presented children still CASCADE', async () => {
    const rows = await app<{ tbl: string; del: string }[]>`
      SELECT conrelid::regclass::text AS tbl, confdeltype::text AS del FROM pg_constraint
      WHERE contype = 'f' AND confrelid = 'entity'::regclass ORDER BY 1, 2`;
    const by = Object.fromEntries(rows.map((r) => [r.tbl, r.del]));
    expect(by).toMatchObject({
      field_claim: 'r', entity_keyword: 'r', news_entity_match: 'r',
      entity_contact: 'c', entity_rel: 'c',
    });
  });

  it('R7: a page whose results is not an array is an incident, not a drop', async () => {
    await inRollback(async (db) => {
      await seedCapture(db, ['{"results":{"id":"x"},"pagination":{"max_page":1}}']);
      const res = await runMap(db, { jurisdiction: 'MA', log: quiet });
      expect(res.status).toBe('failed');
      expect(res.failure).toMatch(/results.*not an array/);
    });
  });
});
