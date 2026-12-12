// Subscriptions — §03 ( demo-architecture.html ), TASK-5288, plan 191 step 6.a.
//
//   GET    /api/subscriptions        the signed-in user's live subscriptions
//   POST   /api/subscriptions        claim one: { jurisdiction, endpoint, connector? }
//   DELETE /api/subscriptions/:id    cancel one — frees the slot, keeps the row
//
// All three sit behind the default-deny gate ( ../auth/gate.ts ) because
// nothing here is named in PUBLIC_ROUTES — there is no auth code in this file
// and there must not be. req.user is the row the gate just let in.
//
// v0.6 ( connectors.md §1.4, 08 Dec ): a subscription is an INTEREST. It drives
// what a user sees and never what is fetched, so it spends no API key.
//
// THE CAP IS THE INDEX. subscription_slot_idx is a partial unique index on
// ( user_id, slot ) WHERE cancelled_at IS NULL, and CHECK ( slot IN (1,2) )
// bounds the slots. There is no COUNT(*) here. POST asks for the lowest slot
// that LOOKS free and inserts; if a concurrent claim took it first, the index
// refuses ours with a unique violation, and we look again. When no slot looks
// free the cap has spoken and the answer is a clean 409 naming it. The retry
// only ever FINDS a slot — whether a claim lands is decided by the index alone.
//
// subscription_once_idx refuses claiming the same thing twice ( a wasted slot ).
//
// A subscription to a configured-but-DISABLED state is allowed on purpose: the
// row is held, the scope join excludes it, and `source_enabled: false` is how
// the UI says so. Refusing it would throw away the signal that somebody wants
// that state. An UNconfigured state is refused by the FK — nobody can want a
// state we have no OCD id for.
//
// PROVENANCE. The envelope demands source, time and run on every record. A
// subscription is user-authored, not fetched, so it cites ITSELF, the same
// convention runs.ts uses for a run with no capture: `warmind:subscription/<id>`,
// fetched_at = when it was claimed, ingest_run = 'none' ( no run produced it ).

import type { FastifyInstance } from 'fastify';
import type { Db } from '../db.js';
import { envelope, respond, type Sourced } from '../envelope.js';
import { CONNECTOR, JURISDICTION } from './legislators.js';

export const SLOT_CAP = 2;
export const ENDPOINTS = ['people', 'bills'] as const;
export type SubscriptionEndpoint = (typeof ENDPOINTS)[number];
const CONNECTOR_NAME = /^[a-z][a-z0-9_.]{0,39}$/;
const SUBSCRIPTION_ID = /^[1-9]\d{0,17}$/;

/** Attempts at finding a free slot. One per slot, plus the one that finds none. */
const MAX_ATTEMPTS = SLOT_CAP + 1;

export interface Subscription {
  id: string;
  slot: number;
  connector: string;
  jurisdiction: string;
  endpoint: SubscriptionEndpoint;
  created_at: string;
  cancelled_at: string | null;
  /** False when the state is configured but switched off: held, not fetched for. */
  source_enabled: boolean;
}

interface SubscriptionRow {
  id: string;
  slot: number;
  connector: string;
  jurisdiction: string;
  endpoint: SubscriptionEndpoint;
  created_at: Date;
  cancelled_at: Date | null;
  source_enabled: boolean | null;
}

function present(r: SubscriptionRow): Sourced<Subscription> {
  const id = String(r.id);
  return {
    id,
    slot: Number(r.slot),
    connector: r.connector,
    jurisdiction: r.jurisdiction,
    endpoint: r.endpoint,
    created_at: r.created_at.toISOString(),
    cancelled_at: r.cancelled_at ? r.cancelled_at.toISOString() : null,
    source_enabled: r.source_enabled === true,
    provenance: {
      source_url: `warmind:subscription/${id}`,
      fetched_at: r.created_at.toISOString(),
      ingest_run: 'none',
    },
  };
}

/** A Postgres error, as postgres.js surfaces it. */
interface PgError {
  code?: string;
  constraint_name?: string;
}
const pg = (e: unknown): PgError => (e && typeof e === 'object' ? (e as PgError) : {});

export const CAP_REFUSAL = {
  error: 'no_free_slots',
  cap: SLOT_CAP,
  message: `Both subscription slots are in use — the cap is ${SLOT_CAP}. Cancel one to free a slot.`,
} as const;

