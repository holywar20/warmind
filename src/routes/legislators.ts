// The legislator read endpoints ( TASK-5283, plan 191 step 4.b ).
//
//   GET /api/legislators?jurisdiction=MA&chamber=upper   the roster
//   GET /api/legislators/:id                              one person + sponsorship edges
//
// Both return the shared Envelope ( ../envelope.ts ). Raw SQL through the
// read-only pool; no ORM.
//
// GEOGRAPHY: home_geoid is NULL by design ( blocker B2 — no district crosswalk
// yet ), so it is never selected here. What a record carries instead is the
// RAW DISTRICT STRING exactly as OpenStates printed it ( "3rd Suffolk" ). It is
// a label, not a geography: nothing may join on it or draw it on a map.
//
// That string is read from the raw capture itself — the same raw_fetch row
// the record's provenance points at — rather than from a presented column,
// because map ( connectors/openstates/map.ts ) does not store it. Reading it
// from the capture means it can never disagree with the cited source.

import type { FastifyInstance } from 'fastify';
import type { Db } from '../db.js';
import { provenanceOf, respond, type EmptyReason, type Sourced } from '../envelope.js';

export const CONNECTOR = 'openstates';
export const JURISDICTION = /^[A-Za-z]{2}$/;
const ENTITY_ID = /^\d{1,18}$/;

/** The words a person uses, and the level map.ts stores in entity.home_level. */
const LEVEL_OF = { upper: 'sldu', lower: 'sldl' } as const;
export type Chamber = keyof typeof LEVEL_OF;
const CHAMBER_OF: Record<string, Chamber> = { sldu: 'upper', sldl: 'lower' };

/** PUBLIC OFFICE CONTACT ONLY — the schema refuses anything else ( 001, entity_contact ). */
export interface Contact {
  kind: string;
  value: string;
  is_primary: boolean;
}

export interface Legislator {
  id: string;
  name: string;
  /** The durable identity ( ocd-person/... ). `id` is re-minted on every refill. */
  source_id: string | null;
  jurisdiction: string | null;
  /** upper | lower; null for a person with no chamber ( e.g. the executive ). */
  chamber: Chamber | null;
  /** The raw district label from the source. NOT a geography — see the header. */
  district: string | null;
  contacts: Contact[];
}

export interface Sponsorship {
  rel: string;
  /** `outgoing`: this person → the other entity. `incoming`: the reverse. */
  direction: 'outgoing' | 'incoming';
  entity_id: string;
  entity_name: string;
  entity_kind: string;
  observed_from: string | null;
  observed_to: string | null;
}

export interface LegislatorDetail extends Legislator {
  sponsorships: Sponsorship[];
}

/**
 * Why a jurisdiction's presented layer is empty, from configuration down:
 * not configured → not enabled → never mapped → genuinely nothing.
 */
export async function whyEmptyForJurisdiction(sql: Db['read'], jurisdiction: string): Promise<EmptyReason> {
  const [cfg] = await sql<{ enabled: boolean }[]>`
    SELECT enabled FROM source_config WHERE connector = ${CONNECTOR} AND jurisdiction = ${jurisdiction}`;
  if (!cfg) return 'not_configured';
  if (!cfg.enabled) return 'not_enabled';
  const [mapped] = await sql`
    SELECT 1 FROM ingest_run
    WHERE connector = ${CONNECTOR} AND scope_state = ${jurisdiction} AND stage = 'map' AND status = 'ok'
    LIMIT 1`;
  return mapped ? 'no_data' : 'never_ingested';
}

/** The same question with no jurisdiction named: has anything ever been mapped at all? */
async function whyEmptyAnywhere(sql: Db['read']): Promise<EmptyReason> {
  const [mapped] = await sql`
    SELECT 1 FROM ingest_run WHERE connector = ${CONNECTOR} AND stage = 'map' AND status = 'ok' LIMIT 1`;
  return mapped ? 'no_data' : 'never_ingested';
}

interface LegislatorRow {
  id: string;
  name: string;
  source_id: string | null;
  source_jurisdiction: string | null;
  home_level: string | null;
  district: string | null;
  contacts: Contact[];
  source_url: string | null;
  fetched_at: Date | null;
  ingest_run: string | null;
}

/**
 * One query for the roster and for a single person. Filters are optional
 * fragments; an absent filter contributes nothing.
 *
 * LEFT JOIN raw_fetch on purpose: a person with no capture behind it is not
 * dropped here, it reaches the envelope and fails it loudly.
 */
