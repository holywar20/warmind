// Loads `.env` from the app directory if it exists, using Node 22's built-in
// loader — no dotenv dependency. A missing file is not an error here: each
// entry point asks for the names it needs and fails naming the one absent.

import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

try {
  process.loadEnvFile(path.join(APP_DIR, '.env'));
} catch {
  // No .env — fall through to whatever the process environment already holds.
}

/** Read one required variable, failing loudly with its name ( never its value ). */
export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    throw new Error(`${name} is not set. Add it to warmind/app/.env — env.example lists every name.`);
  }
  return v;
}
