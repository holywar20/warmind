// Click-to-enable — connectors.md §1.3 / §1.4, TASK-5289, plan 191 step 6.b.
//
//   GET  /api/sources                            every configured source and its flag,
//                                                with its last map run and live interest
//   POST /api/sources/:connector/:jurisdiction   { enabled: boolean } — flip one row
//   POST /api/sources/:jurisdiction/enable       the card's spelling ( TASK-5290 ):
//   POST /api/sources/:jurisdiction/disable      the openstates row, no body
//
// DEVELOPER ONLY. Both sit behind the default-deny gate like everything else,
// and then each refuses a signed-in, let-in account that is not a
// developer with 403 — enabling a state changes what the system pulls.
//
// A TOGGLE IS NOT AN ADD. The UPDATE touches only a row that already exists;
// a state with no row answers 404. Adding a state needs its OCD id and stays
// a seeded INSERT ( warmind_api_write has no INSERT on source_config — 004 ).
//
// EVERY CLICK RECORDS WHO. enabled_by and enabled_at are written on both
// directions, so the row always says who last changed what the runner pulls.
//
// DISABLING HOLDS, IT DOES NOT CASCADE. Nothing here touches the interests
// users have claimed for the state: the runner stops fetching it, and the UI
// says "configured but not enabled".
//
// PROVENANCE. A config row is authored here, not fetched, so it cites itself —
// `warmind:source_config/<connector>/<jurisdiction>`, fetched_at = when it was
// last toggled ( or added ), ingest_run = 'none'. Same convention as runs.ts.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db.js';
import { envelope, respond, type Sourced } from '../envelope.js';
import { isDeveloper } from '../auth/gate.js';
import { CONNECTOR, JURISDICTION } from './legislators.js';

const CONNECTOR_NAME = /^[a-z][a-z0-9_.]{0,39}$/;

/** The latest MAP run for a source — the one that decides what is presented. */
export interface SourceLastRun {
  id: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  /** Rows presented. */
  row_count: number | null;
  /** Records dropped. Null when the run did not measure drops — never a silent zero. */
  drop_count: number | null;
}

export interface SourceConfig {
  connector: string;
  jurisdiction: string;
  os_jurisdiction: string;
  session: string | null;
  enabled: boolean;
  enabled_by: string | null;
  /** Who that id is, for a person reading the page. */
  enabled_by_email: string | null;
  enabled_at: string | null;
  added_at: string;
  /** Null when no map run has ever been recorded for this source. */
  last_run: SourceLastRun | null;
  /** Live ( uncancelled ) subscriptions to it — held, not cascaded, when it is disabled. */
  live_subscriptions: number;
}

interface SourceRow {
  connector: string;
  jurisdiction: string;
  os_jurisdiction: string;
  session: string | null;
  enabled: boolean;
  enabled_by: string | null;
  enabled_by_email: string | null;
  enabled_at: Date | null;
  added_at: Date;
  run_id: string | null;
  run_status: string | null;
  run_started_at: Date | null;
  run_finished_at: Date | null;
  run_rows: string | null;
  run_drops: string | null;
  live_subscriptions: string | number;
}

const num = (v: string | null) => (v === null ? null : Number(v));

function present(r: SourceRow): Sourced<SourceConfig> {
  const at = (r.enabled_at ?? r.added_at).toISOString();
  return {
    connector: r.connector,
    jurisdiction: r.jurisdiction,
    os_jurisdiction: r.os_jurisdiction,
    session: r.session,
    enabled: r.enabled,
    enabled_by: r.enabled_by === null ? null : String(r.enabled_by),
    enabled_by_email: r.enabled_by_email,
    enabled_at: r.enabled_at ? r.enabled_at.toISOString() : null,
    added_at: r.added_at.toISOString(),
    last_run:
      r.run_id === null
        ? null
        : {
            id: String(r.run_id),
            status: r.run_status ?? 'unknown',
            started_at: r.run_started_at!.toISOString(),
            finished_at: r.run_finished_at ? r.run_finished_at.toISOString() : null,
            row_count: num(r.run_rows),
            drop_count: num(r.run_drops),
          },
    live_subscriptions: Number(r.live_subscriptions),
    provenance: {
      source_url: `warmind:source_config/${r.connector}/${r.jurisdiction}`,
      fetched_at: at,
      ingest_run: 'none',
    },
  };
}

