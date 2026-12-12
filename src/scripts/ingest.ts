// `npm run ingest [-- --state MA] [--map-only]` — the manually fired cron.
//
// SCOPE IS CONFIGURATION ( connectors.md §1.4, 08 Dec ). With no state, the
// run covers every row of source_config WHERE enabled — adding a second
// enabled row makes the next run fetch both with no code change. `--state MA`
// ( or a bare `MA`, or `all` for no narrowing — the authored warmind-ingest
// command takes one positional ) narrows to ONE already-enabled state. It
// never enables one: against a configured-but-disabled row the run fetches
// nothing, says why, and exits 1. See ../scope.ts.
//
// Per scope, without --map-only: `fetch` over the network into raw_fetch,
// then — only if that fetch succeeded — `map` into the presented tables.
// With --map-only: `map` alone. NO NETWORK, NO CREDENTIAL.
//
// One scope failing does not stop the others; the exit code is 1 if any did.
// Each verb opens its own ingest_run row ( stage 'fetch' / 'map' ).

import '../env.js';
import { requireEnv } from '../env.js';
import postgres from 'postgres';
import { Secrets } from '../secrets.js';
import { closeAbandonedRuns, runIngest } from '../ingest.js';
import { REQUIRES } from '../connectors/openstates/fetch.js';
import { runMap } from '../connectors/openstates/map.js';
import { parseIngestArgs, readScopes, scopeLabel } from '../scope.js';

const USAGE = 'usage: npm run ingest -- [--state <XX> | <XX> | all] [--map-only]';

const parsed = parseIngestArgs(process.argv.slice(2));
if (typeof parsed === 'string') {
  console.error(`${parsed}\n${USAGE}`);
  process.exit(2);
}
const { state, mapOnly } = parsed;

const secrets = new Secrets(REQUIRES);
const sql = postgres(requireEnv('DATABASE_URL'), { max: 2, onnotice: () => {} });
const log = (l: string) => console.log(secrets.redact(l));

try {
  // Before any scope runs: close rows a killed earlier process left 'running'.
  // Only one ingest runs at a time locally, so this needs no locking.
  const abandoned = await closeAbandonedRuns(sql);
  if (abandoned) log(`ingest: closed ${abandoned} abandoned run( s ) left 'running' for over an hour — marked failed`);
  else log('ingest: no abandoned runs to close');

  const { scopes, refused } = await readScopes(sql, { state });
  log(
    `ingest: ${scopes.length} scope( s ) from source_config WHERE enabled` +
      (state ? ` · narrowed by --state ${state}` : '') +
      (scopes.length ? ` — ${scopes.map(scopeLabel).join(', ')}` : ''),
  );
  if (refused) {
    console.error(`ingest: ${refused}`);
    process.exitCode = 1;
  } else if (scopes.length === 0) {
    log('ingest: nothing is enabled in source_config — nothing to do.');
  }

  let failed = 0;
  for (const scope of scopes) {
    try {
      if (!mapOnly) {
        const fetched = await runIngest({ sql, scope, secrets });
        if (fetched.status !== 'ok') {
          console.error(`ingest: ${scopeLabel(scope)} · fetch failed — map skipped; its presented tables are untouched.`);
          failed++;
          continue;
        }
      }
      const mapped = await runMap(sql, { jurisdiction: scope.jurisdiction, log });
      if (mapped.status !== 'ok') failed++;
    } catch (err) {
      // A throw before a run row exists ( a missing credential ) — this scope
      // fails, the others still run.
      console.error(secrets.redact(`ingest: ${scopeLabel(scope)} · ${err instanceof Error ? err.message : String(err)}`));
      failed++;
    }
  }
  if (scopes.length) log(`ingest: ${scopes.length - failed} of ${scopes.length} scope( s ) ok`);
  if (failed) process.exitCode = 1;
} catch (err) {
  console.error(secrets.redact(`ingest: ${err instanceof Error ? err.message : String(err)}`));
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
