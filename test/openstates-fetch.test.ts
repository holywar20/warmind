// The /people pager against a stubbed transport, built from the real step-zero
// fixture's envelope ( max_page 5, total_items 203 ). No network, no database.
//
// The walk test FAILS against a single-page build ( 1 request, 50 records ),
// and against one that reads `total_pages` ( undefined → stops after page 1 ).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { APP_DIR } from '../src/env.js';
import type { Transport, WireResponse } from '../src/connectors/http.js';
import { FetchIncident, fetchPeople, type RawCapture } from '../src/connectors/openstates/fetch.js';
import { Secrets } from '../src/secrets.js';

const KEY = 'os-test-key-DO-NOT-LEAK';
const fixture = JSON.parse(readFileSync(path.join(APP_DIR, 'fixtures', 'openstates-people-ma.json'), 'utf8')) as {
  pagination: { per_page: number; page: number; max_page: number; total_items: number };
  results: unknown[];
};
const scope = { jurisdiction: 'MA', osJurisdiction: 'ocd-jurisdiction/country:us/state:ma/government' };
const policy = { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 1, timeoutMs: 1_000 };

function resp(status: number, body: string): WireResponse {
  return { status, headers: { get: () => null }, text: async () => body };
}

/** Serves page N of the 203-record set, shaped exactly like the fixture. */
function pageBody(page: number): string {
  const { max_page, total_items, per_page } = fixture.pagination;
  const n = page < max_page ? per_page : total_items - per_page * (max_page - 1);
  return JSON.stringify({
    results: Array.from({ length: n }, (_, i) => fixture.results[i % fixture.results.length]),
    pagination: { per_page, page, max_page, total_items },
  });
}

function harness(transport: Transport) {
  const secrets = new Secrets(['OPENSTATES_API_KEY'], { OPENSTATES_API_KEY: KEY });
  const stored: RawCapture[] = [];
  const events: string[] = [];
  const deps = {
    transport,
    sleep: async () => {},
    log: () => {},
    policy,
    bind: <T,>(s: T) => secrets.bind(s),
    redact: (t: string) => secrets.redact(t),
    store: async (c: RawCapture) => {
      events.push(`store:${c.httpStatus}`);
      stored.push(c);
    },
  };
  return { deps, stored, events };
}

describe('fetchPeople', () => {
  it('the fixture really is page 1 of 5, 203 total — the premise of this file', () => {
    expect(fixture.pagination).toMatchObject({ page: 1, max_page: 5, total_items: 203, per_page: 50 });
  });

  it('walks all 5 pages by max_page: 5 requests, 5 stored rows, 203 records', async () => {
    const seen: { url: string; key: string | undefined }[] = [];
    const h = harness(async (url, init) => {
      seen.push({ url, key: init.headers['X-API-KEY'] });
      return resp(200, pageBody(Number(new URL(url).searchParams.get('page'))));
    });
    const report = await fetchPeople(scope, h.deps);

    expect(report).toMatchObject({ requests: 5, pages: 5, maxPage: 5, records: 203, totalItems: 203 });
    expect(h.stored).toHaveLength(5);
    const summed = h.stored.reduce((n, c) => n + (JSON.parse(c.bodyText) as { results: unknown[] }).results.length, 0);
    expect(summed).toBe(203);

    // Pages 1..5, per_page 50 ( 51+ is a 400 ), key in the HEADER and never in the URL.
    expect(seen.map((s) => new URL(s.url).searchParams.get('page'))).toEqual(['1', '2', '3', '4', '5']);
    for (const s of seen) {
      expect(new URL(s.url).searchParams.get('per_page')).toBe('50');
      expect(s.key).toBe(KEY);
      expect(s.url).not.toContain(KEY);
    }
    for (const c of h.stored) {
      expect(c.endpoint).toBe('people');
      expect(c.sourceUrl).not.toContain(KEY);
    }
  });

  it('R1: a body that breaks the parser is STORED FIRST, then the run fails loudly', async () => {
    const h = harness(async () => resp(200, '{"results": [], "pagination": {"total_pages": 5}}'));
    await expect(fetchPeople(scope, h.deps)).rejects.toBeInstanceOf(FetchIncident);
    expect(h.stored).toHaveLength(1);
    expect(h.stored[0]!.bodyText).toContain('total_pages');
  });

  it('R1: non-JSON is stored before it is rejected', async () => {
    const h = harness(async () => resp(200, '<html>gateway</html>'));
    await expect(fetchPeople(scope, h.deps)).rejects.toThrow(/not JSON/);
    expect(h.stored.map((c) => c.bodyText)).toEqual(['<html>gateway</html>']);
  });

  it('a 404 is stored, not retried, and fails the walk', async () => {
    let calls = 0;
    const h = harness(async () => {
      calls++;
      return resp(404, '{"detail":"not found"}');
    });
    await expect(fetchPeople(scope, h.deps)).rejects.toThrow(/HTTP 404 after 1 attempt/);
    expect(calls).toBe(1);
    expect(h.events).toEqual(['store:404']);
  });

  it('a 429 mid-walk is retried and still yields ONE stored row for that page', async () => {
    let calls = 0;
    const h = harness(async (url) => {
      calls++;
      if (calls === 3) return resp(429, '{"detail":"slow"}');
      return resp(200, pageBody(Number(new URL(url).searchParams.get('page'))));
    });
    const report = await fetchPeople(scope, h.deps);
    expect(calls).toBe(6);
    expect(report.requests).toBe(5);
    expect(h.stored).toHaveLength(5);
    expect(h.stored.every((c) => c.httpStatus === 200)).toBe(true);
  });

  it('401 is an auth incident', async () => {
    const h = harness(async () => resp(401, '{"detail":"bad key"}'));
    await expect(fetchPeople(scope, h.deps)).rejects.toThrow(/auth rejected/);
    expect(h.stored).toHaveLength(1);
  });
});
