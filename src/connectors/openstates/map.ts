// OpenStates `map` — connectors.md §2.1.1 ( flush and fill ) and §2.2 ( the
// nine rules ). Reads raw_fetch, writes entity + entity_contact.
// THIS MODULE NEVER TOUCHES THE NETWORK. It imports no HTTP code at all, which
// is what makes `--map-only` cheap and offline.
//
// Three layers, three disciplines: raw_fetch is append-only and only READ here;
// the presented tables are FLUSHED AND REFILLED from the latest successful
// capture; human annotation lives elsewhere and is never touched. There is no
// merge logic and there must never be any.
//
// entity.id IS EPHEMERAL — re-minted on every fill. ( source, source_id ) is
// the durable identity. Nothing here stores an entity.id outside the fill.
//
// bills and entity_rel: NOT MAPPED. Bills come from the bulk download, which is
// a stub ( ./bulk.ts ) and has captured nothing; sponsorships are not in the
// /people payload. When bulk lands, its map joins this file under the same rules.

import type postgres from 'postgres';
import { DropLedger, RecordDrop, arr, date, nameNorm, obj, str, timestamp } from '../coerce.js';
import { CONNECTOR } from './fetch.js';

// A caller's transaction is passed in as Sql ( tests do this to roll back );
// `atomically` tells the two apart at runtime by the presence of `savepoint`.
type Db = postgres.Sql;

/** R7 — a drop rate above this means the shape changed, not that rows are weird. */
export const MAX_DROP_RATE = 0.1;
export const SYSTEM_EMAIL = 'system@warmind.invalid';

/** A systemic failure ( R7 ). The run fails, the fill rolls back, the previous surface stands. */
export class MapIncident extends Error {
  override name = 'MapIncident';
}

/** One presentable person, already coerced. */
export interface PersonRow {
  sourceId: string;
  name: string;
  nameNorm: string;
  homeLevel: 'sldu' | 'sldl' | null;
  email: string | null;
  rawFetchId: string;
}

const CHAMBER: Record<string, 'sldu' | 'sldl'> = { upper: 'sldu', lower: 'sldl' };

/**
 * Coerce one /people record. Throws RecordDrop for what cannot be presented;
 * everything merely ABSENT becomes null, with the reason reported via `nulled`.
 *
 * Fields read only to be VALIDATED ( birth_date, death_date, created_at,
 * updated_at ) have no presented column: a present-but-unparseable value is
 * evidence the record is malformed, so it drops rather than half-lands.
 */
export function mapPerson(rec: unknown, rawFetchId: string, nulled: (reason: string, ex: string) => void): PersonRow {
  const r = obj(rec);
  if (!r) throw new RecordDrop('not an object');

  // R4: the ONE per-record fatal.
  const sourceId = str(r.id);
  if (!sourceId) throw new RecordDrop('no id');

  const name = str(r.name);
  if (!name) throw new RecordDrop('no name', sourceId); // entity.name is NOT NULL

  date(r.birth_date, 'birth_date');
  date(r.death_date, 'death_date');
  timestamp(r.created_at, 'created_at');
  timestamp(r.updated_at, 'updated_at');

  // home_level from the chamber. B2: home_geoid is NOT derived — no crosswalk.
  const role = obj(r.current_role);
  const cls = str(role?.org_classification);
  let homeLevel: PersonRow['homeLevel'] = null;
  if (cls && CHAMBER[cls]) homeLevel = CHAMBER[cls]!;
  else nulled(cls ? `home_level: ${cls}, no chamber` : 'home_level: no current_role', sourceId);

  // email: R5 — a single string is documented, but take the first usable one
  // if an array ever arrives.
  const email = arr(r.email).map(str).find((e): e is string => !!e && e.includes('@')) ?? null;
  if (!email) nulled('no email', sourceId);

  return { sourceId, name, nameNorm: nameNorm(name), homeLevel, email, rawFetchId };
}

export interface MapHooks {
  /** Called after each record is written. Throwing here is a SYSTEMIC failure — tests use it to prove the fill is atomic. */
  afterInsert?: (written: number) => void;
}

export interface MapOptions {
  jurisdiction: string;
  log?: (line: string) => void;
  hooks?: MapHooks;
}

export interface MapResult {
  runId: string;
  inputRunId: string | null;
  status: 'ok' | 'failed';
  read: number;
  mapped: number;
  dropped: { reason: string; count: number; examples: string[] }[];
  nulled: { reason: string; count: number; examples: string[] }[];
  summary: string;
  failure?: string;
}

/**
 * Annotation hanging off the entities a flush would delete ( TASK-5393 ).
 * entity.id is ephemeral, so anything keyed to it dies with the refill —
 * which is why a non-zero count here means the flush must NOT run.
 */
export interface AnnotationCounts {
  alignment: number;          // on the entity row itself — no constraint can protect it
  tag_assignment: number;     // polymorphic, no FK — nothing else would notice
  field_claim: number;        // RESTRICT ( migration 005 )
  entity_keyword: number;     // RESTRICT ( migration 005 )
  news_entity_match: number;  // RESTRICT ( migration 005 )
}

