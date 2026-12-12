// storeRaw against the real database, as warmind_app, inside a rolled-back
// transaction. Pins the bug the first live run found: a body bound straight to
// `::jsonb` is stored as a jsonb STRING, so `body->'results'` reads NULL.
// Needs db-up and warmind-migrate.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import '../src/env.js';
import { requireEnv } from '../src/env.js';
import { storeRaw } from '../src/ingest.js';

const ROLLBACK = new Error('rollback');
let app: postgres.Sql;

beforeAll(() => {
  app = postgres(requireEnv('DATABASE_URL'), { max: 1, onnotice: () => {} });
});
afterAll(async () => {
  await app?.end({ timeout: 5 });
});

async function inRollback(fn: (tx: postgres.TransactionSql) => Promise<void>) {
  try {
    await app.begin(async (tx) => {
      await fn(tx);
      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
}

describe('storeRaw', () => {
  it('a JSON body is stored as a jsonb OBJECT, whole', async () => {
    await inRollback(async (tx) => {
      const [run] = await tx<{ id: string }[]>`INSERT INTO ingest_run (connector, stage) VALUES ('test', 'fetch') RETURNING id`;
      await storeRaw(tx as unknown as postgres.Sql, run!.id, {
        endpoint: 'people',
        sourceUrl: 'https://x/people?page=1',
        httpStatus: 200,
        bodyText: '{"results":[{"id":"a"},{"id":"b"}],"pagination":{"max_page":5},"extra":{"k k":""}}',
      });
      const [row] = await tx<{ t: string; n: number; extra: unknown }[]>`
        SELECT jsonb_typeof(body) AS t, jsonb_array_length(body->'results') AS n, body->'extra' AS extra
        FROM raw_fetch WHERE run_id = ${run!.id}`;
      expect(row).toEqual({ t: 'object', n: 2, extra: { 'k k': '' } });
    });
  });

  it('a non-JSON body is still stored whole, as a jsonb string', async () => {
    await inRollback(async (tx) => {
      const [run] = await tx<{ id: string }[]>`INSERT INTO ingest_run (connector, stage) VALUES ('test', 'fetch') RETURNING id`;
      await storeRaw(tx as unknown as postgres.Sql, run!.id, {
        endpoint: 'people',
        sourceUrl: 'https://x',
        httpStatus: 502,
        bodyText: '<html>bad gateway</html>',
      });
      const [row] = await tx<{ t: string; s: string }[]>`
        SELECT jsonb_typeof(body) AS t, body #>> '{}' AS s FROM raw_fetch WHERE run_id = ${run!.id}`;
      expect(row).toEqual({ t: 'string', s: '<html>bad gateway</html>' });
    });
  });
});