export const DEVELOPER_ONLY = { error: 'developer_only', message: 'Sources are a developer surface.' } as const;

/** The route's own check, after the gate: isDeveloper ( ../auth/gate.ts ) decides. */
function refuseNonDeveloper(req: FastifyRequest, reply: FastifyReply): boolean {
  if (req.user && isDeveloper(req.user)) return false;
  reply.code(403).header('cache-control', 'no-store').send(DEVELOPER_ONLY);
  return true;
}

/** Every source row with its last map run and live interest. Read role: the write role cannot see ingest_run. */
function readSources(db: Db, only?: { connector: string; jurisdiction: string }) {
  const sql = db.read;
  return sql<SourceRow[]>`
    SELECT c.connector, c.jurisdiction, c.os_jurisdiction, c.session, c.enabled,
           c.enabled_by::text AS enabled_by, u.email AS enabled_by_email, c.enabled_at, c.added_at,
           r.id::text AS run_id, r.status AS run_status, r.started_at AS run_started_at,
           r.finished_at AS run_finished_at, r.row_count::text AS run_rows, r.drop_count::text AS run_drops,
           (SELECT count(*) FROM subscription s
             WHERE s.connector = c.connector AND s.jurisdiction = c.jurisdiction
               AND s.cancelled_at IS NULL)::int AS live_subscriptions
    FROM source_config c
    LEFT JOIN app_user u ON u.id = c.enabled_by
    LEFT JOIN LATERAL (
      SELECT id, status, started_at, finished_at, row_count, drop_count
      FROM ingest_run
      WHERE connector = c.connector AND scope_state = c.jurisdiction AND stage = 'map'
      ORDER BY started_at DESC, id DESC
      LIMIT 1
    ) r ON true
    WHERE true
      ${only ? sql`AND c.connector = ${only.connector} AND c.jurisdiction = ${only.jurisdiction}` : sql``}
    ORDER BY c.connector, c.jurisdiction`;
}

export function sourceRoutes(db: Db) {
  /** Flip one configured row. Both spellings of the endpoint land here. */
  async function toggle(req: FastifyRequest, reply: FastifyReply, connector: string, jurisdiction: string, raw: unknown) {
    if (refuseNonDeveloper(req, reply)) return reply;
    if (!CONNECTOR_NAME.test(connector)) return reply.code(400).send({ error: 'connector is not a connector name' });
    if (!JURISDICTION.test(jurisdiction)) {
      return reply.code(400).send({ error: 'jurisdiction must be a two-letter postal code' });
    }
    const enabled = raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null;
    if (enabled === null) return reply.code(400).send({ error: 'enabled must be true or false' });
    const j = jurisdiction.toUpperCase();

    // Only enabled / enabled_by / enabled_at — nothing touches subscription, so
    // disabling HOLDS every interest in the state rather than cascading.
    const updated = await db.write<{ jurisdiction: string }[]>`
      UPDATE source_config
      SET enabled = ${enabled}, enabled_by = ${req.user!.id}, enabled_at = now()
      WHERE connector = ${connector} AND jurisdiction = ${j}
      RETURNING jurisdiction`;
    if (updated.length === 0) {
      return reply.code(404).send({
        error: 'not_configured',
        message: `${connector} ${j} is not configured — adding a state is a seeded INSERT, not a click.`,
      });
    }
    const rows = await readSources(db, { connector, jurisdiction: j });
    return envelope<SourceConfig>(rows.map(present), 'not_configured');
  }

  return async (api: FastifyInstance) => {
    api.get('/sources', async (req, reply) => {
      if (refuseNonDeveloper(req, reply)) return reply;
      const rows = await readSources(db);
      return respond<SourceConfig>(rows.map(present), () => 'not_configured');
    });

    api.post<{ Params: { connector: string; jurisdiction: string }; Body: { enabled?: unknown } | null }>(
      '/sources/:connector/:jurisdiction',
      async (req, reply) => toggle(req, reply, req.params.connector, req.params.jurisdiction, req.body?.enabled),
    );

    // The spelling the card and demo-architecture use: POST /api/sources/ma/enable.
    // The static last segment outranks the parametric route above in the router.
    for (const verb of ['enable', 'disable'] as const) {
      api.post<{ Params: { jurisdiction: string } }>(`/sources/:jurisdiction/${verb}`, async (req, reply) =>
        toggle(req, reply, CONNECTOR, req.params.jurisdiction, verb === 'enable'),
      );
    }
  };
}
