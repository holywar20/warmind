// The server-rendered pages ( TASK-5284, plan 191 step 4.c ).
//
//   GET /legislators?jurisdiction=MA&chamber=upper&q=smith   the roster
//   GET /assets/:file                                        css + the one small script
//
// THE GATE ( ../auth/gate.ts ) covers /legislators like everything else. The
// assets sit under /assets/*, which the gate already names as public; the
// files are served from app/public/ and only by an exact name in STATIC, so no
// path can be spelled out of that folder.
//
// THE PAGE IS A CLIENT OF THE API, not a second reader of the database. It
// asks /api/legislators and /api/ingest-runs through app.inject() — no socket —
// so the envelope's guarantees ( provenance on every record, a reason on every
// empty answer ) hold for the page exactly as they hold for the JSON.
//
// FILTERING HAPPENS HERE, over the unfiltered roster, so the page always knows
// the jurisdiction's total. That is what tells "filtered to nothing" apart from
// "ingested, and the source returned nothing" — the API answers `no_data` for
// both, and they are different facts.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Envelope } from '../envelope.js';
import type { Chamber, Legislator } from './legislators.js';
import { JURISDICTION } from './legislators.js';
import type { IngestRun } from './runs.js';
import { renderRoster, type RosterView } from '../views/roster.js';
import type { Viewer } from '../views/layout.js';
import { isDeveloper } from '../auth/gate.js';
import type { SourceConfig } from './sources.js';
import { renderSources } from '../views/sources.js';
import type { Subscription } from './subscriptions.js';
import { renderSubscriptions, scopeKey } from '../views/subscriptions.js';

/**
 * The page chrome's view of who is signed in, from the row the gate read THIS
 * request. The only place a template's flags come from. Cosmetic: the gate and
 * each route's own check are the boundary, not what a template shows.
 */
export function viewerOf(req: FastifyRequest): Viewer {
  const u = req.user;
  if (!u) throw new Error('page rendered without a signed-in user — the gate should have refused it');
  return { email: u.email, developer: isDeveloper(u) };
}

const PUBLIC_DIR = fileURLToPath(new URL('../../public/', import.meta.url));
const STATIC: Record<string, string> = {
  'warmind.css': 'text/css; charset=utf-8',
  'roster.js': 'text/javascript; charset=utf-8',
};

const DEFAULT_JURISDICTION = 'MA';
const MAX_Q = 80;