async function annotationCounts(db: postgres.TransactionSql, j: string): Promise<AnnotationCounts> {
  const [c] = await db<AnnotationCounts[]>`
    WITH scope AS (
      SELECT id, alignment FROM entity WHERE source = ${CONNECTOR} AND source_jurisdiction = ${j}
    )
    SELECT
      (SELECT count(*) FROM scope WHERE alignment IS NOT NULL)::int AS alignment,
      (SELECT count(*) FROM tag_assignment t
        WHERE t.subject_kind = 'entity' AND t.subject_id IN (SELECT id FROM scope))::int AS tag_assignment,
      (SELECT count(*) FROM field_claim x WHERE x.entity_id IN (SELECT id FROM scope))::int AS field_claim,
      (SELECT count(*) FROM entity_keyword x WHERE x.entity_id IN (SELECT id FROM scope))::int AS entity_keyword,
      (SELECT count(*) FROM news_entity_match x WHERE x.entity_id IN (SELECT id FROM scope))::int AS news_entity_match`;
  return c!;
}

const describeCounts = (c: AnnotationCounts, keys: (keyof AnnotationCounts)[]) =>
  keys.filter((k) => c[k] > 0).map((k) => `${c[k]} ${k}`).join(', ');

const GUARD_HINT = 'annotation is keyed to the ephemeral entity.id and would be destroyed by the refill — re-key it to ( source, source_id ) before refilling';

/** A FK refusal from the flush. RESTRICT ( 005 ) raises 23503; 23001 is the spec's own restrict code. */
const isRestrict = (err: unknown) => {
  const code = (err as { code?: string } | null)?.code;
  return code === '23503' || code === '23001';
};

/** One transaction — or, inside a caller's transaction, one savepoint. Either way all-or-nothing. */
async function atomically<T>(db: Db, fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  const maybe = db as unknown as Partial<postgres.TransactionSql>;
  if (typeof maybe.savepoint === 'function') return (await (db as unknown as postgres.TransactionSql).savepoint(fn)) as T;
  return (await db.begin(fn)) as T;
}

/**
 * The map verb for OpenStates people in one jurisdiction. Opens its own
 * ingest_run ( stage 'map' ), resolves the latest successful fetch, and
 * flushes-and-fills the presented layer in ONE transaction.
 */
