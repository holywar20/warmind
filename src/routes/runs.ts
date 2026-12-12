// The ingest run history ( TASK-5283, plan 191 step 4.b ).
//
//   GET /api/ingest-runs?connector=openstates&jurisdiction=MA&limit=100
//
// This is the page that makes the ingest inspectable: it is how anybody
// answers "where did this number come from". Every run is listed — failures
// included, because a history that shows only successes is indistinguishable
// from one that silently lost half its data ( R6 ).
//
// DROPS ARE REPORTED AS RECORDED. `drop_count` and `drops` are what the map
// verb wrote ( 003 ): the total, and per reason the count and a few examples,
// with the fields it NULLED kept apart from the records it DROPPED. A fetch
// run does not measure drops, so there both are null — "not measured", never
// a silent zero.
//
// PROVENANCE OF A RUN RECORD. The envelope demands source, time and run on
// every record. For a run those are the CAPTURE it rests on: a fetch run is
// its own capture; a map run's is the fetch it read ( input_run_id ). So
// provenance.ingest_run is the capture's id, source_url the URL that capture
// was fetched from, fetched_at its first stored page ( falling back to when
// the run started, for a capture that stored nothing ). A map run that found
// no capture at all has no source URL anywhere; it is cited as
// `warmind:ingest_run/<id>` — the run row itself is the only evidence there is.

import type { FastifyInstance } from 'fastify';
import type { Db } from '../db.js';
import { respond, type Sourced } from '../envelope.js';
import { JURISDICTION, whyEmptyForJurisdiction } from './legislators.js';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const CONNECTOR_NAME = /^[a-z][a-z0-9_.]{0,39}$/;

interface DropRow {
  reason: string;
  count: number;
  examples: string[];
}

export interface IngestRun {
  id: string;
  connector: string;
  stage: string;
  scope: { state: string | null; vintage: number | null; level: string | null };
  status: string;
  /** Rows written ( fetch: records captured; map: rows presented ). */
  row_count: number | null;
  /** map only: records it looked at. */
  records_read: number | null;
  /** map only: the total dropped. Null on a stage that does not measure drops. */
  drop_count: number | null;
  /** map only: why — records dropped, and fields nulled, each with count and examples. */
  drops: { dropped: DropRow[]; nulled: DropRow[] } | null;
  failure_reason: string | null;
  /** map only: the fetch run it read. */
  input_run: string | null;
  /** How many raw_fetch pages the capture behind this run holds. */
  capture_pages: number;
  started_at: string;
  finished_at: string | null;
}

interface RunRow {
  id: string;
  connector: string;
  stage: string;
  scope_state: string | null;
  scope_vintage: number | null;
  scope_level: string | null;
  status: string;
  row_count: string | null;
  records_read: string | null;
  drop_count: string | null;
  drops: { dropped?: DropRow[]; nulled?: DropRow[] } | null;
  failure_reason: string | null;
  input_run_id: string | null;
  started_at: Date;
  finished_at: Date | null;
  capture_run: string | null;
  capture_url: string | null;
  capture_first_fetched_at: Date | null;
  capture_pages: string;
}

const num = (v: string | null) => (v === null ? null : Number(v));

export function runRoutes(db: Db) {
  return async (api: FastifyInstance) => {
    api.get<{ Querystring: { connector?: string; jurisdiction?: string; limit?: string } }>(
      '/ingest-runs',
      async (req, reply) => {
        const { connector, jurisdiction, limit } = req.query;
        if (connector !== undefined && !CONNECTOR_NAME.test(connector)) {
          return reply.code(400).send({ error: 'connector is not a connector name' });
        }
        if (jurisdiction !== undefined && !JURISDICTION.test(jurisdiction)) {
          return reply.code(400).send({ error: 'jurisdiction must be a two-letter postal code' });
        }
        const n = limit === undefined ? DEFAULT_LIMIT : Number(limit);
        if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
          return reply.code(400).send({ error: `limit must be a whole number from 1 to ${MAX_LIMIT}` });
        }
        const j = jurisdiction?.toUpperCase();
        const sql = db.read;

        const rows = await sql<RunRow[]>`
          SELECT r.id, r.connector, r.stage, r.scope_state, r.scope_vintage, r.scope_level, r.status,
                 r.row_count, r.records_read, r.drop_count, r.drops, r.failure_reason, r.input_run_id,
                 r.started_at, r.finished_at,
                 cap.id         AS capture_run,
                 cap.source_url AS capture_url,
                 (SELECT min(f.fetched_at) FROM raw_fetch f WHERE f.run_id = cap.id) AS capture_first_fetched_at,
                 (SELECT count(*)          FROM raw_fetch f WHERE f.run_id = cap.id) AS capture_pages
          FROM ingest_run r
          -- The capture a run rests on: itself for a fetch, its input for a map.
          LEFT JOIN ingest_run cap
                 ON cap.id = CASE WHEN r.stage = 'map' THEN r.input_run_id ELSE r.id END
          WHERE true
            ${connector ? sql`AND r.connector = ${connector}` : sql``}
            ${j ? sql`AND r.scope_state = ${j}` : sql``}
          ORDER BY r.started_at DESC, r.id DESC
          LIMIT ${n}`;

        const data: Sourced<IngestRun>[] = rows.map((r) => ({
          id: String(r.id),
          connector: r.connector,
          stage: r.stage,
          scope: { state: r.scope_state, vintage: r.scope_vintage, level: r.scope_level },
          status: r.status,
          row_count: num(r.row_count),
          records_read: num(r.records_read),
          drop_count: num(r.drop_count),
          drops: r.drops ? { dropped: r.drops.dropped ?? [], nulled: r.drops.nulled ?? [] } : null,
          failure_reason: r.failure_reason,
          input_run: r.input_run_id === null ? null : String(r.input_run_id),
          capture_pages: Number(r.capture_pages),
          started_at: r.started_at.toISOString(),
          finished_at: r.finished_at ? r.finished_at.toISOString() : null,
          provenance: {
            source_url: r.capture_url ?? `warmind:ingest_run/${r.id}`,
            fetched_at: (r.capture_first_fetched_at ?? r.started_at).toISOString(),
            ingest_run: String(r.capture_run ?? r.id),
          },
        }));

        return respond<IngestRun>(data, async () =>
          j ? whyEmptyForJurisdiction(sql, j) : 'never_ingested',
        );
      },
    );
  };
}