/** `root` is the whole app, so the page can inject into /api. */
export function pageRoutes(root: FastifyInstance) {
  return async (app: FastifyInstance) => {
    // The caller's own cookie rides along, so the API's gate judges the same
    // session the page's gate already let in — the page grants nothing extra.
    async function api<T>(url: string, cookie: string | undefined): Promise<Envelope<T>> {
      const res = await root.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
      if (res.statusCode !== 200) throw new Error(`${url} answered ${res.statusCode}: ${res.body}`);
      return res.json() as Envelope<T>;
    }

    app.get<{ Querystring: { jurisdiction?: string; chamber?: string; q?: string } }>(
      '/legislators',
      async (req, reply) => {
        const jurisdiction = (req.query.jurisdiction || DEFAULT_JURISDICTION).toUpperCase();
        if (!JURISDICTION.test(jurisdiction)) {
          return reply.code(400).type('text/plain').send('jurisdiction must be a two-letter postal code');
        }
        const chamberRaw = req.query.chamber ?? '';
        if (chamberRaw !== '' && chamberRaw !== 'upper' && chamberRaw !== 'lower') {
          return reply.code(400).type('text/plain').send('chamber must be `upper` or `lower`');
        }
        const chamber = (chamberRaw || null) as Chamber | null;
        const q = (req.query.q ?? '').trim().slice(0, MAX_Q);

        const [roster, runs] = await Promise.all([
          api<Legislator>(`/api/legislators?jurisdiction=${jurisdiction}`, req.headers.cookie),
          api<IngestRun>(`/api/ingest-runs?jurisdiction=${jurisdiction}&limit=50`, req.headers.cookie),
        ]);

        const needle = q.toLowerCase();
        const rows = roster.data.filter(
          (r) => (!chamber || r.chamber === chamber) && (!needle || r.name.toLowerCase().includes(needle)),
        );

        const view: RosterView = {
          jurisdiction,
          filters: { chamber, q },
          rows,
          empty: roster.reason ?? (rows.length === 0 ? 'filtered' : null),
          total: roster.data.length,
          runs: runs.data,
          viewer: viewerOf(req),
        };
        return reply.type('text/html; charset=utf-8').send(renderRoster(view));
      },
    );

    // ---- /sources: click-to-enable, developer only ( TASK-5289 ). The page is
    // a client of /api/sources, which makes its own developer check; this one
    // only spares a non-developer a page full of buttons that would 403.
    // A plain form posts urlencoded; parse that here, in this plugin only.
    app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    });

    app.get('/sources', async (req, reply) => {
      const viewer = viewerOf(req);
      if (!viewer.developer) return reply.code(403).type('text/plain').send('Sources are a developer surface.');
      const sources = await api<SourceConfig>('/api/sources', req.headers.cookie);
      return reply.type('text/html; charset=utf-8').send(renderSources({ rows: sources.data, viewer }));
    });

    app.post<{ Params: { connector: string; jurisdiction: string }; Body: { enabled?: string } | null }>(
      '/sources/:connector/:jurisdiction',
      async (req, reply) => {
        if (!viewerOf(req).developer) return reply.code(403).type('text/plain').send('Sources are a developer surface.');
        const { connector, jurisdiction } = req.params;
        const res = await root.inject({
          method: 'POST',
          url: `/api/sources/${encodeURIComponent(connector)}/${encodeURIComponent(jurisdiction)}`,
          headers: req.headers.cookie ? { cookie: req.headers.cookie } : {},
          payload: { enabled: req.body?.enabled },
        });
        if (res.statusCode !== 200) return reply.code(res.statusCode).type('text/plain').send(res.body);
        return reply.redirect('/sources', 303);
      },
    );

    // ---- /subscriptions: the user's two slots ( TASK-5290 ). A client of
    // /api/subscriptions like every other page; claim and cancel are plain
    // forms that forward to the API and redirect back, or re-render the page
    // with the API's own refusal ( the cap, a duplicate, an unconfigured state ).
    async function subscriptionsPage(req: FastifyRequest, notice: string | null) {
      const cookie = req.headers.cookie;
      const subs = await api<Subscription>('/api/subscriptions', cookie);
      const scopes = [...new Map(subs.data.map((s) => [scopeKey(s.connector, s.jurisdiction), s])).values()];
      const runs = Object.fromEntries(
        await Promise.all(
          scopes.map(async (s) => {
            const r = await api<IngestRun>(
              `/api/ingest-runs?connector=${encodeURIComponent(s.connector)}&jurisdiction=${s.jurisdiction}&limit=20`,
              cookie,
            );
            return [scopeKey(s.connector, s.jurisdiction), r.data] as const;
          }),
        ),
      );
      return renderSubscriptions({ subs: subs.data, runs, notice, viewer: viewerOf(req) });
    }

    /** The API's refusal, in the words it already chose. */
    function refusal(body: string): string {
      try {
        const j = JSON.parse(body) as { message?: string; error?: string };
        return j.message ?? j.error ?? body;
      } catch {
        return body;
      }
    }

    app.get('/subscriptions', async (req, reply) =>
      reply.type('text/html; charset=utf-8').send(await subscriptionsPage(req, null)),
    );

    app.post<{ Body: { jurisdiction?: string; endpoint?: string } | null }>('/subscriptions', async (req, reply) => {
      const res = await root.inject({
        method: 'POST',
        url: '/api/subscriptions',
        headers: req.headers.cookie ? { cookie: req.headers.cookie } : {},
        payload: { jurisdiction: (req.body?.jurisdiction ?? '').trim(), endpoint: req.body?.endpoint },
      });
      if (res.statusCode === 201) return reply.redirect('/subscriptions', 303);
      if (res.statusCode === 401 || res.statusCode === 403) return reply.code(res.statusCode).type('text/plain').send(res.body);
      return reply
        .code(res.statusCode)
        .type('text/html; charset=utf-8')
        .send(await subscriptionsPage(req, refusal(res.body)));
    });

    app.post<{ Params: { id: string } }>('/subscriptions/:id/cancel', async (req, reply) => {
      const res = await root.inject({
        method: 'DELETE',
        url: `/api/subscriptions/${encodeURIComponent(req.params.id)}`,
        headers: req.headers.cookie ? { cookie: req.headers.cookie } : {},
      });
      if (res.statusCode === 200) return reply.redirect('/subscriptions', 303);
      if (res.statusCode === 401 || res.statusCode === 403) return reply.code(res.statusCode).type('text/plain').send(res.body);
      return reply
        .code(res.statusCode)
        .type('text/html; charset=utf-8')
        .send(await subscriptionsPage(req, refusal(res.body)));
    });

    // Exactly the pattern PUBLIC_ROUTES names; any other spelling would be gated.
    app.get<{ Params: { '*': string } }>('/assets/*', async (req, reply) => {
      const file = req.params['*'];
      const type = Object.hasOwn(STATIC, file) ? STATIC[file] : undefined;
      if (!type) return reply.code(404).type('text/plain').send('not found');
      const body = await readFile(PUBLIC_DIR + file);
      return reply.type(type).send(body);
    });
  };
}
