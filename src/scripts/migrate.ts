// `npm run migrate [-- --reset]` — the numbered-file migration runner.
//
// Reads sql/NNN_name.sql in numeric order and applies each file not yet
// recorded in `schema_migration`, one transaction per file: the file and its
// bookkeeping row land together or not at all. Re-running applies nothing.
//
// Connects with DATABASE_URL_ADMIN ( superuser — a later migration runs
// CREATE ROLE ). --reset drops the public schema and rebuilds from empty:
// DEV ONLY, it destroys data on purpose. Roles are cluster-wide and survive a
// reset, so any migration creating one must tolerate it already existing.
//
// An applied file whose bytes have since changed is an ERROR, not a warning:
// the database no longer matches the file that claims to describe it. Add a
// new numbered file instead, or --reset in dev.

import '../env.js';
import { APP_DIR, requireEnv } from '../env.js';
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import postgres from 'postgres';

const SQL_DIR = path.join(APP_DIR, 'sql');
const NAME = /^(\d+)_[\w.-]+\.sql$/;
const reset = process.argv.includes('--reset');

function fail(message: string, code = 1): never {
  console.error(`migrate: ${message}`);
  process.exit(code);
}

// ---------------------------------------------------------------- the files
const all = (await readdir(SQL_DIR)).filter((f) => f.endsWith('.sql'));
const stray = all.filter((f) => !NAME.test(f));
if (stray.length) fail(`unnumbered file( s ) in sql/: ${stray.join(', ')}. Name them NNN_name.sql.`, 2);

const num = (f: string) => Number(NAME.exec(f)![1]);
const files = all.sort((a, b) => num(a) - num(b) || a.localeCompare(b));
for (let i = 1; i < files.length; i++) {
  if (num(files[i]!) === num(files[i - 1]!)) {
    fail(`two files share number ${num(files[i]!)}: ${files[i - 1]} and ${files[i]}.`, 2);
  }
}

// ------------------------------------------------------------- the database
const sql = postgres(requireEnv('DATABASE_URL_ADMIN'), { max: 1, onnotice: () => {} });

try {
  if (reset) {
    console.log('migrate: --reset — dropping schema public and everything in it');
    await sql.unsafe(`
      DROP SCHEMA IF EXISTS public CASCADE;
      CREATE SCHEMA public AUTHORIZATION pg_database_owner;
      GRANT USAGE ON SCHEMA public TO PUBLIC;
    `).simple();
  }

  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS schema_migration (
      name       TEXT PRIMARY KEY,
      checksum   TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  const applied = new Map<string, string>();
  for (const r of await sql<{ name: string; checksum: string }[]>`SELECT name, checksum FROM schema_migration`) {
    applied.set(r.name, r.checksum);
  }

  let ran = 0;
  for (const file of files) {
    const text = await readFile(path.join(SQL_DIR, file), 'utf8');
    const checksum = createHash('sha256').update(text).digest('hex');

    const prior = applied.get(file);
    if (prior !== undefined) {
      if (prior !== checksum) {
        fail(`${file} was applied and has changed since. Add a new numbered file, or run with --reset ( dev only ).`);
      }
      continue;
    }

    process.stdout.write(`migrate: applying ${file} … `);
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe(text).simple();
        await tx`INSERT INTO schema_migration (name, checksum) VALUES (${file}, ${checksum})`;
      });
    } catch (err) {
      console.log('FAILED');
      const e = err as { message?: string; position?: string; detail?: string; hint?: string; where?: string };
      let where = '';
      if (e.position) {
        const line = text.slice(0, Number(e.position)).split('\n').length;
        where = ` ( ${file}:${line} )`;
      }
      fail(
        `${file} rolled back${where}: ${e.message ?? String(err)}` +
          (e.detail ? `\n  detail: ${e.detail}` : '') +
          (e.hint ? `\n  hint: ${e.hint}` : '') +
          (e.where ? `\n  where: ${e.where}` : ''),
      );
    }
    console.log('ok');
    ran++;
  }

  console.log(
    ran === 0
      ? `migrate: up to date — ${files.length} file( s ), nothing to apply`
      : `migrate: applied ${ran} of ${files.length} file( s )`,
  );
} finally {
  await sql.end({ timeout: 5 });
}
