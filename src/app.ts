// The Fastify app, built but never listened on here. Tests drive it through
// app.inject() — no socket, no port — and src/server.ts is the only listener.
//
// `db` is optional so /health answers with no database at all. With it, the
// /api routes are registered, reading through the read-only role ( ./db.ts ).
//
// THE GATE ( ./auth/gate.ts ) is installed on the root instance BEFORE any
// route, so every route — including ones added later, anywhere — is refused
// unless it is named in PUBLIC_ROUTES. Do not register routes above it.

import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import cookie from '@fastify/cookie';
import type { Db } from './db.js';
import { requireEnv } from './env.js';
import { apiRoutes } from './api.js';
import { pageRoutes } from './routes/pages.js';
import { installGate } from './auth/gate.js';
import { pendingRoute } from './views/pending.js';
import { authRoutes } from './routes/auth.js';
import { googleFromEnv, type Oidc } from './auth/oidc.js';

export interface AppOptions {
  db?: Db;
  /** Signs the session cookie. Defaults to SESSION_SECRET when a db is given. */
  sessionSecret?: string;
  /** The OIDC client. Defaults to Google from GOOGLE_* in .env, read on first sign-in. Tests stub it. */
  oidc?: Oidc;
  /** Mark auth cookies Secure. Defaults to true when GOOGLE_REDIRECT_URI is https. */
  secureCookies?: boolean;
  /**
   * Fastify's built-in pino logger. Off by default, which is what tests want;
   * src/server.ts passes a real one. Cookie and Authorization headers are
   * redacted whatever is passed here.
   */
  logger?: FastifyServerOptions['logger'];
}

/** Never printed, whatever a serializer or a log call happens to include. */
const REDACT = [
  'req.headers.cookie',
  'req.headers.authorization',
  'headers.cookie',
  'headers.authorization',
];

function loggerConfig(logger: AppOptions['logger']): FastifyServerOptions['logger'] {
  if (!logger) return false;
  const base = logger === true ? {} : logger;
  return { ...base, redact: { paths: REDACT, censor: '[redacted]' } };
}

export function buildApp(opts: AppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: loggerConfig(opts.logger) });

  // A 5xx is logged in full and answered with nothing internal: no Postgres
  // text, no stack. A 4xx is rethrown to Fastify's default handler, so its
  // body is exactly what it was before this handler existed.
  app.setErrorHandler((err, req, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status < 500) throw err;
    req.log.error({ err }, 'request failed');
    return reply.code(status).send({ error: 'internal', requestId: req.id });
  });

  // With no db nobody can be signed in, so an unconfigured secret is harmless
  // there; with one, a missing secret fails loudly rather than signing with ''.
  const secret = opts.sessionSecret ?? (opts.db ? requireEnv('SESSION_SECRET') : 'no-db-no-sessions');
  app.register(cookie, { secret });

  installGate(app, opts.db);

  app.get('/health', async () => ({ ok: true }));
  pendingRoute(app, opts.db);

  if (opts.db) {
    app.register(
      authRoutes({
        db: opts.db,
        oidc: opts.oidc ?? googleFromEnv(),
        secureCookies: opts.secureCookies ?? (process.env.GOOGLE_REDIRECT_URI ?? '').startsWith('https:'),
      }),
    );
    // Behind the gate: a signed-in, let-in browser lands on the roster.
    app.get('/', async (_req, reply) => reply.redirect('/legislators'));
    app.register(apiRoutes(opts.db), { prefix: '/api' });
    // Server-rendered pages read the API above through app.inject().
    app.register(pageRoutes(app));
  }

  return app;
}
