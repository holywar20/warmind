// The credential resolver — connectors.md §1.2. It BINDS values into request
// slots and never hands one back. There is deliberately no get(), no index
// signature, no `values` property and no toJSON: the absence of a reader is the
// whole design. Somebody will want to add one; the answer is no. The test in
// test/secrets.test.ts calls every public member and fails if any returns a value.
//
// Values are held in a module-private WeakMap, not on the instance — so
// JSON.stringify, Object.keys, spread and util.inspect have nothing to find.

import { inspect } from 'node:util';

const SLOT = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Instance → the values it holds. Unreachable from outside this module. */
const store = new WeakMap<Secrets, ReadonlyMap<string, string>>();

function held(s: Secrets): ReadonlyMap<string, string> {
  const m = store.get(s);
  if (!m) throw new Error('Secrets: instance was not constructed by this module');
  return m;
}

export class Secrets {
  /**
   * Hold exactly the NAMED credentials, read from `source` ( process.env by
   * default ). Only named entries become secrets — so redact() masks API keys,
   * not PATH or NODE_ENV. A name absent from `source` is held as absent and
   * surfaces through preflight().
   */
  constructor(names: readonly string[], source: Readonly<Record<string, string | undefined>> = process.env) {
    const m = new Map<string, string>();
    for (const name of names) {
      const v = source[name];
      if (v !== undefined) m.set(name, v);
    }
    store.set(this, m);
  }

  /**
   * Deep-clone `spec`, substituting every ${NAME} in every string inside plain
   * objects and arrays. Returns a request-ready structure. A name that is
   * absent or empty throws, naming the KEY and never the value.
   */
  bind<T>(spec: T): T {
    const m = held(this);
    const walk = (v: unknown): unknown => {
      if (typeof v === 'string') {
        return v.replace(SLOT, (_slot, name: string) => {
          const value = m.get(name);
          if (value === undefined) throw new Error(`Secrets.bind: \${${name}} is not set`);
          if (value === '') throw new Error(`Secrets.bind: \${${name}} is set but empty`);
          return value;
        });
      }
      if (Array.isArray(v)) return v.map(walk);
      if (v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
        const out: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v)) out[k] = walk(x);
        return out;
      }
      return v; // numbers, booleans, null, and non-plain objects pass through as-is
    };
    return walk(spec) as T;
  }

  /** Names absent or present-but-empty. Called at startup, before any fetch. */
  preflight(required: readonly string[]): string[] {
    const m = held(this);
    return required.filter((name) => !m.get(name));
  }

  /**
   * Replace any held secret value with ****, including its URL-encoded form —
   * Census-style keys ride in the query string. Wraps every logger and every
   * exception formatter. The last line of defence, not the first.
   */
  redact(text: string): string {
    const needles = new Set<string>();
    for (const v of held(this).values()) {
      if (!v) continue;
      needles.add(v);
      needles.add(encodeURIComponent(v));
    }
    // Longest first, so a secret that contains another is masked whole.
    let out = text;
    for (const n of [...needles].sort((a, b) => b.length - a.length)) out = out.split(n).join('****');
    return out;
  }

  /** Names only — what is held is nobody's business, and how many is enough. */
  toString(): string {
    return `Secrets(${held(this).size} held)`;
  }

  [inspect.custom](): string {
    return this.toString();
  }
}
