// The /api routes. Every handler returns an Envelope ( ./envelope.ts ); the
// preSerialization hook below refuses to send a 2xx that is not one, so a
// handler that forgets provenance or an empty-reason fails loudly in a test
// instead of quietly in the UI. The hook is registered BEFORE the route
// plugins, so every one of them inherits it.
//
// Reads go through db.read ( warmind_api_read ); writes through db.write
// ( warmind_api_write ). Click-to-enable is routes/sources.ts, on db.write.
//
//   routes/legislators.ts    GET /legislators, GET /legislators/:id
//   routes/runs.ts           GET /ingest-runs
//   routes/subscriptions.ts  GET, POST /subscriptions, DELETE /subscriptions/:id
//   routes/sources.ts        GET /sources, POST /sources/:connector/:jurisdiction ( developer )

import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { Db } from './db.js';
import { isEnvelope } from './envelope.js';
import { legislatorRoutes } from './routes/legislators.js';
import { runRoutes } from './routes/runs.js';
import { subscriptionRoutes } from './routes/subscriptions.js';
import { sourceRoutes } from './routes/sources.js';

export { whyEmptyForJurisdiction } from './routes/legislators.js';

export function apiRoutes(db: Db): FastifyPluginAsync {
  return async (api: FastifyInstance) => {
    api.addHook('preSerialization', async (_req, reply, payload) => {
      if (reply.statusCode < 400 && !isEnvelope(payload)) {
        throw new Error(`handler for ${_req.url} returned something that is not an Envelope`);
      }
      return payload;
    });

    await api.register(legislatorRoutes(db));
    await api.register(runRoutes(db));
    await api.register(subscriptionRoutes(db));
    await api.register(sourceRoutes(db));
  };
}
