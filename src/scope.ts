// The runner's scope — connectors.md §1.4 ( rewritten 08 Dec ), TASK-5289,
// plan 191 step 6.b.
//
// WHAT GETS FETCHED IS THE CONFIGURATION, AND NOTHING ELSE. Users call our
// API; we pull in-house, on our own schedule. So the scope is one read of
// source_config WHERE enabled — no join to any user table, no DISTINCT, no
// dedupe. A fetch happens because we configured it to, not because somebody
// asked. test/scope.test.ts greps this file, ../ingest.ts and
// ./scripts/ingest.ts for the user-interest table's name and fails if it
// appears: if you find yourself joining to it here, stop.
//
// THE --state OVERRIDE NARROWS, IT NEVER ENABLES. It picks one row out of
// the enabled set. A configured-but-disabled state yields zero scopes and a
// reason, and the row is not touched — otherwise the flag would become a
// second, undocumented config store ( §1.3 ). Turning a state on is the
// developer click on /sources, which records who clicked.

import type postgres from 'postgres';

/** One thing the runner will fetch: a row of source_config that is enabled. */
export interface ScopeRow {
  connector: string;
  jurisdiction: string;
  /** The OCD jurisdiction id the API wants. */
  os_jurisdiction: string;
  session: string | null;
}

export interface ScopeResult {
  scopes: ScopeRow[];
  /** Set when a --state override resolved to nothing — says why, never silently. */
  refused: string | null;
}

/**
 * Read the runner's scope. With no `state`, every enabled row. With one, that
 * row only, and only if it is enabled — otherwise zero scopes and a reason.
 *
 * READ ONLY. There is no UPDATE anywhere in this file, and there must not be.
 */
export async function readScopes(sql: postgres.Sql, opts: { state?: string | null } = {}): Promise<ScopeResult> {
  const state = opts.state ? opts.state.toUpperCase() : null;

  if (!state) {
    const scopes = await sql<ScopeRow[]>`
      SELECT connector, jurisdiction, os_jurisdiction, session
      FROM source_config
      WHERE enabled
      ORDER BY connector, jurisdiction`;
    return { scopes: [...scopes], refused: null };
  }

  // The override reads the row whatever its flag, so it can say WHY it fetches
  // nothing. It still only ever returns enabled rows.
  const rows = await sql<(ScopeRow & { enabled: boolean })[]>`
    SELECT connector, jurisdiction, os_jurisdiction, session, enabled
    FROM source_config
    WHERE jurisdiction = ${state}
    ORDER BY connector`;
  if (rows.length === 0) {
    return {
      scopes: [],
      refused: `${state} is not configured in source_config — adding a state is a seeded INSERT, not a flag`,
    };
  }
  const enabled = rows.filter((r) => r.enabled);
  if (enabled.length === 0) {
    return {
      scopes: [],
      refused:
        `${state} is configured but not enabled — --state narrows a run to an enabled state and cannot enable one. ` +
        `Enable it on /sources ( developer ), which records who clicked.`,
    };
  }
  return {
    scopes: enabled.map(({ connector, jurisdiction, os_jurisdiction, session }) => ({
      connector,
      jurisdiction,
      os_jurisdiction,
      session,
    })),
    refused: null,
  };
}

/**
 * The CLI's arguments: `--state XX`, `--state=XX`, a bare `XX` ( the authored
 * warmind-ingest command passes one positional ), or `all` for no narrowing;
 * plus `--map-only`. A string return is the refusal, for the usage line.
 */
export function parseIngestArgs(argv: string[]): { state: string | null; mapOnly: boolean } | string {
  let state: string | null = null;
  let mapOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    let v: string;
    if (a === '--map-only') {
      mapOnly = true;
      continue;
    } else if (a === '--state') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) return '--state needs a two-letter postal code';
      v = next;
    } else if (a.startsWith('--state=')) v = a.slice('--state='.length);
    else if (a.startsWith('--')) return `unknown flag ${a}`;
    else v = a;
    if (state !== null) return `two states given ( ${state}, ${v} ) — a run narrows to one`;
    state = v;
  }
  if (state !== null && state.toLowerCase() === 'all') state = null;
  if (state !== null && !/^[A-Za-z]{2}$/.test(state)) return `state must be a two-letter postal code, got ${state}`;
  return { state: state ? state.toUpperCase() : null, mapOnly };
}

/** "openstates · MA" — how a scope is named in every log line. */
export const scopeLabel = (s: Pick<ScopeRow, 'connector' | 'jurisdiction'>) => `${s.connector} · ${s.jurisdiction}`;
