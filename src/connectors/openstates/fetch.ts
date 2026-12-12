// OpenStates `fetch` — connectors.md §2 and §3.6. The only verb that touches
// the network. Two transports behind one verb, ruled 08 Dec:
//
//   people — the paged API. 203 MA records over 5 pages of 50.
//   bills  — the BULK download, never the API ( 77,108 records = 1,543 pages ).
//            See ./bulk.ts — currently a STUB that issues no requests.
//
// R1: every response body is handed to `store` BEFORE a single field of it is
// read. If anything after that throws, the bytes are already safe and `map`
// re-runs with no network call. R2: the body is stored whole, as text the
// database casts to JSONB — this module never builds a projection of it.

import { getWithRetry, type HttpDeps, type RetryPolicy, DEFAULT_POLICY } from '../http.js';

export const CONNECTOR = 'openstates';
export const BASE_URL = 'https://v3.openstates.org';
/** Hard cap on /people. 51+ is REFUSED with a 400, not clamped ( §3.6.1 ). */
export const PER_PAGE = 50;
/** Credential names, for Secrets and preflight. */
export const REQUIRES = ['OPENSTATES_API_KEY'] as const;

export interface Scope {
  jurisdiction: string; // 'MA'
  osJurisdiction: string; // the OCD id, from source_config
  session?: string | null;
}

/** One HTTP request's worth of raw_fetch. `bodyText` is the response verbatim. */
export interface RawCapture {
  endpoint: string;
  sourceUrl: string; // ALREADY REDACTED by the time it gets here
  httpStatus: number;
  bodyText: string;
}

export interface FetchDeps extends HttpDeps {
  /** Persist one capture. MUST complete before the caller reads the body. */
  store: (capture: RawCapture) => Promise<void>;
  /** Secrets.bind — the only way a credential reaches a header. */
  bind: <T>(spec: T) => T;
  redact: (text: string) => string;
  policy?: RetryPolicy;
}

export interface EndpointReport {
  endpoint: string;
  requests: number;
  pages: number;
  maxPage: number | null;
  records: number;
  totalItems: number | null;
}

/** A systemic failure ( R7 ) — the run fails loudly; the raw bytes are already stored. */
export class FetchIncident extends Error {
  override name = 'FetchIncident';
}

export function peopleUrl(scope: Scope, page: number): string {
  const q = new URLSearchParams({
    jurisdiction: scope.osJurisdiction,
    page: String(page),
    per_page: String(PER_PAGE),
  });
  return `${BASE_URL}/people?${q.toString()}`;
}

/**
 * Walk /people for one jurisdiction to `pagination.max_page`, storing one
 * raw_fetch row per request. Not `total_pages` — that name does not exist, and
 * reading it gives undefined and a silent stop after page one.
 */
export async function fetchPeople(scope: Scope, deps: FetchDeps): Promise<EndpointReport> {
  const headers = deps.bind({ 'X-API-KEY': '${OPENSTATES_API_KEY}', accept: 'application/json' });
  const report: EndpointReport = {
    endpoint: 'people',
    requests: 0,
    pages: 0,
    maxPage: null,
    records: 0,
    totalItems: null,
  };

  let page = 1;
  // A hard ceiling so a lying envelope cannot loop forever. Set from the first
  // page's max_page; this is just the guard before we know it.
  let lastPage = 1;
  do {
    const url = peopleUrl(scope, page);
    const res = await getWithRetry(url, headers, deps, deps.policy ?? DEFAULT_POLICY);
    report.requests++;

    // ---- R1: raw before parse. Nothing above this line has looked at res.text.
    await deps.store({
      endpoint: 'people',
      sourceUrl: deps.redact(url),
      httpStatus: res.status,
      bodyText: res.text,
    });

    // ---- Only now is the body read.
    if (res.status === 401 || res.status === 403) {
      throw new FetchIncident(`people page ${page}: auth rejected ( HTTP ${res.status} ) — check OPENSTATES_API_KEY`);
    }
    if (res.status < 200 || res.status > 299) {
      throw new FetchIncident(
        deps.redact(`people page ${page}: HTTP ${res.status} after ${res.attempts} attempt( s ): ${res.text.slice(0, 300)}`),
      );
    }

    const envelope = readEnvelope(res.text, page);
    if (page === 1) {
      lastPage = envelope.maxPage;
      report.maxPage = envelope.maxPage;
      report.totalItems = envelope.totalItems;
    } else if (envelope.maxPage !== lastPage) {
      // The set changed under us mid-walk. Not fatal — walk to the larger.
      lastPage = Math.max(lastPage, envelope.maxPage);
      report.maxPage = lastPage;
    }
    report.records += envelope.count;
    report.pages++;
    page++;
  } while (page <= lastPage);

  if (report.records === 0) {
    // R7: zero records where records were expected.
    throw new FetchIncident(`people: zero records for ${scope.jurisdiction} — the API shape or the scope is wrong`);
  }
  return report;
}

interface Envelope {
  maxPage: number;
  totalItems: number | null;
  count: number;
}

/** Read just enough to paginate. Anything unexpected is an incident ( R7 ), not a guess. */
function readEnvelope(text: string, page: number): Envelope {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new FetchIncident(`people page ${page}: response is not JSON ( stored raw for diagnosis )`);
  }
  const b = body as { pagination?: { max_page?: unknown; total_items?: unknown }; results?: unknown };
  const maxPage = Number(b.pagination?.max_page);
  if (!Number.isInteger(maxPage) || maxPage < 1) {
    throw new FetchIncident(
      `people page ${page}: pagination.max_page missing or not a positive integer ( got ${JSON.stringify(b.pagination?.max_page)} ) — API shape changed?`,
    );
  }
  if (!Array.isArray(b.results)) {
    throw new FetchIncident(`people page ${page}: \`results\` is not an array — API shape changed?`);
  }
  const total = Number(b.pagination?.total_items);
  return { maxPage, totalItems: Number.isFinite(total) ? total : null, count: b.results.length };
}
