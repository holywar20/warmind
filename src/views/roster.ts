// The roster page ( TASK-5284, plan 191 step 4.c ) — pure rendering. The route
// ( ../routes/pages.ts ) reads /api/legislators and /api/ingest-runs and hands
// this a RosterView; nothing here touches the database, so every state of the
// page can be rendered in a test from a fabricated view.
//
// TWO PROMISES THIS TEMPLATE KEEPS:
//
//  1. PROVENANCE IS VISIBLE ON EVERY ROW, not in a tooltip. Each <tr.leg>
//     carries one <.prov> cell holding the source URL, fetched-at and run.
//     test/roster-page.test.ts counts them against the rows — a template that
//     attributed only the first row would look fine in a screenshot and fail.
//
//  2. FIVE EMPTY STATES, FIVE DIFFERENT MESSAGES. Never ingested, not enabled,
//     not configured, ingested-but-zero, and filtered-to-nothing each render
//     their own headline under `data-empty`. They are different facts and an
//     organiser acts differently on each.
//
// The run panel shows what the last ingest DROPPED and NULLED, and why — a
// page that shows only successes hides the thing most worth knowing ( R6 ).

import type { EmptyReason, Sourced } from '../envelope.js';
import type { Chamber, Legislator } from '../routes/legislators.js';
import type { IngestRun } from '../routes/runs.js';
import { html, stamp, type Raw } from './html.js';
import { layout, type Viewer } from './layout.js';

export type EmptyState = EmptyReason | 'filtered';

export interface RosterView {
  jurisdiction: string;
  filters: { chamber: Chamber | null; q: string };
  /** What is shown, after every filter. */
  rows: Sourced<Legislator>[];
  /** Why `rows` is empty; null when it is not. */
  empty: EmptyState | null;
  /** How many the jurisdiction holds with no filter applied, when known. */
  total: number | null;
  /** The jurisdiction's run history, newest first, as /api/ingest-runs answered it. */
  runs: Sourced<IngestRun>[];
  /** Who is signed in — for the page chrome only. */
  viewer: Viewer;
}

const STATE_NAMES: Record<string, string> = { MA: 'Massachusetts', NY: 'New York' };
export const stateName = (j: string) => STATE_NAMES[j] ?? j;

/** MA's own words. A state with an Assembly will want this table to grow. */
const CHAMBER_LABEL: Record<Chamber, string> = { upper: 'Senate', lower: 'House' };

// ── empty states ──────────────────────────────────────────────────────────

interface EmptyCopy {
  headline: string;
  detail: Raw;
}

function emptyCopy(state: EmptyState, v: RosterView): EmptyCopy {
  const name = stateName(v.jurisdiction);
  switch (state) {
    case 'never_ingested':
      return {
        headline: `${name} is switched on, but has never been ingested`,
        detail: html`No successful map run exists for ${v.jurisdiction}, so there is nothing to show yet —
          this is not a failure to load. Run the connector ( <code>npm run ingest -- ${v.jurisdiction}</code> ) and
          this page fills from what it captures.`,
      };
    case 'not_enabled':
      return {
        headline: `${name} is configured, but not enabled`,
        detail: html`A source is set up for ${v.jurisdiction} and switched off, so nothing is fetched for it.
          Enabling a state is a deliberate act — one row in <code>source_config</code>.`,
      };
    case 'not_configured':
      return {
        headline: `No source is configured for ${name}`,
        detail: html`There is no <code>source_config</code> row for ${v.jurisdiction}. Warmind has never been told
          where this state's legislators come from.`,
      };
    case 'no_data':
      return {
        headline: `${name} was ingested — and the source returned zero legislators`,
        detail: html`The last map run succeeded and presented nothing. That is the source's answer, not a page
          that failed to load. The run panel shows what was read and what was dropped.`,
      };
    case 'filtered': {
      const parts: string[] = [];
      if (v.filters.chamber) parts.push(`chamber ${CHAMBER_LABEL[v.filters.chamber]}`);
      if (v.filters.q) parts.push(`name containing “${v.filters.q}”`);
      return {
        headline: 'Nothing matches these filters',
        detail: html`${v.total ?? 'Some'} legislators are on file for ${name}; none of them match
          ${parts.join(' and ')}. <a href="/legislators?jurisdiction=${v.jurisdiction}">Clear the filters</a>.`,
      };
    }
    case 'no_subscriptions':
      return { headline: 'You have no subscriptions', detail: html`Claim a slot to see a state here.` };
  }
}

