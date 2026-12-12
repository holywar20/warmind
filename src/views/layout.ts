// The page frame — the top bar, nav and footer of the house specimens
// ( warmind/ui/01-district-dossier.html ). Styles live in public/warmind.css, served at /assets/.
//
// THE SIGNED-IN CHROME ( TASK-5287, plan 191 step 5.c ). Every page that uses
// this frame is behind the gate, so there is always a signed-in, let-in
// viewer, and the frame says who it is and offers sign-out.
//
// FLAG GUARDS HERE ARE COSMETIC, NOT SECURITY. The boundary is the server's
// gate ( ../auth/gate.ts ) and each route's own check. This only avoids
// showing somebody a door they cannot open — and it OMITS that door from the
// HTML rather than disabling or hiding it, so a non-developer's page does not
// contain the sources link at all. The flags come from the Viewer the route
// built from req.user ( the row the gate read this request ), never from a
// cookie, a query string or client-side JS. There is deliberately no
// window.__flags: nothing in the browser needs one.

import { html, type Raw } from './html.js';

/** Who is looking, as the server knows it this request. Built by the route from req.user. */
export interface Viewer {
  email: string;
  /** isDeveloper( req.user ), decided in ../auth/gate.ts — never re-derived here. */
  developer: boolean;
}

export interface LayoutOptions {
  title: string;
  /** Which nav item is lit. */
  nav: 'legislators' | 'subscriptions' | 'sources';
  viewer: Viewer;
  body: Raw;
  scripts?: string[];
}

export function layout(o: LayoutOptions): string {
  const on = (k: LayoutOptions['nav']) => (o.nav === k ? 'on' : '');
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Warmind · ${o.title}</title>
<link rel="stylesheet" href="/assets/warmind.css">
</head>
<body>
<div class="sheet">
  <div class="top">
    <span class="mark">WARMIND</span>
    <span class="sub">Power Research<br>Local demo</span>
    <nav><a href="/legislators" class="${on('legislators')}">Legislators</a><a href="/subscriptions" class="${on('subscriptions')}" data-nav="subscriptions">Subscriptions</a>${
      o.viewer.developer ? html`<a href="/sources" class="${on('sources')}" data-nav="sources">Sources</a>` : ''
    }</nav>
    <span class="who" data-signed-in="${o.viewer.email}">Signed in as <b>${o.viewer.email}</b> · <a href="/auth/logout" data-signout>Sign out</a></span>
  </div>
${o.body}
  <footer>
    <span>Warmind · ${o.title}</span>
    <span>Every figure carries source and vintage</span>
  </footer>
</div>
${(o.scripts ?? []).map((s) => html`<script src="${s}" defer></script>`)}
</body>
</html>
`.value;
}
