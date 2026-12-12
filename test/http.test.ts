// R8 ( connectors.md §2.2 ) against a stubbed transport — no network.
// The 404 case is the load-bearing one: a retry-everything build passes the
// 429 test and fails this one.

import { describe, expect, it } from 'vitest';
import {
  getWithRetry,
  parseRetryAfter,
  type RetryPolicy,
  type Transport,
  type WireResponse,
} from '../src/connectors/http.js';

const POLICY: RetryPolicy = { maxAttempts: 4, baseDelayMs: 100, maxDelayMs: 1_000, maxRetryAfterMs: 5_000, timeoutMs: 1_000 };

function resp(status: number, body = '{}', headers: Record<string, string> = {}): WireResponse {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, headers: { get: (n) => h.get(n.toLowerCase()) ?? null }, text: async () => body };
}

/** A transport that plays back `script` in order and counts calls. An Error entry is thrown. */
function scripted(script: (WireResponse | Error)[]) {
  const calls: string[] = [];
  const transport: Transport = async (url) => {
    calls.push(url);
    const next = script[calls.length - 1];
    if (!next) throw new Error('script exhausted');
    if (next instanceof Error) throw next;
    return next;
  };
  return { transport, calls };
}

function harness(script: (WireResponse | Error)[]) {
  const { transport, calls } = scripted(script);
  const sleeps: number[] = [];
  const deps = { transport, sleep: async (ms: number) => void sleeps.push(ms), log: () => {}, now: () => 0 };
  return { deps, calls, sleeps };
}

describe('getWithRetry — R8', () => {
  it('429 then 200: two attempts, with a delay between them', async () => {
    const h = harness([resp(429), resp(200, '{"ok":true}')]);
    const r = await getWithRetry('https://x/people', {}, h.deps, POLICY);
    expect(r).toEqual({ status: 200, text: '{"ok":true}', attempts: 2 });
    expect(h.calls).toHaveLength(2);
    expect(h.sleeps).toHaveLength(1);
    expect(h.sleeps[0]).toBeGreaterThan(0);
  });

  it('404: exactly one attempt, no delay, the 404 handed back', async () => {
    const h = harness([resp(404, '{"detail":"nope"}'), resp(200)]);
    const r = await getWithRetry('https://x/people', {}, h.deps, POLICY);
    expect(r.status).toBe(404);
    expect(r.attempts).toBe(1);
    expect(h.calls).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
  });

  it('never retries any other 4xx either — 400, 401, 403, 422', async () => {
    for (const status of [400, 401, 403, 422]) {
      const h = harness([resp(status), resp(200)]);
      const r = await getWithRetry('https://x', {}, h.deps, POLICY);
      expect(r.status).toBe(status);
      expect(h.calls).toHaveLength(1);
    }
  });

  it('5xx and transport errors are retried with a GROWING delay, capped', async () => {
    const h = harness([resp(503), new TypeError('fetch failed'), resp(502), resp(200)]);
    const r = await getWithRetry('https://x', {}, h.deps, POLICY);
    expect(r.status).toBe(200);
    expect(r.attempts).toBe(4);
    expect(h.sleeps).toEqual([100, 200, 400]);
  });

  it('the computed delay is capped at maxDelayMs', async () => {
    const policy = { ...POLICY, maxAttempts: 6, maxDelayMs: 300 };
    const h = harness([resp(500), resp(500), resp(500), resp(500), resp(500), resp(200)]);
    await getWithRetry('https://x', {}, h.deps, policy);
    expect(h.sleeps).toEqual([100, 200, 300, 300, 300]);
  });

  it('honours Retry-After in seconds, and caps it', async () => {
    const h = harness([resp(429, '', { 'Retry-After': '3' }), resp(429, '', { 'Retry-After': '9999' }), resp(200)]);
    await getWithRetry('https://x', {}, h.deps, POLICY);
    expect(h.sleeps).toEqual([3_000, 5_000]);
  });

  it('an exhausted 429 is RETURNED, not thrown, so the caller can store its body', async () => {
    const h = harness([resp(429), resp(429), resp(429), resp(429, '{"detail":"slow down"}')]);
    const r = await getWithRetry('https://x', {}, h.deps, POLICY);
    expect(r).toEqual({ status: 429, text: '{"detail":"slow down"}', attempts: 4 });
    expect(h.calls).toHaveLength(4);
  });

  it('all-transport failure throws, and the message goes through redact', async () => {
    const secret = 'sk-SECRET';
    const h = harness(Array.from({ length: 4 }, () => new TypeError(`boom ${secret}`)));
    const logged: string[] = [];
    const redact = (t: string) => t.split(secret).join('****');
    let message = '';
    try {
      await getWithRetry(`https://x?key=${secret}`, {}, { ...h.deps, redact, log: (l) => logged.push(l) }, POLICY);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/4 attempts failed/);
    expect(message).not.toContain(secret);
    expect(logged.join('\n')).not.toContain(secret);
    expect(logged).toHaveLength(3);
  });
});

describe('parseRetryAfter', () => {
  it('reads delta-seconds and HTTP-dates, and ignores junk', () => {
    expect(parseRetryAfter('7', 0)).toBe(7_000);
    expect(parseRetryAfter(null, 0)).toBeUndefined();
    expect(parseRetryAfter('soon', 0)).toBeUndefined();
    const now = Date.parse('2026-12-08T12:00:00Z');
    expect(parseRetryAfter('Tue, 08 Dec 2026 12:00:10 GMT', now)).toBe(10_000);
  });
});
