// R5 — coerce, never trust. Everything off the wire is `unknown` until one of
// these has looked at it. Shared by every connector's `map`.
//
// THE EMPTINESS CONVENTION ( connectors.md §3.6.1 ): OpenStates writes absence
// as "" rather than null. Every reader here turns "" ( and whitespace-only )
// into null ONCE, at this boundary, so no mapper ever pushes "" into a column.

/** A drop: the record cannot be presented. `reason` is a short, countable label. */
export class RecordDrop extends Error {
  override name = 'RecordDrop';
  constructor(readonly reason: string, detail?: string) {
    super(detail ? `${reason}: ${detail}` : reason);
  }
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Text, or null. Numbers and booleans are stringified; "" and objects are null. */
export function str(v: unknown): string | null {
  if (typeof v === 'string') {
    const t = v.trim();
    return t === '' ? null : t;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return String(v);
  return null;
}

/** An object, or null. Anything else — including an array — is null. */
export function obj(v: unknown): Record<string, unknown> | null {
  return isObject(v) ? v : null;
}

/** An array, always. A single object where an array was documented becomes [it]. */
export function arr(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (v === null || v === undefined || v === '') return [];
  return [v];
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A calendar date as 'YYYY-MM-DD', or null when ABSENT.
 * PRESENT BUT UNPARSEABLE is not absence — it throws a `bad date` drop, because
 * a value that is there and wrong says the record is malformed ( R4 vs R6 ).
 * A full timestamp is accepted and truncated to its date part.
 */
export function date(v: unknown, field: string): string | null {
  const s = str(v);
  if (s === null) return null;
  const head = s.length > 10 && /^\d{4}-\d{2}-\d{2}[T ]/.test(s) ? s.slice(0, 10) : s;
  const m = ISO_DATE.exec(head);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) return head;
  }
  throw new RecordDrop('bad date', `${field}=${JSON.stringify(s).slice(0, 60)}`);
}

/** A timestamp as ISO 8601, or null when absent. Present and unparseable is a `bad date` drop. */
export function timestamp(v: unknown, field: string): string | null {
  const s = str(v);
  if (s === null) return null;
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new RecordDrop('bad date', `${field}=${JSON.stringify(s).slice(0, 60)}`);
  return new Date(t).toISOString();
}

/** Mechanical name normalisation for dedupe: lowercase, no diacritics, single spaces. */
export function nameNorm(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Counts drops by reason, keeping a few examples of each for diagnosis. R6. */
export class DropLedger {
  private readonly byReason = new Map<string, { count: number; examples: string[] }>();

  add(reason: string, example: string): void {
    const row = this.byReason.get(reason) ?? { count: 0, examples: [] };
    row.count++;
    if (row.examples.length < 5) row.examples.push(example);
    this.byReason.set(reason, row);
  }

  get total(): number {
    let n = 0;
    for (const r of this.byReason.values()) n += r.count;
    return n;
  }

  /** Stable order: by count descending, then reason — so two identical runs print identically. */
  rows(): { reason: string; count: number; examples: string[] }[] {
    return [...this.byReason.entries()]
      .map(([reason, r]) => ({ reason, count: r.count, examples: r.examples }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
  }

  /** "2 no id, 1 bad date" — never a bare total. */
  describe(): string {
    return this.rows().map((r) => `${r.count} ${r.reason}`).join(', ');
  }
}