export async function runMap(db: Db, opts: MapOptions): Promise<MapResult> {
  const log = opts.log ?? console.log;
  const j = opts.jurisdiction.toUpperCase();

  // ---- resolution: the latest successful capture is authoritative ( §2.1.1 ).
  const [input] = await db<{ id: string }[]>`
    SELECT r.id FROM ingest_run r
    WHERE r.connector = ${CONNECTOR} AND r.scope_state = ${j} AND r.stage = 'fetch' AND r.status = 'ok'
      AND EXISTS (SELECT 1 FROM raw_fetch f WHERE f.run_id = r.id AND f.endpoint = 'people')
    ORDER BY r.id DESC LIMIT 1`;
  const inputRunId = input?.id ?? null;

  const [run] = await db<{ id: string }[]>`
    INSERT INTO ingest_run (connector, stage, scope_state, status, input_run_id)
    VALUES (${CONNECTOR}, 'map', ${j}, 'running', ${inputRunId})
    RETURNING id`;
  const runId = run!.id;
  log(`map: run ${runId} opened — ${CONNECTOR} · ${j} · people ← fetch run ${inputRunId ?? 'none'}`);

  const drops = new DropLedger();
  const nulls = new DropLedger();
  let read = 0;
  let mapped = 0;

  const close = async (status: 'ok' | 'failed', failure?: string): Promise<MapResult> => {
    const rate = read ? drops.total / read : 0;
    const summary =
      `${CONNECTOR} · ${j} · people · map ← fetch run ${inputRunId ?? 'none'} · read ${read} · mapped ${mapped}` +
      ` · dropped ${drops.total}${drops.total ? ` ( ${drops.describe()} )` : ''} · ${(rate * 100).toFixed(1)}%` +
      (nulls.total ? ` · nulled ${nulls.describe()}` : '') +
      ` · ${status === 'ok' ? 'OK' : `FAILED: ${failure}`}`;
    await db`
      UPDATE ingest_run SET status = ${status}, finished_at = now(), row_count = ${mapped},
        records_read = ${read}, drop_count = ${drops.total},
        drops = ${db.json({ dropped: drops.rows(), nulled: nulls.rows() } as unknown as postgres.JSONValue)},
        failure_reason = ${failure ?? null}
      WHERE id = ${runId}`;
    log(summary);
    log(`map: run ${runId} closed — ${status}`);
    return {
      runId, inputRunId, status, read, mapped,
      dropped: drops.rows(), nulled: nulls.rows(), summary,
      ...(failure ? { failure } : {}),
    };
  };

  try {
    if (!inputRunId) {
      throw new MapIncident(`no successful ${CONNECTOR} · ${j} people capture in raw_fetch — run a fetch first`);
    }

    const [sys] = await db<{ id: string }[]>`SELECT id FROM app_user WHERE email = ${SYSTEM_EMAIL}`;
    if (!sys) throw new MapIncident(`system principal ${SYSTEM_EMAIL} is missing — migration 002 not applied?`);

    // ---- read and coerce, entirely in memory. Nothing is written yet.
    const pages = await db<{ id: string; body: unknown }[]>`
      SELECT id, body FROM raw_fetch
      WHERE run_id = ${inputRunId} AND endpoint = 'people' AND http_status BETWEEN 200 AND 299
      ORDER BY id`;
    const rows: PersonRow[] = [];
    const seen = new Set<string>();
    for (const page of pages) {
      const results = obj(page.body)?.results;
      // A page without a results array is a changed API, not a bad record.
      if (!Array.isArray(results)) throw new MapIncident(`raw_fetch ${page.id}: \`results\` is not an array — API shape changed?`);
      results.forEach((rec, i) => {
        read++;
        const where = `raw_fetch ${page.id}[${i}]`;
        try {
          const row = mapPerson(rec, page.id, (reason, ex) => nulls.add(reason, ex));
          if (seen.has(row.sourceId)) throw new RecordDrop('duplicate id', row.sourceId);
          seen.add(row.sourceId);
          rows.push(row);
        } catch (err) {
          if (!(err instanceof RecordDrop)) throw err;
          drops.add(err.reason, `${where}: ${err.message}`);
        }
      });
    }

    const checkSystemic = () => {
      if (read === 0) throw new MapIncident('zero records where records were expected');
      if (drops.total / read > MAX_DROP_RATE) {
        throw new MapIncident(`drop rate ${((drops.total / read) * 100).toFixed(1)}% exceeds ${MAX_DROP_RATE * 100}% — the shape changed`);
      }
    };
    checkSystemic(); // before the flush: a doomed fill never starts

    // ---- flush and fill, ONE transaction. A scoped DELETE, never TRUNCATE:
    // the presented children ( entity_contact, entity_rel ) clear through ON
    // DELETE CASCADE; annotation children are RESTRICT ( 005 ) and refuse.
    const written = await atomically(db, async (tx) => {
      // THE FLUSH GUARD ( TASK-5393 ). Two kinds of annotation no constraint
      // can see: alignment lives on the entity row, and tag_assignment has no
      // FK. Refuse here, inside the same transaction, before anything is gone.
      const pre = await annotationCounts(tx, j);
      const unguarded = describeCounts(pre, ['alignment', 'tag_assignment']);
      if (unguarded) {
        throw new MapIncident(`flush refused: in-scope entities carry ${unguarded} — ${GUARD_HINT}`);
      }

      // The FK-guarded tables refuse at the DELETE itself. The nested savepoint
      // keeps the transaction usable so the refusal can be counted and named.
      try {
        await tx.savepoint((sp) => sp`DELETE FROM entity WHERE source = ${CONNECTOR} AND source_jurisdiction = ${j}`);
      } catch (err) {
        if (!isRestrict(err)) throw err;
        const c = await annotationCounts(tx, j);
        const named = describeCounts(c, ['field_claim', 'entity_keyword', 'news_entity_match']);
        const e = err as { constraint_name?: string; table_name?: string; message?: string };
        throw new MapIncident(
          `flush refused: in-scope entities carry ${named || `annotation in ${e.table_name ?? 'a guarded table'}`}` +
            ` ( ${e.constraint_name ?? e.message} ) — ${GUARD_HINT}`,
        );
      }
      let n = 0;
      for (const row of rows) {
        try {
          // R3 at the database too: one refused insert is one drop, not an aborted fill.
          await tx.savepoint(async (sp) => {
            const [e] = await sp<{ id: string }[]>`
              INSERT INTO entity (kind, name, name_norm, home_geoid, home_level, created_by,
                                  source, source_id, source_jurisdiction, raw_fetch_id)
              VALUES ('person', ${row.name}, ${row.nameNorm}, NULL, ${row.homeLevel}, ${sys.id},
                      ${CONNECTOR}, ${row.sourceId}, ${j}, ${row.rawFetchId})
              RETURNING id`;
            if (row.email) {
              await sp`
                INSERT INTO entity_contact (entity_id, kind, value, is_primary)
                VALUES (${e!.id}, 'email', ${row.email}, TRUE)`;
            }
          });
          n++;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          drops.add('insert refused', `${row.sourceId}: ${msg.slice(0, 160)}`);
        }
        opts.hooks?.afterInsert?.(n);
      }
      mapped = n;
      checkSystemic(); // refusals count too — inside the tx, so a breach rolls the fill back
      return n;
    });
    mapped = written;
    return await close('ok');
  } catch (err) {
    mapped = 0; // the fill rolled back ( or never started ): nothing of this run is presented
    const reason = err instanceof Error ? err.message : String(err);
    return await close('failed', reason);
  }
}
