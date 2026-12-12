// `npm run db -- "<sql>"` — the debug pipe. One SQL string in, the result
// printed as JSON. Connects with DATABASE_URL_DEBUG ( SELECT-only, created by
// migration 2.c ), so it survives the container being renamed and cannot write.

import '../env.js';
import { requireEnv } from '../env.js';
import postgres from 'postgres';

const sqlText = process.argv.slice(2).join(' ').trim();
if (!sqlText) {
  console.error('usage: npm run db -- "<one SQL statement>"');
  process.exit(2);
}

const sql = postgres(requireEnv('DATABASE_URL_DEBUG'), { max: 1, onnotice: () => {} });

try {
  const rows = await sql.unsafe(sqlText);
  console.log(JSON.stringify({ count: rows.count, command: rows.command, rows: [...rows] }, null, 2));
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
