// THE GATE — seam D4 ( demo-architecture.html ), TASK-5285, plan 191 step 5.a.
//
// DEFAULT-DENY. One onRequest hook on the ROOT app, so it runs for every route
// registered anywhere, including routes added later by somebody who never read
// this file. A route is public ONLY if its registered pattern is named in
// PUBLIC_ROUTES below. Nothing opts IN to protection; things opt OUT by name.
// A forgotten route is therefore locked, and the canary in test/gate.test.ts
// is what proves it.
//
// The match is on request.routeOptions.url — the PATTERN the router actually
// chose — never on the raw URL string, so `/health?x`, `/health/` or an
// encoded path cannot be spelled into the allowlist. An unmatched URL ( a 404 )
// has no pattern and is refused like anything else.
//
// The session is a signed cookie holding a user id and NOTHING else. The flags
// are read from the row on EVERY request — never cached in the cookie — so
// flipping the column in SQL takes effect on the next reload, both ways.
//
// RULED 07 Dec: canUseApp reads ONE field. Not disabled_at, not role, not
// anything else. A second condition is a design decision for Bryan — write a
// note and leave the function alone.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db.js';

export interface GateUser {
  id: string;
  email: string;
  activated: boolean;
  developer: boolean;
}

/** May this account use the app at all. ONE field. See the ruling above. */
export const canUseApp = (u: Pick<GateUser, 'activated'>): boolean => u.activated === true;

/** May this account use the developer surfaces ( click-to-enable ). */
export const isDeveloper = (u: Pick<GateUser, 'activated' | 'developer'>): boolean =>
  canUseApp(u) && u.developer === true;

export const SESSION_COOKIE = 'warmind_session';

/**
 * The complete list of routes a request may reach without an activated
 * session. Registered route PATTERNS, exactly as passed to app.get(). Short on
 * purpose: adding a line here makes a route public, so it is a review item.
 */
export const PUBLIC_ROUTES: ReadonlySet<string> = new Set([
  '/health',
  '/auth/login',
  '/auth/callback',
  '/auth/logout',
  '/pending',
  '/assets/*', // static assets, when a static plugin lands
]);

declare module 'fastify' {
  interface FastifyRequest {
    /** The signed-in user, loaded fresh this request. Null on public routes with no session. */
    user: GateUser | null;
  }
}

/** Read the session cookie's user id, or null if absent, unsigned, tampered or malformed. */
//
// Parses the header itself through the instance decorators rather than reading
// req.cookies: @fastify/cookie fills req.cookies in its OWN onRequest hook, and
// this gate must not depend on which hook happens to run first.
export function sessionUserId(req: FastifyRequest): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  const raw = req.server.parseCookie(header)[SESSION_COOKIE];
  if (!raw) return null;
  const r = req.server.unsignCookie(raw);
  if (!r.valid || r.value === null) return null;
  return /^[1-9]\d{0,18}$/.test(r.value) ? r.value : null;
}

/** The row the gate decides on, read fresh. Exported for the sign-in callback and /pending. */
export async function loadGateUser(db: Db, id: string): Promise<GateUser | null> {
  const [row] = await db.read<GateUser[]>`
    SELECT id::text AS id, email, activated, developer FROM app_user WHERE id = ${id}`;
  return row ?? null;
}

function refuse(reply: FastifyReply, status: 401 | 403, error: string) {
  return reply.code(status).header('cache-control', 'no-store').send({ error });
}

/**
 * Install the gate on the ROOT instance. Must be called before any route is
 * registered, and on the root — a hook added inside a plugin is encapsulated
 * and would not reach sibling plugins. With no db, every non-public route is
 * refused: no database means nobody can be shown to be activated.
 */
export function installGate(app: FastifyInstance, db: Db | undefined): void {
  app.decorateRequest('user', null);

  app.addHook('onRequest', async (req, reply) => {
    const pattern = req.routeOptions.url;
    const isPublic = pattern !== undefined && PUBLIC_ROUTES.has(pattern);

    // Public routes are served without touching the database, so /health
    // answers even when Postgres is down.
    if (isPublic) return;

    const id = sessionUserId(req);
    const user = id && db ? await loadGateUser(db, id) : null;
    req.user = user;

    // A browser navigating gets somewhere useful instead of a JSON body. The
    // DECISION is identical either way; only the shape of the refusal differs.
    const browser = req.method === 'GET' && /text\/html/.test(req.headers.accept ?? '');

    if (!user) {
      if (browser) return reply.header('cache-control', 'no-store').redirect('/auth/login');
      return refuse(reply, 401, 'not_signed_in');
    }
    if (!canUseApp(user)) {
      if (browser) return reply.header('cache-control', 'no-store').redirect('/pending');
      return refuse(reply, 403, 'pending');
    }
  });
}
