// The runner behind `npm run ingest [-- --state MA]` — connectors.md §2.
//
// SCOPE IS CONFIGURATION ( §1.4, 08 Dec ): ./scope.ts reads source_config
// WHERE enabled, and the CLI calls runIngest once per row. This file never
// decides WHAT to fetch — it is handed a resolved, enabled scope.
//
// Per scope: opens EXACTLY ONE ingest_run ( stage 'fetch' ), runs `fetch` for every
// endpoint of the connector, and closes the run with a status. `map` is its own
// verb with its own run row — see ./connectors/openstates/map.ts.
//
// Connects as DATABASE_URL ( warmind_app ), never the superuser: ingest is a
// runtime writer like any other.

import postgres from 'postgres';
import { Secrets } from './secrets.js';
import type { HttpDeps, RetryPolicy } from './connectors/http.js';
import { CONNECTOR, BASE_URL, REQUIRES, fetchPeople, type RawCapture, type Scope } from './connectors/openstates/fetch.js';
import { fetchBillsBulk } from './connectors/openstates/bulk.js';
import type { ScopeRow } from './scope.js';

export interface IngestOptions {
  sql: postgres.Sql;
  /** One enabled source_config row, as ./scope.ts readScopes returned it. */
  scope: ScopeRow;
  secrets: Secrets;
  http?: HttpDeps;
  policy?: RetryPolicy;
  log?: (line: string) => void;
}

export interface IngestResult {
  runId: string;
  status: 'ok' | 'failed';
  summary: string[];
  failure?: string;
}

/**
 * Write one raw_fetch row. The body goes over the wire as TEXT and Postgres
 * casts it — so the application never parses it to store it.
 *
 * THE `::text` IS LOAD-BEARING. A bare `${body}::jsonb` makes postgres.js type
 * the parameter as jsonb and JSON.stringify the string, so every body lands as
 * one jsonb STRING scalar and `body->'results'` is NULL. Found by the live test
 * on the first real run ( TASK-5280 ); test/store-raw.test.ts pins it.
 *
 * A body that is not valid JSON ( an HTML error page ) is still stored WHOLE,
 * as a JSON string, rather than dropped: R2 does not have exceptions. Decided
 * by pg_input_is_valid ( PG16+ ) up front, not catch-and-retry — a failed
 * INSERT inside a caller's transaction would abort that transaction.
 * A raw NUL byte cannot travel as a text parameter at all, so it is escaped;
 * jsonb also refuses \u0000, so such a body takes the string branch.
 */
export async function storeRaw(sql: postgres.Sql, runId: string, c: RawCapture): Promise<void> {
  const text = c.bodyText.replaceAll('\u0000', '\\u0000');
  // Two statements, not a CASE: with bound parameters the planner constant-folds
  // BOTH branches, so the jsonb cast fires on an invalid body regardless.
  const [probe] = await sql<{ ok: boolean }[]>`SELECT pg_input_is_valid(${text}::text, 'jsonb') AS ok`;
  if (probe!.ok) {
    await sql`
      INSERT INTO raw_fetch (run_id, connector, endpoint, source_url, http_status, body)
      VALUES (${runId}, ${CONNECTOR}, ${c.endpoint}, ${c.sourceUrl}, ${c.httpStatus}, (${text}::text)::jsonb)`;
  } else {
    await sql`
      INSERT INTO raw_fetch (run_id, connector, endpoint, source_url, http_status, body)
      VALUES (${runId}, ${CONNECTOR}, ${c.endpoint}, ${c.sourceUrl}, ${c.httpStatus}, to_jsonb(${text}::text))`;
  }
}

export const ABANDONED_REASON = 'abandoned — the process ended before closing this run';
const ABANDONED_AFTER_MS = 60 * 60 * 1000;

/**
 * Close every run row of `connector` still marked 'running' and started more
 * than an hour before `now` — rows a killed process ( Ctrl-C, a command
 * timeout ) opened and never closed, which would otherwise read as live in the
 * run panel and /api/ingest-runs forever. Both stages ( fetch and map ) are
 * swept. Returns how many rows it closed.
 *
 * NO LOCKING: only one ingest runs at a time locally, so a 'running' row older
 * than an hour cannot belong to a live process. If that ever stops being true,
 * this needs an advisory lock or a heartbeat.
 *
 * `now` is a parameter, not now(), so the cutoff and finished_at share one
 * clock and a test can drive it.
 */
