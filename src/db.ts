// The API's two database pools — seam D8 ( demo-architecture.html ).
//
//   read   warmind_api_read   SELECT only. Every GET handler reads through it.
//   write  warmind_api_write  subscription and click-to-enable writes, and the
//                             sign-in columns of app_user. Nothing else.
//
// Neither role can write the gate column of app_user: that is a GRANT
// ( sql/004 ), so a bug in a handler cannot raise the gate. Both carry a statement timeout,
// held by the role in 004 and sent again here per connection.
//
// The API never connects as warmind_app ( the ingest runtime ) or the
// superuser. Collapsing these pools into one would silently remove the gate's
// strongest property — test/api-roles.test.ts is what notices.

import postgres from 'postgres';
import { requireEnv } from './env.js';

export const API_READ_ROLE = 'warmind_api_read';
export const API_WRITE_ROLE = 'warmind_api_write';
export const STATEMENT_TIMEOUT_MS = 5_000;

export interface Db {
  read: postgres.Sql;
  write: postgres.Sql;
}

/**
 * The URL for one API role. An explicit variable wins. Without one, DEV ONLY,
 * DATABASE_URL is reused with its user swapped for the role — every dev role
 * shares the container password ( 002, 004 ). Production must set both
 * variables; the role-identity test fails loudly if a URL lands on the wrong user.
 */
function urlFor(variable: string, role: string): string {
  const explicit = process.env[variable];
  if (explicit) return explicit;
  const u = new URL(requireEnv('DATABASE_URL'));
  u.username = role;
  return u.toString();
}

export function connectApi(max = 5): Db {
  const options = {
    max,
    onnotice: () => {},
    connection: {
      application_name: 'warmind-api',
      statement_timeout: STATEMENT_TIMEOUT_MS,
    },
  };
  return {
    read: postgres(urlFor('DATABASE_URL_API_READ', API_READ_ROLE), options),
    write: postgres(urlFor('DATABASE_URL_API_WRITE', API_WRITE_ROLE), options),
  };
}

export async function closeApi(db: Db): Promise<void> {
  await Promise.all([db.read.end({ timeout: 5 }), db.write.end({ timeout: 5 })]);
}
