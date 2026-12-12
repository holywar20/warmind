// The sign-in routes — seams D3 and D4 ( demo-architecture.html §02 ), TASK-5286.
//
//   GET /auth/login     → redirect to Google with state, nonce and PKCE
//   GET /auth/callback  → exchange, VALIDATE, bind or capture the row, set the
//                         session cookie, then canUseApp picks the landing page
//   GET /auth/logout    → clear the session cookie
//
// All three are public by name in PUBLIC_ROUTES ( ../auth/gate.ts ).
//
// THE SESSION COOKIE HOLDS A USER ID AND NOTHING ELSE. No flag, no email, no
// role. The gate reads the row on every request, so a flag flipped in SQL
// takes effect on the next reload with no logout — and a cached flag would
// silently break exactly that. test/signin.test.ts decodes the cookie and
// fails if it ever carries more than an id.

import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Db } from '../db.js';
import { canUseApp, loadGateUser, SESSION_COOKIE } from '../auth/gate.js';
import type { Checks, Oidc } from '../auth/oidc.js';
import { resolveUser } from '../auth/signin.js';

/** The short-lived, signed cookie carrying state / nonce / PKCE verifier between the two hops. */
export const CHECKS_COOKIE = 'warmind_oidc';
const CHECKS_MAX_AGE_S = 10 * 60;
const SESSION_MAX_AGE_S = 30 * 24 * 60 * 60;

export interface AuthRouteOptions {
  db: Db;
  oidc: Oidc;
  /** Mark cookies Secure. True whenever the redirect URI is https. */
  secureCookies: boolean;
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Warmind — ${title}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;color:#1b1f24}h1{font-size:1.4rem}</style>
</head><body><h1>${title}</h1>${body}</body></html>
`;
}

function failPage(reply: FastifyReply, status: number, title: string, why: string) {
  return reply
    .code(status)
    .header('cache-control', 'no-store')
    .type('text/html; charset=utf-8')
    .send(page(title, `<p>${why}</p><p><a href="/auth/login">Try signing in again</a></p>`));
}

function parseChecks(raw: string | null): Checks | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Checks>;
    return typeof v.state === 'string' && typeof v.nonce === 'string' && typeof v.verifier === 'string'
      ? { state: v.state, nonce: v.nonce, verifier: v.verifier }
      : null;
  } catch {
    return null;
  }
}

export function authRoutes(o: AuthRouteOptions) {
  const base = { httpOnly: true, sameSite: 'lax' as const, secure: o.secureCookies };

  return async (app: FastifyInstance) => {
    app.get('/auth/login', async (_req, reply) => {
      const { url, checks } = await o.oidc.begin();
      reply.setCookie(CHECKS_COOKIE, JSON.stringify(checks), {
        ...base,
        signed: true,
        path: '/auth',
        maxAge: CHECKS_MAX_AGE_S,
      });
      return reply.header('cache-control', 'no-store').redirect(url.href);
    });

    app.get('/auth/callback', async (req, reply) => {
      const raw = req.cookies[CHECKS_COOKIE];
      const unsigned = raw ? req.unsignCookie(raw) : null;
      const checks = unsigned?.valid ? parseChecks(unsigned.value) : null;
      // One use only, whatever happens next.
      reply.clearCookie(CHECKS_COOKIE, { ...base, path: '/auth' });

      if (!checks) {
        return failPage(reply, 400, 'Sign-in expired', 'That sign-in attempt is missing or has expired.');
      }

      const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
      let claims;
      try {
        claims = await o.oidc.finish(query, checks);
      } catch {
        // Bad signature, wrong issuer or audience, state or nonce mismatch,
        // expired token, refused code — all the same to the person, and none
        // of them gets a session.
        return failPage(reply, 400, 'Sign-in failed', 'Google’s answer could not be verified.');
      }

      const result = await resolveUser(o.db.write, claims);
      if (!result.ok) {
        return result.reason === 'email_unverified'
          ? failPage(reply, 403, 'Email not verified', 'Your Google account’s email address is not verified.')
          : failPage(
              reply,
              409,
              'Account already in use',
              'That email address belongs to a Warmind account bound to a different Google sign-in. Ask the person who runs Warmind.',
            );
      }

      reply.setCookie(SESSION_COOKIE, result.userId, {
        ...base,
        signed: true,
        path: '/',
        maxAge: SESSION_MAX_AGE_S,
      });

      const user = await loadGateUser(o.db, result.userId);
      return reply
        .header('cache-control', 'no-store')
        .redirect(user && canUseApp(user) ? '/legislators' : '/pending');
    });

    app.get('/auth/logout', async (_req, reply) => {
      reply.clearCookie(SESSION_COOKIE, { ...base, path: '/' });
      return reply
        .header('cache-control', 'no-store')
        .type('text/html; charset=utf-8')
        .send(page('Signed out', '<p><a href="/auth/login">Sign in again</a></p>'));
    });
  };
}
