// connectors.md §1.2. The load-bearing test is the LAST one: it fails the moment
// anybody gives Secrets a reader. Do not "fix" it by loosening the assertion.

import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Secrets } from '../src/secrets.js';

const KEY = 'sk-live-7f3a9c1e-DO-NOT-LEAK';
const KEY2 = 'p@ss w/ odd+chars';
const env = { OPENSTATES_API_KEY: KEY, CENSUS_API_KEY: KEY2, EMPTY_KEY: '', PATH: '/usr/bin' };
const make = () => new Secrets(['OPENSTATES_API_KEY', 'CENSUS_API_KEY', 'EMPTY_KEY', 'MISSING_KEY'], env);

describe('Secrets.bind', () => {
  it('substitutes slots in nested objects and arrays, and clones', () => {
    const spec = {
      url: 'https://v3.openstates.org/people',
      query: { page: '1', keys: ['${CENSUS_API_KEY}', 'plain'] },
      headers: { 'X-API-Key': '${OPENSTATES_API_KEY}', Authorization: 'Bearer ${OPENSTATES_API_KEY}' },
      retries: 3,
    };
    const bound = make().bind(spec);
    expect(bound.headers['X-API-Key']).toBe(KEY);
    expect(bound.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(bound.query.keys).toEqual([KEY2, 'plain']);
    expect(bound.retries).toBe(3);
    expect(spec.headers['X-API-Key']).toBe('${OPENSTATES_API_KEY}'); // original untouched
    expect(bound.query).not.toBe(spec.query);
  });

  it('throws naming the key, never a value, for absent and empty names', () => {
    const s = make();
    for (const name of ['MISSING_KEY', 'EMPTY_KEY', 'NOT_REGISTERED']) {
      let msg = '';
      try {
        s.bind({ a: [{ b: `x-\${${name}}` }], k: '${OPENSTATES_API_KEY}' });
      } catch (e) {
        msg = String((e as Error).message);
      }
      expect(msg).toContain(name);
      expect(msg).not.toContain(KEY);
      expect(msg).not.toContain(KEY2);
    }
  });

  it('only holds the names it was given — PATH is not a secret', () => {
    expect(() => make().bind('${PATH}')).toThrow(/PATH/);
  });
});

describe('Secrets.preflight', () => {
  it('returns names absent or present-but-empty, and only those', () => {
    expect(make().preflight(['OPENSTATES_API_KEY', 'MISSING_KEY', 'EMPTY_KEY', 'CENSUS_API_KEY', 'NOT_REGISTERED'])).toEqual([
      'MISSING_KEY',
      'EMPTY_KEY',
      'NOT_REGISTERED',
    ]);
    expect(make().preflight(['OPENSTATES_API_KEY'])).toEqual([]);
  });
});

describe('Secrets.redact', () => {
  it('masks a loaded secret, raw and URL-encoded', () => {
    const s = make();
    expect(s.redact(`GET /people  X-API-Key: ${KEY}`)).toBe('GET /people  X-API-Key: ****');
    const url = `https://api.census.gov/data?key=${encodeURIComponent(KEY2)}&for=state:25`;
    const out = s.redact(url);
    expect(out).toBe('https://api.census.gov/data?key=****&for=state:25');
    expect(out).not.toContain(KEY2);
    expect(s.redact('nothing here')).toBe('nothing here');
  });
});

describe('Secrets has no reader', () => {
  it('no public member, serialisation or inspection returns a held value', () => {
    const s = make();
    const leaks = (x: unknown) => {
      const t = typeof x === 'string' ? x : JSON.stringify(x) ?? String(x);
      return t.includes(KEY) || t.includes(KEY2);
    };

    // Every public member, called with every argument we can think of short of
    // asking bind() to bind a slot ( which is its job ).
    const outputs: unknown[] = [
      s.preflight(['OPENSTATES_API_KEY', 'CENSUS_API_KEY', 'MISSING_KEY']),
      s.redact(`${KEY} ${KEY2}`),
      s.bind({ no: 'slots here', n: 1 }),
      s.toString(),
      String(s),
      `${s}`,
      JSON.stringify(s),
      inspect(s, { showHidden: true, depth: Infinity }),
      Object.keys(s),
      Object.getOwnPropertyNames(s),
      Object.getOwnPropertySymbols(s),
      { ...s },
      Object.entries(s),
    ];
    for (const o of outputs) expect(leaks(o)).toBe(false);

    // The surface itself: nothing beyond the three methods, toString and the
    // inspect hook. A new member means somebody re-read this file first.
    const proto = Object.getOwnPropertyNames(Secrets.prototype).sort();
    expect(proto).toEqual(['bind', 'constructor', 'preflight', 'redact', 'toString']);
    expect(Object.getOwnPropertyNames(s)).toEqual([]);
    expect('toJSON' in s).toBe(false);
    expect('get' in s).toBe(false);
    expect('values' in s).toBe(false);

    // Any zero-arg member someone sneaks onto the prototype is called here too.
    for (const name of proto) {
      if (name === 'constructor') continue;
      const fn = (s as unknown as Record<string, unknown>)[name];
      if (typeof fn === 'function' && fn.length === 0) expect(leaks(fn.call(s))).toBe(false);
    }
  });
});