function emptyBlock(state: EmptyState, v: RosterView): Raw {
  const c = emptyCopy(state, v);
  return html`<div class="empty empty-${state}" data-empty="${state}">
      <div class="empty-h">${c.headline}</div>
      <div class="empty-d">${c.detail}</div>
    </div>`;
}

// ── rows ──────────────────────────────────────────────────────────────────

/**
 * A readable form of a source URL — host and path, then the query DECODED, with
 * an OCD jurisdiction shortened to its state and the page number kept:
 * "v3.openstates.org/people · state:ma · page 3". The link is always the whole
 * URL; this is only its label, so nothing is lost by shortening it.
 */
export function shortUrl(u: string): string {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return u;
  }
  const bits = [`${url.host}${url.pathname}`];
  for (const [k, v] of url.searchParams) {
    if (k === 'per_page') continue;
    if (k === 'page') bits.push(`page ${v}`);
    else if (k === 'jurisdiction') bits.push(/state:([a-z]{2})/.exec(v)?.[0] ?? v);
    else bits.push(`${k}=${v}`);
  }
  return bits.join(' · ');
}

function row(r: Sourced<Legislator>): Raw {
  const email = r.contacts.find((c) => c.kind === 'email');
  const p = r.provenance;
  return html`<tr class="leg" data-id="${r.id}">
      <td>${r.name}${email ? html`<div class="meta">${email.value}</div>` : ''}</td>
      <td>${r.chamber ? CHAMBER_LABEL[r.chamber] : html`<span class="faint">—</span>`}</td>
      <td>${r.district ?? html`<span class="faint">—</span>`}</td>
      <td class="prov" data-source="${p.source_url}" data-fetched-at="${p.fetched_at}">
        <a href="${p.source_url}" rel="noreferrer">${shortUrl(p.source_url)}</a>
        <div class="meta">fetched ${stamp(p.fetched_at)} · run ${p.ingest_run}</div>
      </td>
    </tr>`;
}

function filterForm(v: RosterView): Raw {
  const sel = (c: Chamber | '') => ((v.filters.chamber ?? '') === c ? 'selected' : '');
  return html`<form class="filters" method="get" action="/legislators">
      <input type="hidden" name="jurisdiction" value="${v.jurisdiction}">
      <label>Chamber
        <select name="chamber" data-autosubmit>
          <option value="" ${sel('')}>All</option>
          <option value="upper" ${sel('upper')}>Senate</option>
          <option value="lower" ${sel('lower')}>House</option>
        </select>
      </label>
      <label>Name <input type="search" name="q" value="${v.filters.q}" placeholder="filter by name"></label>
      <button type="submit">Apply</button>
    </form>`;
}

// ── the run panel ─────────────────────────────────────────────────────────

function dropList(kind: 'dropped' | 'nulled', rows: { reason: string; count: number; examples: string[] }[]): Raw {
  const label = kind === 'dropped' ? 'Records dropped' : 'Fields nulled';
  if (rows.length === 0) return html`<div class="dl-h">${label}</div><div class="dl-none">None.</div>`;
  return html`<div class="dl-h">${label}</div>
    <ul class="drops drops-${kind}">
      ${rows.map(
        (d) => html`<li data-reason="${d.reason}"><span class="n">${d.count}</span> ${d.reason}
          ${d.examples.length ? html`<div class="ex">e.g. ${d.examples.slice(0, 3).join(', ')}${d.examples.length > 3 ? ' …' : ''}</div>` : ''}</li>`,
      )}
    </ul>`;
}

