// The response envelope — seam D9 ( demo-architecture.html ). EVERY /api
// handler returns this shape and nothing else; the hook in api.ts refuses to
// send anything that is not one.
//
// Two promises are structural here rather than editorial:
//
//  1. PROVENANCE ON EVERY RECORD. Each record carries the source URL it came
//     from, when that was fetched, and the ingest_run that fetched it. A
//     record without all three is not sent — it is a 500, loudly, because a
//     figure with no source is the thing this project exists not to show.
//
//  2. AN EMPTY ANSWER ALWAYS SAYS WHY. "No data", "configured but not
//     enabled", "never ingested" and "you have no subscriptions" are different
//     answers and the UI must be able to tell them apart. The type has two
//     arms — non-empty data with reason null, or empty data with a reason —
//     so `{ data: [], reason: null }` is not a value of Envelope<T> at all, and
//     the constructors cannot produce one either ( test/envelope.test.ts ).

/** Where one record came from. Snake case: these are the column names. */
export interface Provenance {
  /** The URL the bytes were fetched from — redacted at fetch time, never carries a key. */
  source_url: string;
  /** ISO 8601 instant the raw response was stored. */
  fetched_at: string;
  /** The ingest_run id of the FETCH that captured it ( raw_fetch.run_id ). */
  ingest_run: string;
}

export type Sourced<T> = T & { provenance: Provenance };

/**
 * Why a result is empty. Machine-readable; the UI owns the words.
 *
 *   no_data           configured, enabled, ingested — and genuinely nothing matches
 *   not_configured    no source_config row for this jurisdiction at all
 *   not_enabled       configured, but switched off
 *   never_ingested    configured and enabled, but no successful map run yet
 *   no_subscriptions  the signed-in user has claimed no slots
 */
export const EMPTY_REASONS = [
  'no_data',
  'not_configured',
  'not_enabled',
  'never_ingested',
  'no_subscriptions',
] as const;
export type EmptyReason = (typeof EMPTY_REASONS)[number];

export type Envelope<T> =
  | { data: [Sourced<T>, ...Sourced<T>[]]; reason: null }
  | { data: []; reason: EmptyReason };

export class ProvenanceMissing extends Error {
  constructor(index: number, field: keyof Provenance | 'provenance') {
    super(`record ${index} has no ${field} — a record without provenance is never sent`);
    this.name = 'ProvenanceMissing';
  }
}

const isReason = (r: unknown): r is EmptyReason =>
  typeof r === 'string' && (EMPTY_REASONS as readonly string[]).includes(r);

function checkProvenance(rows: readonly unknown[]): void {
  rows.forEach((row, i) => {
    const p = (row as { provenance?: unknown } | null)?.provenance as Partial<Provenance> | undefined;
    if (!p || typeof p !== 'object') throw new ProvenanceMissing(i, 'provenance');
    for (const f of ['source_url', 'fetched_at', 'ingest_run'] as const) {
      if (typeof p[f] !== 'string' || p[f] === '') throw new ProvenanceMissing(i, f);
    }
  });
}

/**
 * THE constructor. The reason is REQUIRED, and used only when `rows` is empty —
 * so no caller can forget it, and no call can yield empty data with a null reason.
 */
export function envelope<T>(rows: readonly Sourced<T>[], ifEmpty: EmptyReason): Envelope<T> {
  checkProvenance(rows);
  if (rows.length === 0) {
    if (!isReason(ifEmpty)) throw new TypeError(`not an empty-reason: ${String(ifEmpty)}`);
    return { data: [], reason: ifEmpty };
  }
  return { data: [...rows] as [Sourced<T>, ...Sourced<T>[]], reason: null };
}

/**
 * The same, when working out WHY costs a query: `whyEmpty` runs only if
 * `rows` is empty.
 */
export async function respond<T>(
  rows: readonly Sourced<T>[],
  whyEmpty: () => EmptyReason | Promise<EmptyReason>,
): Promise<Envelope<T>> {
  checkProvenance(rows);
  return envelope(rows, rows.length === 0 ? await whyEmpty() : 'no_data');
}

/** Runtime check for anything claiming to be an envelope — used by the send hook. */
export function isEnvelope(x: unknown): x is Envelope<unknown> {
  if (!x || typeof x !== 'object') return false;
  const { data, reason } = x as { data?: unknown; reason?: unknown };
  if (!Array.isArray(data)) return false;
  if (data.length === 0) return isReason(reason);
  if (reason !== null) return false;
  try {
    checkProvenance(data);
    return true;
  } catch {
    return false;
  }
}

/** Build a Provenance from the three columns a query selects. */
export function provenanceOf(row: {
  source_url: string | null;
  fetched_at: Date | string | null;
  ingest_run: string | number | bigint | null;
}): Provenance {
  return {
    source_url: row.source_url ?? '',
    fetched_at: row.fetched_at instanceof Date ? row.fetched_at.toISOString() : (row.fetched_at ?? ''),
    ingest_run: row.ingest_run === null ? '' : String(row.ingest_run),
  };
}