export function subscriptionRoutes(db: Db) {
  return async (api: FastifyInstance) => {
    api.get('/subscriptions', async (req) => {
      const uid = req.user!.id;
      const rows = await db.read<SubscriptionRow[]>`
        SELECT s.id, s.slot, s.connector, s.jurisdiction, s.endpoint, s.created_at, s.cancelled_at,
               c.enabled AS source_enabled
        FROM subscription s
        LEFT JOIN source_config c ON c.connector = s.connector AND c.jurisdiction = s.jurisdiction
        WHERE s.user_id = ${uid} AND s.cancelled_at IS NULL
        ORDER BY s.slot`;
      return respond<Subscription>(rows.map(present), () => 'no_subscriptions');
    });

    api.post<{ Body: { connector?: unknown; jurisdiction?: unknown; endpoint?: unknown } | null }>(
      '/subscriptions',
      async (req, reply) => {
        const body = req.body ?? {};
        const connector = body.connector === undefined ? CONNECTOR : body.connector;
        const { jurisdiction, endpoint } = body;
        if (typeof connector !== 'string' || !CONNECTOR_NAME.test(connector)) {
          return reply.code(400).send({ error: 'connector is not a connector name' });
        }
        if (typeof jurisdiction !== 'string' || !JURISDICTION.test(jurisdiction)) {
          return reply.code(400).send({ error: 'jurisdiction must be a two-letter postal code' });
        }
        if (typeof endpoint !== 'string' || !(ENDPOINTS as readonly string[]).includes(endpoint)) {
          return reply.code(400).send({ error: `endpoint must be one of ${ENDPOINTS.join(', ')}` });
        }
        const j = jurisdiction.toUpperCase();
        const uid = req.user!.id;

        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
          let rows: SubscriptionRow[];
          try {
            // The lowest slot that looks free, in one statement. Looking is not
            // deciding: a concurrent claim can take the same slot, and then the
            // index refuses this INSERT and the loop looks again.
            rows = await db.write<SubscriptionRow[]>`
              INSERT INTO subscription (user_id, slot, connector, jurisdiction, endpoint)
              SELECT ${uid}, v.slot, ${connector}, ${j}, ${endpoint}
              FROM generate_series(1, ${SLOT_CAP}::int) AS v(slot)
              WHERE NOT EXISTS (
                SELECT 1 FROM subscription s
                WHERE s.user_id = ${uid} AND s.slot = v.slot AND s.cancelled_at IS NULL
              )
              ORDER BY v.slot
              LIMIT 1
              RETURNING id, slot, connector, jurisdiction, endpoint, created_at, cancelled_at`;
          } catch (e) {
            const { code, constraint_name } = pg(e);
            if (code === '23505' && constraint_name === 'subscription_slot_idx') continue; // lost a race; look again
            if (code === '23505' && constraint_name === 'subscription_once_idx') {
              return reply.code(409).send({
                error: 'already_subscribed',
                message: `You already hold a live subscription to ${connector} ${j} ${endpoint}.`,
              });
            }
            if (code === '23503' && constraint_name === 'subscription_source_fk') {
              return reply.code(404).send({
                error: 'not_configured',
                message: `${connector} ${j} is not a configured source.`,
              });
            }
            throw e;
          }

          // No slot looked free: the cap.
          if (rows.length === 0) return reply.code(409).send(CAP_REFUSAL);

          const [cfg] = await db.read<{ enabled: boolean }[]>`
            SELECT enabled FROM source_config WHERE connector = ${connector} AND jurisdiction = ${j}`;
          const row = { ...rows[0]!, source_enabled: cfg?.enabled ?? false };
          return reply.code(201).send(envelope<Subscription>([present(row)], 'no_data'));
        }
        // Every attempt lost a race on a slot, so every slot was being taken.
        return reply.code(409).send(CAP_REFUSAL);
      },
    );

    api.delete<{ Params: { id: string } }>('/subscriptions/:id', async (req, reply) => {
      const { id } = req.params;
      if (!SUBSCRIPTION_ID.test(id)) {
        return reply.code(400).send({ error: 'id must be a numeric subscription id' });
      }
      const uid = req.user!.id;
      // Cancelling is an UPDATE: the slot frees ( the partial index ignores the
      // row from now on ) and the history of what somebody cared about stays.
      // Someone else's id, or one already cancelled, is simply not found.
      const rows = await db.write<SubscriptionRow[]>`
        UPDATE subscription SET cancelled_at = now()
        WHERE id = ${id} AND user_id = ${uid} AND cancelled_at IS NULL
        RETURNING id, slot, connector, jurisdiction, endpoint, created_at, cancelled_at`;
      if (rows.length === 0) return reply.code(404).send({ error: `no live subscription with id ${id}` });
      const r = rows[0]!;
      const [cfg] = await db.read<{ enabled: boolean }[]>`
        SELECT enabled FROM source_config WHERE connector = ${r.connector} AND jurisdiction = ${r.jurisdiction}`;
      return envelope<Subscription>([present({ ...r, source_enabled: cfg?.enabled ?? false })], 'no_data');
    });
  };
}
