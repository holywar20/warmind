// Test-only session forging ( TASK-5285 ). Sign-in does not exist yet, so a
// test that needs to get past the gate signs a cookie for a seeded row with the
// app's OWN signer — the same path a real session will take in step 7.

import type { FastifyInstance } from 'fastify';
import type { Db } from '../src/db.js';
import { SESSION_COOKIE } from '../src/auth/gate.js';

export const TEST_SESSION_SECRET = 'warmind-test-only-session-secret';

/** A Cookie header carrying a validly signed session for `userId`. */
export async function sessionCookie(app: FastifyInstance, userId: string): Promise<string> {
  await app.ready();
  return `${SESSION_COOKIE}=${encodeURIComponent(app.signCookie(userId))}`;
}

/** The id of a seeded, activated account ( 002 seeds one ). */
export async function activatedUserId(db: Db): Promise<string> {
  const [row] = await db.read<{ id: string }[]>`
    SELECT id::text AS id FROM app_user WHERE activated ORDER BY id LIMIT 1`;
  if (!row) throw new Error('no activated app_user — has migration 002 run?');
  return row.id;
}

/** The seeded system principal: never activated, never able to sign in. */
export async function systemUserId(db: Db): Promise<string> {
  const [row] = await db.read<{ id: string }[]>`
    SELECT id::text AS id FROM app_user WHERE email = 'system@warmind.invalid'`;
  if (!row) throw new Error('system principal not seeded — has migration 002 run?');
  return row.id;
}
