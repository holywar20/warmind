// Step zero (task:5278). Turns OpenStates assumptions into facts.
//
// Reads OPENSTATES_API_KEY out of ../.env by hand -- there is no package.json
// yet, so there is no dotenv, and `node` is invoked with no flags.
//
// SECRET DISCIPLINE: the key is sent as a header and is never printed, never
// written to a saved file, and never included in an error message. Response
// headers are echoed with anything cookie/auth/key-shaped redacted.
//
// Every raw response body is written to probe-out/ unparsed, which is the same
// discipline raw_fetch enforces at runtime: capture first, interpret second.

const fs = require('fs');
const path = require('path');

const APP_DIR = path.resolve(__dirname, '..');
const ENV_PATH = path.join(APP_DIR, '.env');
const OUT_DIR = path.join(APP_DIR, 'probe-out');
const BASE = 'https://v3.openstates.org';
const MA = 'ocd-jurisdiction/country:us/state:ma/government';

// --- env ---------------------------------------------------------------------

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

// --- shape -------------------------------------------------------------------

// Describes structure, not content. Scalars collapse to their type plus a
// short sample; arrays collapse to length plus the shape of element 0, so a
// 50-item page prints as one item.
function shape(v, depth = 0) {
  if (v === null) return 'null';
  if (Array.isArray(v)) {
    if (v.length === 0) return 'array(0)';
    if (depth >= 4) return `array(${v.length})`;
    return { [`array(${v.length}) of`]: shape(v[0], depth + 1) };
  }
  if (typeof v === 'object') {
    if (depth >= 4) return `object(${Object.keys(v).length} keys)`;
    const o = {};
    for (const k of Object.keys(v)) o[k] = shape(v[k], depth + 1);
    return o;
  }
  if (typeof v === 'string') {
    const s = v.length > 60 ? `${v.slice(0, 60)}...` : v;
    return `string "${s}"`;
  }
  return `${typeof v} ${v}`;
}

function safeHeaders(h) {
  const out = {};
  for (const [k, v] of h.entries()) {
    out[k] = /cookie|authorization|api-?key|token|secret/i.test(k) ? '[redacted]' : v;
  }
  return out;
}

// --- one call ----------------------------------------------------------------

async function probe(label, url, key) {
  console.log('\n' + '='.repeat(72));
  console.log(`${label}`);
  console.log(`GET ${url}`);
  console.log('='.repeat(72));

  let res;
  try {
    res = await fetch(url, {
      headers: { 'X-API-KEY': key, accept: 'application/json' },
    });
  } catch (e) {
    // Transport failure. Message only -- an error object can carry the request
    // headers, and those hold the key.
    console.log(`TRANSPORT FAILURE: ${e.message}`);
    return null;
  }

  console.log(`status ${res.status} ${res.statusText}`);
  console.log('headers:', JSON.stringify(safeHeaders(res.headers), null, 2));

  const text = await res.text();

  const file = path.join(OUT_DIR, `${label.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.json`);
  fs.writeFileSync(file, text, 'utf8');
  console.log(`raw body -> ${file} (${text.length} bytes)`);

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    console.log('BODY IS NOT JSON. First 400 chars:');
    console.log(text.slice(0, 400));
    return null;
  }

  console.log('shape:');
  console.log(JSON.stringify(shape(body), null, 2));
  return body;
}

// --- main --------------------------------------------------------------------

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  if (!fs.existsSync(ENV_PATH)) {
    console.log(`No .env at ${ENV_PATH}`);
    process.exit(1);
  }

  const env = readEnv(ENV_PATH);
  const key = env.OPENSTATES_API_KEY;

  // Report presence, never the value or its length.
  console.log('.env read from', ENV_PATH);
  for (const name of [
    'OPENSTATES_API_KEY',
    'DATABASE_URL',
    'DATABASE_URL_ADMIN',
    'DATABASE_URL_DEBUG',
    'SESSION_SECRET',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'GOOGLE_REDIRECT_URI',
  ]) {
    console.log(`  ${name.padEnd(22)} ${env[name] ? 'present' : 'ABSENT'}`);
  }

  if (!key) {
    console.log('\nOPENSTATES_API_KEY is absent. Nothing to probe.');
    process.exit(1);
  }

  // 1. Every state's OCD jurisdiction id. Confirms the MA id we guessed and
  //    supplies the whole set source_config will need for other states.
  await probe(
    '1 jurisdictions',
    `${BASE}/jurisdictions?classification=state&per_page=52`,
    key,
  );

  // 2. People for MA, asking for 100. If the cap is lower, the response or the
  //    error tells us what it is -- which is the thing we could not look up.
  await probe(
    '2 people MA per-page-100',
    `${BASE}/people?jurisdiction=${encodeURIComponent(MA)}&per_page=100`,
    key,
  );

  // 3. Bills for MA at per_page=1, to read the pagination envelope cheaply.
  await probe(
    '3 bills MA pagination',
    `${BASE}/bills?jurisdiction=${encodeURIComponent(MA)}&per_page=1`,
    key,
  );

  console.log('\ndone.');
}

main().catch((e) => {
  console.log(`UNHANDLED: ${e.message}`);
  process.exit(1);
});
