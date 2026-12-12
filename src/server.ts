// `npm run dev`. Runs until killed — never start this from an authored
// command; agents verify HTTP with app.inject() instead.

import './env.js';
import { buildApp } from './app.js';
import { closeApi, connectApi } from './db.js';

const port = Number(process.env.PORT || 3000);
const db = connectApi();
const app = buildApp({ db, logger: { level: process.env.LOG_LEVEL || 'info' } });

const shutdown = async () => {
  await app.close();
  await closeApi(db);
  process.exit(0);
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

app.listen({ port, host: '127.0.0.1' }).then(
  (addr) => console.log(`warmind dev server on ${addr}`),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