async function selectLegislators(
  sql: Db['read'],
  f: { jurisdiction?: string; level?: string; id?: string },
): Promise<Sourced<Legislator>[]> {
  const rows = await sql<LegislatorRow[]>`
    WITH people AS (
      SELECT e.id, e.name, e.source_id, e.source_jurisdiction, e.home_level, e.raw_fetch_id,
             f.source_url, f.fetched_at, f.run_id AS ingest_run
      FROM entity e
      LEFT JOIN raw_fetch f ON f.id = e.raw_fetch_id
      WHERE e.source = ${CONNECTOR} AND e.kind = 'person'
        ${f.jurisdiction ? sql`AND e.source_jurisdiction = ${f.jurisdiction}` : sql``}
        ${f.level ? sql`AND e.home_level = ${f.level}` : sql``}
        ${f.id ? sql`AND e.id = ${f.id}` : sql``}
    ),
    -- The raw district label, read from the very capture each person cites.
    districts AS (
      SELECT f.id AS raw_fetch_id, p->>'id' AS source_id, p->'current_role'->>'district' AS district
      FROM raw_fetch f
      CROSS JOIN LATERAL jsonb_array_elements(f.body->'results') AS p
      WHERE f.id IN (SELECT raw_fetch_id FROM people)
    )
    SELECT p.id, p.name, p.source_id, p.source_jurisdiction, p.home_level, d.district,
           COALESCE((
             SELECT json_agg(json_build_object('kind', c.kind, 'value', c.value, 'is_primary', c.is_primary)
                             ORDER BY c.is_primary DESC, c.kind, c.value)
             FROM entity_contact c WHERE c.entity_id = p.id
           ), '[]'::json) AS contacts,
           p.source_url, p.fetched_at, p.ingest_run
    FROM people p
    LEFT JOIN districts d ON d.raw_fetch_id = p.raw_fetch_id AND d.source_id = p.source_id
    ORDER BY p.name, p.id`;

  return rows.map((r) => ({
    id: String(r.id),
    name: r.name,
    source_id: r.source_id,
    jurisdiction: r.source_jurisdiction,
    chamber: (r.home_level && CHAMBER_OF[r.home_level]) || null,
    district: r.district,
    contacts: r.contacts,
    provenance: provenanceOf(r),
  }));
}

async function selectSponsorships(sql: Db['read'], id: string): Promise<Sponsorship[]> {
  const rows = await sql<
    {
      rel: string;
      direction: 'outgoing' | 'incoming';
      entity_id: string;
      entity_name: string;
      entity_kind: string;
      observed_from: Date | null;
      observed_to: Date | null;
    }[]
  >`
    SELECT r.rel,
           CASE WHEN r.from_entity = ${id} THEN 'outgoing' ELSE 'incoming' END AS direction,
           o.id AS entity_id, o.name AS entity_name, o.kind AS entity_kind,
           r.observed_from, r.observed_to
    FROM entity_rel r
    JOIN entity o ON o.id = CASE WHEN r.from_entity = ${id} THEN r.to_entity ELSE r.from_entity END
    WHERE r.rel = 'sponsored' AND (r.from_entity = ${id} OR r.to_entity = ${id})
    ORDER BY r.observed_from DESC NULLS LAST, o.name`;
  const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
  return rows.map((r) => ({
    ...r,
    entity_id: String(r.entity_id),
    observed_from: day(r.observed_from),
    observed_to: day(r.observed_to),
  }));
}

export function legislatorRoutes(db: Db) {
  return async (api: FastifyInstance) => {
    api.get<{ Querystring: { jurisdiction?: string; chamber?: string } }>('/legislators', async (req, reply) => {
      const { jurisdiction, chamber } = req.query;
      if (jurisdiction !== undefined && !JURISDICTION.test(jurisdiction)) {
        return reply.code(400).send({ error: 'jurisdiction must be a two-letter postal code' });
      }
      if (chamber !== undefined && !(chamber in LEVEL_OF)) {
        return reply.code(400).send({ error: 'chamber must be `upper` or `lower`' });
      }
      const j = jurisdiction?.toUpperCase();
      const level = chamber ? LEVEL_OF[chamber as Chamber] : undefined;

      const rows = await selectLegislators(db.read, {
        ...(j ? { jurisdiction: j } : {}),
        ...(level ? { level } : {}),
      });
      return respond<Legislator>(rows, () => (j ? whyEmptyForJurisdiction(db.read, j) : whyEmptyAnywhere(db.read)));
    });

    api.get<{ Params: { id: string } }>('/legislators/:id', async (req, reply) => {
      const { id } = req.params;
      if (!ENTITY_ID.test(id)) {
        return reply.code(400).send({ error: 'id must be a numeric entity id' });
      }
      const [person] = await selectLegislators(db.read, { id });
      // A missing id is a 404, not an empty envelope: nothing about the
      // jurisdiction's state explains an id that does not exist.
      if (!person) return reply.code(404).send({ error: `no legislator with id ${id}` });

      // entity_rel holds no sponsorships until the bulk bill map lands
      // ( connectors/openstates/bulk.ts is a stub ), so this is [] today.
      const detail: Sourced<LegislatorDetail> = { ...person, sponsorships: await selectSponsorships(db.read, id) };
      return respond<LegislatorDetail>([detail], () => 'no_data');
    });
  };
}
