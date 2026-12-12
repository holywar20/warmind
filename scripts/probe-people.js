// Step zero, second pass. The first run lost the /people shape to the
// per_page cap (max is 50, discovered the hard way). /people is the endpoint
// the first subscription ships against, so its field shape cannot stay a guess.
//
// Same secret discipline as probe-openstates.js: key sent as a header, never
// printed, never saved. Raw body captured before parsing.

const fs = require('fs');
const path = require('path');

const APP_DIR = path.resolve(__dirname, '..');
const OUT_DIR = path.join(APP_DIR, 'probe-out');
const BASE = 'https://v3.openstates.org';
const MA = 'ocd-jurisdiction/country:us/state:ma/government';

function readEnv(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 1) continue;
    let v = t.slice(eq + 1).trim();
    if (v.length > 1 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) {
      v = v.slice(1, -1);
    }
    out[t.slice(0, eq).trim()] = v;
  }
  return out;
}

// Full detail for one record, so every field name and its emptiness convention
// is visible. Values are truncated, not typed away -- "" versus null matters
// to the mapper and a type summary would hide it.
function detail(v, depth = 0) {
  if (v === null) return null;
  if (Array.isArray(v)) {
    if (v.length === 0) return '[] empty array';
    return depth >= 3 ? `array(${v.length})` : v.slice(0, 2).map((x) => detail(x, depth + 1));
  }
  if (typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) o[k] = detail(v[k], depth + 1);
    return o;
  }
  if (typeof v === 'string') return v === '' ? '"" EMPTY STRING' : v.slice(0, 80);
  return v;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const env = readEnv(path.join(APP_DIR, '.env'));
  const key = env.OPENSTATES_API_KEY;
  if (!key) {
    console.log('OPENSTATES_API_KEY absent.');
    process.exit(1);
  }

  const url = `${BASE}/people?jurisdiction=${encodeURIComponent(MA)}&per_page=50`;
  console.log(`GET ${url}`);

  let res;
  try {
    res = await fetch(url, { headers: { 'X-API-KEY': key, accept: 'application/json' } });
  } catch (e) {
    console.log(`TRANSPORT FAILURE: ${e.message}`);
    process.exit(1);
  }

  console.log(`status ${res.status} ${res.statusText}`);
  const text = await res.text();
  const file = path.join(OUT_DIR, '4-people-ma.json');
  fs.writeFileSync(file, text, 'utf8');
  console.log(`raw body -> ${file} (${text.length} bytes)`);

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    console.log(text.slice(0, 400));
    process.exit(1);
  }

  console.log('\npagination:', JSON.stringify(body.pagination));

  const rows = body.results || [];
  console.log(`results: ${rows.length}`);

  if (rows[0]) {
    console.log('\n--- record 0, in full -------------------------------------');
    console.log(JSON.stringify(detail(rows[0]), null, 2));
  }

  // Which fields are present across the whole page, and which are sometimes
  // empty. This is what decides NOT NULL in our own schema -- a field present
  // on record 0 and missing on record 30 is not a required column.
  const seen = new Map();
  for (const r of rows) {
    for (const k of Object.keys(r)) {
      const s = seen.get(k) || { present: 0, empty: 0 };
      s.present += 1;
      const v = r[k];
      if (v === null || v === '' || (Array.isArray(v) && v.length === 0)) s.empty += 1;
      seen.set(k, s);
    }
  }
  console.log('\n--- field coverage across the page -----------------------');
  console.log(`(${rows.length} records)`);
  for (const [k, s] of [...seen.entries()].sort()) {
    const flag = s.present < rows.length ? '  <-- NOT ON EVERY RECORD' : '';
    console.log(`  ${k.padEnd(24)} present ${String(s.present).padStart(3)}  empty ${String(s.empty).padStart(3)}${flag}`);
  }

  console.log('\ndone.');
}

main().catch((e) => {
  console.log(`UNHANDLED: ${e.message}`);
  process.exit(1);
});
