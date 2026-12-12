// The one HTTP door every connector's `fetch` goes through — connectors.md §2.2 R8.
//
// RETRY: transport errors ( fetch threw ), 429, and 5xx — exponential backoff
// with a cap, honouring Retry-After when the server sends one.
// NEVER RETRY ANY OTHER 4xx. A 400 or 404 is a bug in OUR request; retrying it
// only delays learning that. That asymmetry is what test/http.test.ts pins.
//
// OpenStates sends NO rate-limit headers ( §3.6.1 ), so backoff is purely
// reactive: nothing here reads a quota header, because there is none to read.
//
// This module never sees a credential by name. The caller hands it headers
// already bound by Secrets.bind(), and a `redact` function for anything it
// prints. It never logs headers at all.

/** The slice of a fetch Response this module reads. Global fetch satisfies it. */
export interface WireResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type Transport = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<WireResponse>;

export interface RetryPolicy {
  /** Total attempts, first included. */
  maxAttempts: number;
  /** Delay before the 2nd attempt; doubles each time after. */
  baseDelayMs: number;
  /** Ceiling on the computed exponential delay. */
  maxDelayMs: number;
  /** Ceiling on an honoured Retry-After, so a hostile value cannot park a run for a day. */
  maxRetryAfterMs: number;
  /** Per-attempt timeout. A timeout is a transport error, so it is retried. */
  timeoutMs: number;
}

export const DEFAULT_POLICY: RetryPolicy = {
  maxAttempts: 5,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  maxRetryAfterMs: 120_000,
  timeoutMs: 30_000,
};

export interface HttpDeps {
  transport?: Transport;
  sleep?: (ms: number) => Promise<void>;
  /** Wraps every line this module logs. Pass Secrets.redact bound to its instance. */
  redact?: (text: string) => string;
  log?: (line: string) => void;
  now?: () => number;
}

export interface HttpResult {
  status: number;
  /** The body exactly as it arrived, unparsed. */
  text: string;
  /** How many attempts it took to get this response. */
  attempts: number;
}

/** R8 in one predicate. Anything not named here is returned to the caller on the first try. */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/** Retry-After is either delta-seconds or an HTTP-date. Returns ms, or undefined if absent or unreadable. */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}

export function backoffDelay(policy: RetryPolicy, retryNumber: number): number {
  // retryNumber 1 = the wait before attempt 2.
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (retryNumber - 1));
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * GET `url` with R8 retry. Returns the FINAL response whatever its status —
 * deciding what a 404 or an exhausted 429 means is the caller's job, and the
 * caller must still store the body ( R1 ). Throws only when every attempt
 * failed at the transport layer, with a redacted message.
 */
export async function getWithRetry(
  url: string,
  headers: Record<string, string>,
  deps: HttpDeps = {},
  policy: RetryPolicy = DEFAULT_POLICY,
): Promise<HttpResult> {
  const transport: Transport = deps.transport ?? ((u, init) => fetch(u, init));
  const sleep = deps.sleep ?? realSleep;
  const redact = deps.redact ?? ((t: string) => t);
  const log = deps.log ?? ((line: string) => console.log(line));
  const now = deps.now ?? Date.now;

  let lastError: unknown;
  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    let res: WireResponse | undefined;
    try {
      res = await transport(url, { headers, signal: AbortSignal.timeout(policy.timeoutMs) });
    } catch (err) {
      lastError = err;
    }

    let retryAfterMs: number | undefined;
    if (res) {
      if (!isRetryableStatus(res.status) || attempt === policy.maxAttempts) {
        return { status: res.status, text: await res.text(), attempts: attempt };
      }
      retryAfterMs = parseRetryAfter(res.headers.get('retry-after'), now());
      // Drain the body so the connection is released; it is a transient refusal, not data.
      await res.text().catch(() => '');
    } else if (attempt === policy.maxAttempts) {
      break;
    }

    const delay =
      retryAfterMs !== undefined ? Math.min(retryAfterMs, policy.maxRetryAfterMs) : backoffDelay(policy, attempt);
    const why = res ? `HTTP ${res.status}` : `transport error: ${errorText(lastError)}`;
    log(redact(`http: ${why} on ${url} — attempt ${attempt}/${policy.maxAttempts}, retrying in ${delay}ms`));
    await sleep(delay);
  }

  throw new Error(
    redact(`http: ${policy.maxAttempts} attempts failed at the transport layer for ${url}: ${errorText(lastError)}`),
  );
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    return cause instanceof Error ? `${err.message} ( ${cause.message} )` : err.message;
  }
  return String(err);
}
