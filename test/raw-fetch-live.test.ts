// TASK-5280's live proof, read off the database AFTER `warmind-ingest MA`.
// Needs db-up, warmind-migrate, and at least one ok ingest run. Reads as
// warmind_debug ( SELECT-only ) and reads the key from env, so the key is
// never typed into a command line or printed — on failure only counts appear.
//
// With no ok run present this FAILS rather than passing vacuously — which is why it is a
// `*-live` file, excluded from `npm run test` and run by `npm run test:live` alone.
//
// Nothing here pins MA's roster size. The expected counts are read off the first page's own
// pagination envelope ( `total_items`, `max_page` ), so a change in who sits in the
// legislature does not turn this red.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import '../src/env.js';
import { requireEnv } from '../src/env.js';

let debug: postgres.Sql;
let runId: string;
let totalItems: number;
let maxPage: number;

beforeAll(async () => {
  debug = postgres(requireEnv('DATABASE_URL_DEBUG'), { max: 1, onnotice: () => {} });
  const [run] = await debug<{ id: string }[]>`
    SELECT id FROM ingest_run
    WHERE connector = 'openstates' AND scope_state = 'MA' AND stage = 'fetch' AND status = 'ok'
    ORDER BY id DESC LIMIT 1`;
  if (!run) throw new Error('no ok openstates · MA fetch run — run `warmind-ingest MA` first');
  runId = run.id;

  const [first] = await debug<{ total_items: number | null; max_page: number | null }[]>`
    SELECT (body->'pagination'->>'total_items')::int AS total_items,
           (body->'pagination'->>'max_page')::int AS max_page
    FROM raw_fetch
    WHERE run_id = ${runId} AND endpoint = 'people' AND (body->'pagination'->>'page')::int = 1`;
  if (!first || first.total_items == null || first.max_page == null) {
    throw new Error(`run ${runId} has no people page 1 with a pagination envelope`);
  }
  totalItems = first.total_items;
  maxPage = first.max_page;
});

afterAll(async () => {
  await debug?.end({ timeout: 5 });
});

describe('latest openstates · MA fetch run', () => {
  it('has one people row per page ( max_page ), every one HTTP 200, whose results sum to total_items', async () => {
    const [r] = await debug<{ rows: number; ok: number; records: number }[]>`
      SELECT count(*)::int AS rows,
             count(*) FILTER (WHERE http_status = 200)::int AS ok,
             coalesce(sum(jsonb_array_length(body->'results')), 0)::int AS records
      FROM raw_fetch WHERE run_id = ${runId} AND endpoint = 'people'`;
    expect(maxPage).toBeGreaterThan(0);
    expect(r).toEqual({ rows: maxPage, ok: maxPage, records: totalItems });
  });

  it('stored the WHOLE body — the pagination envelope is still in it', async () => {
    const pages = await debug<{ page: number; max_page: number }[]>`
      SELECT (body->'pagination'->>'page')::int AS page, (body->'pagination'->>'max_page')::int AS max_page
      FROM raw_fetch WHERE run_id = ${runId} AND endpoint = 'people' ORDER BY 1`;
    const expected = Array.from({ length: maxPage }, (_, i) => ({ page: i + 1, max_page: maxPage }));
    expect(pages).toEqual(expected);
  });

  it('the run was closed, with a row count', async () => {
    const [r] = await debug<{ finished: boolean; row_count: number }[]>`
      SELECT finished_at IS NOT NULL AS finished, row_count::int FROM ingest_run WHERE id = ${runId}`;
    expect(r).toEqual({ finished: true, row_count: totalItems });
  });

  it('the bills stub issued nothing: no bills rows for this run', async () => {
    const [r] = await debug<{ n: number }[]>`
      SELECT count(*)::int AS n FROM raw_fetch WHERE run_id = ${runId} AND endpoint = 'bills'`;
    expect(r!.n).toBe(0);
  });
});

describe('the API key is stored nowhere', () => {
  it('no raw_fetch.source_url and no ingest_run text column contains OPENSTATES_API_KEY', async () => {
    const key = requireEnv('OPENSTATES_API_KEY');
    const [r] = await debug<{ raw: number; enc: number; runs: number }[]>`
      SELECT
        (SELECT count(*)::int FROM raw_fetch WHERE strpos(source_url, ${key}) > 0) AS raw,
        (SELECT count(*)::int FROM raw_fetch WHERE strpos(source_url, ${encodeURIComponent(key)}) > 0) AS enc,
        (SELECT count(*)::int FROM ingest_run
          WHERE strpos(coalesce(source_url, ''), ${key}) > 0
             OR strpos(coalesce(failure_reason, ''), ${key}) > 0) AS runs`;
    expect(r).toEqual({ raw: 0, enc: 0, runs: 0 });
  });
});
