// The sources page ( TASK-5289 / TASK-5290, plan 191 steps 6.b–6.c ) — pure
// rendering of /api/sources. Developer only: the route refuses anyone else
// before this runs, and the API refuses them again.
//
// One row per configured source: enabled or not, who last flipped it and when,
// when it last ran, how many records it presented and how many it dropped,
// and how many live subscriptions it holds. ONE button per row flips it.
// A plain <form method="post"> — no script — so the click works with JS off
// and the server's redirect re-reads the row, which is what proves the write.
//
// There is no "add a state" control, and the page SAYS so: adding one needs
// its OCD jurisdiction id, which is per-state data somebody looks up, so it is
// a seeded INSERT ( connectors.md §1.3 ). That is the part most likely to be
// assumed otherwise.

import type { Sourced } from '../envelope.js';
import type { SourceConfig } from '../routes/sources.js';
import { html, stamp } from './html.js';
import { layout, type Viewer } from './layout.js';
import { stateName } from './roster.js';

export interface SourcesView {
  rows: Sourced<SourceConfig>[];
  viewer: Viewer;
}

function who(r: SourceConfig) {
  return r.enabled_by_email ?? (r.enabled_by ? `user ${r.enabled_by}` : '—');
}

function row(r: Sourced<SourceConfig>) {
  const action = `/sources/${encodeURIComponent(r.connector)}/${encodeURIComponent(r.jurisdiction)}`;
  const run = r.last_run;
  return html`<tr class="source" data-source="${r.connector}/${r.jurisdiction}" data-enabled="${String(r.enabled)}">
      <td>${stateName(r.jurisdiction)} <span class="faint">${r.jurisdiction}</span>
        <div class="meta">${r.connector}${r.session ? ` · session ${r.session}` : ''} · ${r.os_jurisdiction}</div></td>
      <td data-status>${r.enabled ? html`<b>Enabled</b>` : html`<span class="stale">Configured, not enabled</span>`}
        <div class="meta" data-enabled-by="${r.enabled_by ?? ''}">${r.enabled_at
          ? html`${r.enabled ? 'enabled' : 'disabled'} ${stamp(r.enabled_at)} by ${who(r)}`
          : html`added ${stamp(r.added_at)}, never toggled`}</div></td>
      <td data-last-run="${run?.id ?? 'none'}">${run
        ? html`${stamp(run.finished_at ?? run.started_at)}<div class="meta">map #${run.id} · ${run.status}</div>`
        : html`<span class="faint">never ran</span>`}</td>
      <td class="num" data-records="${run?.row_count ?? ''}">${run?.row_count ?? html`<span class="faint">—</span>`}</td>
      <td class="num" data-drops="${run?.drop_count ?? ''}">${run
        ? run.drop_count === null
          ? html`<span class="faint">not measured</span>`
          : html`<span class="${run.drop_count ? 'stale' : ''}">${run.drop_count}</span>`
        : html`<span class="faint">—</span>`}</td>
      <td class="num" data-subscriptions="${r.live_subscriptions}">${r.live_subscriptions}</td>
      <td><form method="post" action="${action}">
        <input type="hidden" name="enabled" value="${r.enabled ? 'false' : 'true'}">
        <button type="submit" data-toggle="${r.enabled ? 'disable' : 'enable'}">${r.enabled ? 'Disable' : 'Enable'}</button>
      </form></td>
    </tr>`;
}

export function renderSources(v: SourcesView): string {
  const body = html`
  <div class="sectionbar">
    <span class="secno">01</span>
    <span class="sectitle">Sources</span>
    <span class="seccount">${v.rows.filter((r) => r.enabled).length} of ${v.rows.length} enabled</span>
  </div>
  <div class="ctxline">What the runner fetches is exactly the enabled rows here. Enabling a state has cost
    consequences; each click records who made it and when.</div>
  <div class="main wide">
    <div class="addnote" data-add-note><b>This toggle only switches configured states on and off.</b>
      It cannot add one. Adding a state needs its OCD jurisdiction id — per-state data somebody looks up —
      so it is a seeded <code>INSERT</code> into <code>source_config</code>, not a click.
      Disabling a state stops fetching it and <b>holds</b> its subscriptions; nothing is cancelled.</div>
    ${v.rows.length === 0
      ? html`<div class="empty empty-not_configured" data-empty="not_configured"><div class="empty-h">No source is configured</div>
          <div class="empty-d">There are no <code>source_config</code> rows. Seed one with its OCD id to have anything to enable.</div></div>`
      : html`<table class="roster sources">
      <thead><tr><th>State</th><th>Status · who</th><th>Last run</th><th style="text-align:right">Records</th>
        <th style="text-align:right">Drops</th><th style="text-align:right">Subscribers</th><th style="width:110px"></th></tr></thead>
      <tbody>${v.rows.map(row)}</tbody>
    </table>`}
  </div>`;
  return layout({ title: 'Sources', nav: 'sources', viewer: v.viewer, body });
}
