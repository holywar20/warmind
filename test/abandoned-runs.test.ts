// Abandoned run rows ( TASK-5396, 08 Dec code review finding #4 ).
//
// A killed ingest leaves its ingest_run row 'running' forever. The CLI now
// calls closeAbandonedRuns before any scope runs; this pins the sweep itself,
// inside a rollback: a 'running' row older than an hour is closed 'failed'
// with the abandoned reason, a younger one is untouched, and so are a finished
// row and another connector's row of the same age.
//
// Needs db-up, warmind-migrate and DATABASE_URL_ADMIN. Uses its own connector
// name so no other file's rows are swept.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import '../src/env.js';
import { requireEnv } from '../src/env.js';
import { ABANDONED_REASON, closeAbandonedRuns } from '../src/ingest.js';

const CONNECTOR = 'test.abandoned-sweep';
const OTHER = 'test.abandoned-other';

let admin: postgres.Sql;
beforeAll(() => {
  admin = postgres(requireEnv('DATABASE_URL_ADMIN'), { max: 2, onnotice: () => {} });
});
afterAll(async () => {
  await admin?.end({ timeout: 5 });
});

const ROLLBACK = new Error('rollback');
async function inRollback(fn: (tx: postgres.Sql) => Promise<void>) {
  try {
    await admin.begin(async (tx) => {
      await fn(tx as unknown as postgres.Sql);
      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
}

describe('closeAbandonedRuns', () => {
  it("fails a 'running' row older than an hour and leaves a younger one running", async () => {
    await inRollback(async (tx) => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      const ago = (ms: number) => new Date(now.getTime() - ms);
      const seed = async (connector: string, status: string, started: Date) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO ingest_run (connector, stage, status, started_at)
          VALUES (${connector}, 'fetch', ${status}, ${started}) RETURNING id`;
        return r!.id;
      };
      const stale = await seed(CONNECTOR, 'running', ago(2 * 60 * 60 * 1000));
      const fresh = await seed(CONNECTOR, 'running', ago(5 * 60 * 1000));
      const finished = await seed(CONNECTOR, 'ok', ago(2 * 60 * 60 * 1000));
      const other = await seed(OTHER, 'running', ago(2 * 60 * 60 * 1000));

      const closed = await closeAbandonedRuns(tx, now, CONNECTOR);
      expect(closed).toBe(1);

      const rows = await tx<{ id: string; status: string; failure_reason: string | null; finished_at: Date | null }[]>`
        SELECT id, status, failure_reason, finished_at FROM ingest_run
         WHERE id IN ${tx([stale, fresh, finished, other])}`;
      const byId = new Map(rows.map((r) => [r.id, r]));

      expect(byId.get(stale)).toMatchObject({ status: 'failed', failure_reason: ABANDONED_REASON });
      expect(byId.get(stale)!.finished_at?.toISOString()).toBe(now.toISOString());
      expect(byId.get(fresh)).toMatchObject({ status: 'running', failure_reason: null, finished_at: null });
      expect(byId.get(finished)).toMatchObject({ status: 'ok', failure_reason: null });
      expect(byId.get(other)).toMatchObject({ status: 'running', failure_reason: null });
    });
  });

  it('the reason is the one the card names', () => {
    expect(ABANDONED_REASON).toBe('abandoned — the process ended before closing this run');
  });
});
