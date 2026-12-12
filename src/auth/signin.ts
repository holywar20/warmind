// Seam D4, the binding half — which app_user row a validated Google identity
// IS ( demo-architecture.html §02, steps 3 and 4 ), TASK-5286.
//
//   1. a row whose oauth_sub is this sub            → that row
//   2. none → a row with this VERIFIED email and no
//      oauth_sub yet ( pre-seeded by hand )          → bind it
//   3. still none → INSERT, flags left at their
//      column defaults                               → THE SIGNUP CAPTURE
//
// MATCH ON `sub`, NEVER ON EMAIL ALONE. A Workspace address can be reassigned;
// step 2 only binds a row nobody has signed in as yet ( oauth_sub IS NULL ), so
// a reissued address cannot inherit a row a previous person already bound.
//
// This file writes through the API WRITE pool, which by grant ( sql/004 ) may
// set email, oauth_sub, oauth_iss and last_login_at and NOTHING ELSE on
// app_user. It names no gate column and cannot: the flags are the defaults the
// schema gives a new row, and only a person in SQL ever changes them.

import type postgres from 'postgres';
import type { IdClaims } from './oidc.js';

export type SignInResult =
  | { ok: true; userId: string; created: boolean }
  | { ok: false; reason: 'email_unverified' | 'email_taken' };

const UNIQUE_VIOLATION = '23505';

export async function resolveUser(sql: postgres.Sql, c: IdClaims): Promise<SignInResult> {
  // 1 — the identity.
  const [bySub] = await sql<{ id: string }[]>`
    UPDATE app_user SET last_login_at = now()
    WHERE oauth_sub = ${c.sub}
    RETURNING id::text AS id`;
  if (bySub) return { ok: true, userId: bySub.id, created: false };

  // Steps 2 and 3 both key on the email, so it must be one Google vouches for.
  if (c.email_verified !== true || !c.email) return { ok: false, reason: 'email_unverified' };

  // 2 — bind a pre-seeded row, only if nobody has bound it.
  const [bound] = await sql<{ id: string }[]>`
    UPDATE app_user SET oauth_sub = ${c.sub}, oauth_iss = ${c.iss}, last_login_at = now()
    WHERE lower(email) = lower(${c.email}) AND oauth_sub IS NULL
    RETURNING id::text AS id`;
  if (bound) return { ok: true, userId: bound.id, created: false };

  // 3 — the capture.
  try {
    const [inserted] = await sql<{ id: string }[]>`
      INSERT INTO app_user (email, oauth_sub, oauth_iss, last_login_at)
      VALUES (${c.email}, ${c.sub}, ${c.iss}, now())
      ON CONFLICT (oauth_sub) DO NOTHING
      RETURNING id::text AS id`;
    if (inserted) return { ok: true, userId: inserted.id, created: true };
  } catch (err) {
    // The email is held by a row already bound to a DIFFERENT sub — the
    // reassigned-address case. Refuse rather than share the row.
    if ((err as { code?: string }).code === UNIQUE_VIOLATION) return { ok: false, reason: 'email_taken' };
    throw err;
  }

  // ON CONFLICT fired: a concurrent callback for the same sub inserted first.
  const [again] = await sql<{ id: string }[]>`SELECT id::text AS id FROM app_user WHERE oauth_sub = ${c.sub}`;
  if (again) return { ok: true, userId: again.id, created: false };
  throw new Error('sign-in: insert conflicted on oauth_sub but no row holds it');
}
