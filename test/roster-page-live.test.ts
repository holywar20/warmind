// The roster page ( TASK-5284, plan 191 step 4.c ) against REAL MA data, parsed
// as a DOM. Needs db-up, warmind-migrate and `warmind-ingest MA`; run by
// `npm run test:live`, never by `npm run test`.
//
// The page through app.inject(), its rows counted against the API's records
// and its provenance cells counted against its rows. A template that
// attributed only the first row looks fine in a screenshot and fails here.
//
// The data-free half — refusals, assets, the signed-in chrome, the empty states
// that need no ingest, and every pure render — is in roster-page.test.ts
// ( task:5395 ).

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import '../src/env.js';
import { buildApp } from '../src/app.js';
import { closeApi, connectApi, type Db } from '../src/db.js';
import type { Envelope } from '../src/envelope.js';
import type { Legislator } from '../src/routes/legislators.js';
import type { IngestRun } from '../src/routes/runs.js';
import { activatedUserId, sessionCookie, TEST_SESSION_SECRET } from './session.js';

const dom = (html: string) => new JSDOM(html).window.document;
// CSS.escape is a browser global; jsdom's window has it, node does not.
const CSS = new JSDOM('').window.CSS as unknown as { escape(s: string): string };

describe('GET /legislators — real MA data', () => {
  let db: Db;
  let userId: string;

  beforeAll(async () => {
    db = connectApi(1);
    userId = await activatedUserId(db);
  });

  afterAll(async () => {
    if (db) await closeApi(db);
  });

  async function get(url: string) {
    const app = buildApp({ db, sessionSecret: TEST_SESSION_SECRET });
    try {
      return await app.inject({ method: 'GET', url, headers: { cookie: await sessionCookie(app, userId) } });
    } finally {
      await app.close();
    }
  }

  it('renders one row per record, and one visible source attribution per row', async () => {
    const api = (await get('/api/legislators?jurisdiction=MA')).json() as Envelope<Legislator>;
    expect(api.data.length).toBeGreaterThan(0);

    const res = await get('/legislators');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    const doc = dom(res.body);

    const rows = [...doc.querySelectorAll('table.roster tbody tr.leg')];
    expect(rows).toHaveLength(api.data.length);
    expect(doc.querySelectorAll('.prov')).toHaveLength(rows.length);

    // Every row carries ITS OWN provenance, in its own cell, as visible text.
    const byId = new Map(api.data.map((r) => [r.id, r]));
    for (const tr of rows) {
      const rec = byId.get(tr.getAttribute('data-id')!)!;
      expect(rec).toBeDefined();
      const prov = tr.querySelectorAll('td.prov');
      expect(prov).toHaveLength(1);
      const cell = prov[0]!;
      expect(cell.querySelector('a')!.getAttribute('href')).toBe(rec.provenance.source_url);
      expect(cell.textContent).toContain('v3.openstates.org');
      const page = new URL(rec.provenance.source_url).searchParams.get('page');
      if (page) expect(cell.textContent).toContain(`page ${page}`); // which page of the capture, visibly
      expect(cell.textContent).toContain(rec.provenance.fetched_at.slice(0, 10));
      expect(cell.textContent).toContain(`run ${rec.provenance.ingest_run}`);
      expect(tr.textContent).toContain(rec.name);
      if (rec.district) expect(tr.textContent).toContain(rec.district);
    }
    expect(doc.querySelector('[data-empty]')).toBeNull();
  });

  it('shows the last map run — when, how many, and what was dropped and nulled, by reason', async () => {
    const runs = (await get('/api/ingest-runs?jurisdiction=MA')).json() as Envelope<IngestRun>;
    const map = runs.data.find((r) => r.stage === 'map')!;
    const doc = dom((await get('/legislators')).body);

    const box = doc.querySelector(`.runbox[data-run="${map.id}"]`)!;
    expect(box).not.toBeNull();
    expect(box.querySelector('[data-drop-count]')!.getAttribute('data-drop-count')).toBe(String(map.drop_count));
    expect(box.textContent).toContain(String(map.records_read));
    for (const d of map.drops!.dropped) {
      expect(box.querySelector(`.drops-dropped li[data-reason="${CSS.escape(d.reason)}"]`)).not.toBeNull();
    }
    for (const d of map.drops!.nulled) {
      const li = [...box.querySelectorAll('.drops-nulled li')].find((l) => l.getAttribute('data-reason') === d.reason);
      expect(li, d.reason).toBeDefined();
      expect(li!.textContent).toContain(String(d.count));
    }
  });

  it('chamber filter narrows the rows and still attributes every one', async () => {
    const doc = dom((await get('/legislators?chamber=upper')).body);
    const rows = doc.querySelectorAll('tr.leg');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100); // 40 senators, not 200 people
    expect(doc.querySelectorAll('.prov')).toHaveLength(rows.length);
  });

  it('a search that matches nothing is the filtered empty state — reachable only with data present', async () => {
    const doc = dom((await get('/legislators?q=zzzzqqqq')).body);
    expect(doc.querySelector('[data-empty]')?.getAttribute('data-empty')).toBe('filtered');
  });
});
