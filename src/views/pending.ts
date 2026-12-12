// /pending — what an account that has signed in but is not yet let in sees.
// Plain and honest: it says what is true and promises nothing about timing.
// Public by name in PUBLIC_ROUTES ( ../auth/gate.ts ). It renders the same
// fixed page for everybody, so it cannot leak anything about anybody.
//
// ONE EXCEPTION, and it is what makes "flip it in SQL, tell them to reload"
// work ( TASK-5286 ): if the session's row now passes canUseApp, a reload of
// this page goes straight to the app. The row is read fresh — the cookie holds
// an id and nothing else — so no logout is ever needed. Any failure to read it
// just renders the page.

import type { FastifyInstance } from 'fastify';
import type { Db } from '../db.js';
import { canUseApp, loadGateUser, sessionUserId } from '../auth/gate.js';

export const PENDING_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Warmind — waiting for access</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 4rem auto; padding: 0 1rem; color: #1b1f24; }
  h1 { font-size: 1.4rem; }
  .muted { color: #5b6470; }
</style>
</head>
<body>
<h1>You're signed in, but not let in yet.</h1>
<p>Warmind is open to a small group, and every account is turned on by hand.
Yours has been recorded and is waiting for someone to do that.</p>
<p>There is no set time for this. If you were expecting access, tell the person
who invited you. Once it is turned on, <a href="/">open the app</a> — there is
no need to sign in again.</p>
<p class="muted"><a href="/auth/logout">Sign out</a></p>
</body>
</html>
`;

export function pendingRoute(app: FastifyInstance, db?: Db): void {
  app.get('/pending', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const id = db ? sessionUserId(req) : null;
    if (db && id) {
      const user = await loadGateUser(db, id).catch(() => null);
      if (user && canUseApp(user)) return reply.redirect('/legislators');
    }
    return reply.type('text/html; charset=utf-8').send(PENDING_HTML);
  });
}