function runPanel(v: RosterView): Raw {
  const map = v.runs.find((r) => r.stage === 'map');
  const fetch = v.runs.find((r) => r.stage === 'fetch');
  const latest = v.runs[0];
  const failedSince = latest && latest.status !== 'ok' ? latest : null;

  if (!map && !fetch) {
    return html`<div class="sh rail-first"><span class="shno">02</span><span class="sht">Last ingest</span></div>
      <div class="runbox" data-run="none"><div class="dl-none">No ingest has ever run for ${v.jurisdiction}.</div></div>`;
  }

  return html`<div class="sh rail-first"><span class="shno">02</span><span class="sht">Last ingest</span>
      <span class="shr">${v.jurisdiction}</span></div>
    ${failedSince
      ? html`<div class="runfail" data-failed-run="${failedSince.id}">Most recent run <b>${failedSince.stage} #${failedSince.id}</b>
          ${failedSince.status} at ${stamp(failedSince.finished_at ?? failedSince.started_at)}${failedSince.failure_reason ? html` — ${failedSince.failure_reason}` : ''}</div>`
      : ''}
    ${map
      ? html`<div class="runbox" data-run="${map.id}">
        <div class="ledger">
          <span>Map run</span><span class="st">#${map.id} · ${map.status}</span>
          <span>Ran</span><span class="st">${stamp(map.finished_at ?? map.started_at)}</span>
          <span>Records read</span><span class="st">${map.records_read ?? '—'}</span>
          <span>Rows presented</span><span class="st">${map.row_count ?? '—'}</span>
          <span>Dropped</span><span class="st ${map.drop_count ? 'stale' : ''}" data-drop-count="${map.drop_count ?? ''}">${map.drop_count === null ? 'not measured' : map.drop_count}</span>
        </div>
        ${map.drops ? [dropList('dropped', map.drops.dropped), dropList('nulled', map.drops.nulled)] : html`<div class="dl-none">This run did not measure drops.</div>`}
      </div>`
      : html`<div class="runbox"><div class="dl-none">Fetched, but never mapped — nothing presented yet.</div></div>`}
    ${fetch
      ? html`<div class="src">Capture: fetch #${fetch.id} · ${fetch.status} · ${fetch.row_count ?? '—'} records over ${fetch.capture_pages} page${fetch.capture_pages === 1 ? '' : 's'}
          · <a href="${fetch.provenance.source_url}" rel="noreferrer">${shortUrl(fetch.provenance.source_url)}</a>
          · fetched ${stamp(fetch.provenance.fetched_at)}</div>`
      : ''}
    <div class="src"><a href="/api/ingest-runs?jurisdiction=${v.jurisdiction}">Full run history</a> · drops are counted, never silently lost.</div>`;
}

// ── the page ──────────────────────────────────────────────────────────────

export function renderRoster(v: RosterView): string {
  const name = stateName(v.jurisdiction);
  const filtered = v.filters.chamber !== null || v.filters.q !== '';
  const count = filtered && v.total !== null ? `${v.rows.length} of ${v.total}` : `${v.rows.length}`;

  const body = html`
  <div class="sectionbar">
    <span class="secno">01</span>
    <span class="sectitle">${name} Legislators</span>
    <span class="seccount" data-row-count="${v.rows.length}">${count} on file</span>
  </div>
  <div class="ctxline">OpenStates · public office contact only · district is the source's own label, not a geography</div>

  <div class="split">
  <div class="main">
    <div class="sh"><span class="shno">01</span><span class="sht">Roster</span><span class="shr">Source on every row</span></div>
    ${filterForm(v)}
    ${v.empty
      ? emptyBlock(v.empty, v)
      : html`<table class="roster">
      <thead><tr><th>Name</th><th style="width:84px">Chamber</th><th>District</th><th>Source · fetched</th></tr></thead>
      <tbody>
      ${v.rows.map(row)}
      </tbody>
    </table>`}
  </div>
  <div class="rail">
    ${runPanel(v)}
  </div>
  </div>`;

  return layout({ title: `${name} Legislators`, nav: 'legislators', viewer: v.viewer, body, scripts: ['/assets/roster.js'] });
}
