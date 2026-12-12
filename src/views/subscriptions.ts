// The subscriptions page ( TASK-5290, plan 191 step 6.c ) — pure rendering of
// /api/subscriptions plus, for each subscribed scope, its run history.
//
// EXACTLY SLOT_CAP SLOTS ARE ALWAYS DRAWN, each one `data-slot-state` of:
//
//   used      a live subscription whose source is enabled — what it claims,
//             and when that scope last ran
//   disabled  a live subscription whose source is configured but switched
//             off. It is HELD, not broken: the page says "configured but not
//             enabled" ( the not_enabled empty-reason ) and still offers cancel
//   free      nothing claimed — the claim form sits inside the slot
//
// Claim and cancel are plain <form method="post">s back to this page's own
// routes, which forward to the API and redirect here — so the re-render is
// what proves the write landed, and it works with no script at all.

import type { Sourced } from '../envelope.js';
import type { IngestRun } from '../routes/runs.js';
import { ENDPOINTS, SLOT_CAP, type Subscription } from '../routes/subscriptions.js';
import { html, stamp, type Raw } from './html.js';
import { layout, type Viewer } from './layout.js';
import { stateName } from './roster.js';

export type SlotState = 'used' | 'disabled' | 'free';

export interface SubscriptionsView {
  subs: Sourced<Subscription>[];
  /** Run history per `connector/jurisdiction`, newest first, as /api/ingest-runs answered it. */
  runs: Record<string, Sourced<IngestRun>[]>;
  /** A refusal from the last claim or cancel, shown above the slots. */
  notice: string | null;
  viewer: Viewer;
}

/**
 * Endpoints a user may claim but that NO CONNECTOR FETCHES YET ( BUG-13, ruled
 * 2026-12-08: keep accepting the claim, say so on the page ). `bills` comes from
 * the bulk download and src/connectors/openstates/bulk.ts is still a stub.
 * DELETE 'bills' HERE WHEN bulk.ts LANDS — that removes both the slot note and
 * the "(not built yet)" option label, with no other edit. Deliberately a
 * constant, not a runtime probe of the connector.
 */
export const NOT_BUILT: ReadonlySet<string> = new Set(['bills']);

export const scopeKey = (connector: string, jurisdiction: string) => `${connector}/${jurisdiction}`;

export function slotState(s: Subscription | undefined): SlotState {
  if (!s) return 'free';
  return s.source_enabled ? 'used' : 'disabled';
}

function lastRan(runs: Sourced<IngestRun>[] | undefined): Raw {
  const latest = runs?.[0];
  if (!latest) return html`<span data-last-run="none">never ingested</span>`;
  const map = runs!.find((r) => r.stage === 'map' && r.status === 'ok');
  return html`<span data-last-run="${latest.id}">last ran ${stamp(latest.finished_at ?? latest.started_at)}
      · ${latest.stage} #${latest.id} ${latest.status}</span>${
        map && map !== latest
          ? html`<div class="meta">last good map #${map.id} at ${stamp(map.finished_at ?? map.started_at)}</div>`
          : ''
      }`;
}

function usedSlot(n: number, s: Sourced<Subscription>, v: SubscriptionsView): Raw {
  const state = slotState(s);
  const runs = v.runs[scopeKey(s.connector, s.jurisdiction)];
  return html`<div class="slot slot-${state}" data-slot="${n}" data-slot-state="${state}" data-subscription="${s.id}">
      <div class="slot-h"><span class="shno">SLOT ${n}</span>
        <span class="slot-tag">${state === 'used' ? 'In use' : 'Held'}</span></div>
      <div class="slot-what">${stateName(s.jurisdiction)} · ${s.endpoint}</div>
      <div class="meta">${s.connector} ${s.jurisdiction} · claimed ${stamp(s.created_at)}</div>
      ${state === 'disabled'
        ? html`<div class="slot-note" data-empty="not_enabled"><b>Configured but not enabled.</b>
            ${stateName(s.jurisdiction)} has a source set up and switched off, so nothing new is fetched for it.
            Your claim is held, not lost — it picks up again when a developer re-enables the state.</div>`
        : ''}
      ${NOT_BUILT.has(s.endpoint)
        ? html`<div class="slot-note" data-empty="not_built"><b>No data source built yet.</b>
            ${s.endpoint} come from a bulk download that Warmind doesn't fetch yet, so nothing will appear here until it does.
            Your claim is kept.</div>`
        : ''}
      <div class="slot-run">${lastRan(runs)}</div>
      <form method="post" action="/subscriptions/${s.id}/cancel" class="slot-act">
        <button type="submit" data-cancel="${s.id}">Cancel — free this slot</button>
      </form>
    </div>`;
}

function freeSlot(n: number): Raw {
  return html`<div class="slot slot-free" data-slot="${n}" data-slot-state="free">
      <div class="slot-h"><span class="shno">SLOT ${n}</span><span class="slot-tag">Free</span></div>
      <div class="slot-what faint">Nothing claimed</div>
      <form method="post" action="/subscriptions" class="filters slot-claim" data-claim>
        <label>State <input name="jurisdiction" required maxlength="2" pattern="[A-Za-z]{2}" placeholder="MA" style="width:70px"></label>
        <label>What
          <select name="endpoint">${ENDPOINTS.map((e) => html`<option value="${e}">${NOT_BUILT.has(e) ? `${e} (not built yet)` : e}</option>`)}</select>
        </label>
        <button type="submit">Claim</button>
      </form>
    </div>`;
}

export function renderSubscriptions(v: SubscriptionsView): string {
  const bySlot = new Map(v.subs.map((s) => [s.slot, s]));
  const slots: Raw[] = [];
  for (let n = 1; n <= SLOT_CAP; n++) {
    const s = bySlot.get(n);
    slots.push(s ? usedSlot(n, s, v) : freeSlot(n));
  }
  const used = v.subs.length;

  const body = html`
  <div class="sectionbar">
    <span class="secno">01</span>
    <span class="sectitle">Subscriptions</span>
    <span class="seccount" data-used="${used}">${used} of ${SLOT_CAP} slots in use</span>
  </div>
  <div class="ctxline">A subscription says what you want to see. It does not change what Warmind fetches —
    that is the enabled sources, set by a developer. Cancelling frees the slot at once.</div>
  <div class="main wide">
    ${v.notice ? html`<div class="runfail" data-notice>${v.notice}</div>` : ''}
    <div class="slots">${slots}</div>
  </div>`;
  return layout({ title: 'Subscriptions', nav: 'subscriptions', viewer: v.viewer, body });
}