export async function closeAbandonedRuns(sql: postgres.Sql, now: Date = new Date(), connector: string = CONNECTOR): Promise<number> {
  const cutoff = new Date(now.getTime() - ABANDONED_AFTER_MS);
  const closed = await sql`
    UPDATE ingest_run
       SET status = 'failed', finished_at = ${now}, failure_reason = ${ABANDONED_REASON}
     WHERE connector = ${connector} AND status = 'running' AND started_at < ${cutoff}`;
  return closed.count;
}

export async function runIngest(opts: IngestOptions): Promise<IngestResult> {
  const { sql, secrets } = opts;
  const log = (line: string) => (opts.log ?? console.log)(secrets.redact(line));
  const jurisdiction = opts.scope.jurisdiction.toUpperCase();

  // ---- the scope was resolved from source_config WHERE enabled ( ./scope.ts ).
  // Only one connector is built; a row naming another is a configuration this
  // runner cannot serve, said loudly rather than skipped.
  if (opts.scope.connector !== CONNECTOR) {
    throw new Error(`${opts.scope.connector} · ${jurisdiction}: no connector named ${opts.scope.connector} is built`);
  }
  const scope: Scope = { jurisdiction, osJurisdiction: opts.scope.os_jurisdiction, session: opts.scope.session };

  // ---- preflight before the run row exists: a missing key is a named list, not a 401.
  const missing = secrets.preflight(REQUIRES);
  if (missing.length) throw new Error(`missing credential( s ): ${missing.join(', ')} — set them in warmind/app/.env`);

  // ---- the one run row.
  const [run] = await sql<{ id: string }[]>`
    INSERT INTO ingest_run (connector, stage, scope_state, source_url, status)
    VALUES (${CONNECTOR}, 'fetch', ${jurisdiction}, ${secrets.redact(BASE_URL)}, 'running')
    RETURNING id`;
  const runId = run!.id;
  log(`ingest: run ${runId} opened — ${CONNECTOR} · ${jurisdiction} · fetch`);

  const summary: string[] = [];
  let records = 0;
  try {
    const people = await fetchPeople(scope, {
      ...opts.http,
      ...(opts.policy ? { policy: opts.policy } : {}),
      log,
      redact: (t) => secrets.redact(t),
      bind: (s) => secrets.bind(s),
      store: (c) => storeRaw(sql, runId, c),
    });
    records += people.records;
    summary.push(
      `${CONNECTOR} · ${jurisdiction} · people · fetch ${people.pages} of ${people.maxPage} pages ok · ` +
        `${people.records} records ( envelope says ${people.totalItems ?? '?'} ) · ${people.requests} requests`,
    );
    if (people.totalItems !== null && people.totalItems !== people.records) {
      summary.push(`  · WARNING: fetched ${people.records} but the envelope reported total_items ${people.totalItems}`);
    }

    const bills = fetchBillsBulk(scope);
    summary.push(
      `${CONNECTOR} · ${jurisdiction} · bills · STUB — bulk transport not built, ${bills.requests} requests issued, nothing stored. Would fetch: ${bills.wouldFetch}`,
    );

    await sql`
      UPDATE ingest_run SET status = 'ok', finished_at = now(), row_count = ${records}
      WHERE id = ${runId}`;
    for (const line of summary) log(line);
    log(`ingest: run ${runId} closed — ok`);
    return { runId, status: 'ok', summary };
  } catch (err) {
    const reason = secrets.redact(err instanceof Error ? err.message : String(err));
    await sql`
      UPDATE ingest_run SET status = 'failed', finished_at = now(), row_count = ${records}, failure_reason = ${reason}
      WHERE id = ${runId}`;
    for (const line of summary) log(line);
    log(`ingest: run ${runId} closed — FAILED: ${reason}`);
    return { runId, status: 'failed', summary, failure: reason };
  }
}
