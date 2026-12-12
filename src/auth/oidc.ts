// Seam D3 — Sign-in → Google ( demo-architecture.html §02 ), TASK-5286.
//
// BORROW THE PROTOCOL, OWN THE DECISION. This file is the only place
// openid-client is imported, and it does exactly two things: build the
// redirect ( state + nonce + PKCE ) and turn a callback into VALIDATED claims.
// It decides nothing about who may use Warmind — that is ./signin.ts and
// ./gate.ts, both ours.
//
// ID-TOKEN SIGNATURES ARE CHECKED AGAINST THE ISSUER'S JWKS. openid-client v6
// by default trusts an ID token received over TLS straight from the token
// endpoint ( OIDC Core §3.1.3.7 allows that ) and does not verify its
// signature. The card requires the signature check, so the configuration turns
// it on with enableNonRepudiationChecks(). Do not remove that line:
// test/signin.test.ts forges a token with the right `kid` and the wrong key,
// and it is the line that makes that test fail closed.
//
// Scopes: `openid email profile` and nothing more.

import * as client from 'openid-client';
import { requireEnv } from '../env.js';

export const GOOGLE_ISSUER = new URL('https://accounts.google.com');
export const SCOPES = 'openid email profile';

/** The validated claims sign-in needs. `sub` is the identity; email is a handle. */
export interface IdClaims {
  sub: string;
  iss: string;
  email?: string;
  email_verified?: boolean;
}

/** What /auth/login stashes and /auth/callback checks. Never leaves a signed cookie. */
export interface Checks {
  state: string;
  nonce: string;
  verifier: string;
}

export interface Oidc {
  /** Where to send the browser, and the checks the callback must match. */
  begin(): Promise<{ url: URL; checks: Checks }>;
  /** Exchange the code and validate the ID token. Throws on ANY failure. */
  finish(callbackQuery: string, checks: Checks): Promise<IdClaims>;
}

export interface OidcOptions {
  issuer: URL;
  clientId: string;
  clientSecret: string;
  /** Must match the registered redirect URI exactly — scheme, host and port. */
  redirectUri: string;
  /** Test seam: every HTTP request openid-client makes goes through this. */
  fetch?: client.CustomFetch;
}

export function createOidc(o: OidcOptions): Oidc {
  let pending: Promise<client.Configuration> | null = null;

  // Discovery once, lazily, retried on failure rather than caching an error.
  const config = (): Promise<client.Configuration> =>
    (pending ??= (async () => {
      const c = await client.discovery(
        o.issuer,
        o.clientId,
        o.clientSecret,
        undefined,
        o.fetch ? { [client.customFetch]: o.fetch } : undefined,
      );
      if (o.fetch) c[client.customFetch] = o.fetch;
      client.enableNonRepudiationChecks(c); // JWKS signature validation — see the header
      return c;
    })().catch((err: unknown) => {
      pending = null;
      throw err;
    }));

  return {
    async begin() {
      const c = await config();
      const verifier = client.randomPKCECodeVerifier();
      const checks: Checks = { state: client.randomState(), nonce: client.randomNonce(), verifier };
      const url = client.buildAuthorizationUrl(c, {
        redirect_uri: o.redirectUri,
        scope: SCOPES,
        response_type: 'code',
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        state: checks.state,
        nonce: checks.nonce,
      });
      return { url, checks };
    },

    async finish(callbackQuery, checks) {
      const c = await config();
      // Built from the REGISTERED redirect URI, never from the Host header.
      const current = new URL(o.redirectUri);
      current.search = callbackQuery;
      const tokens = await client.authorizationCodeGrant(c, current, {
        pkceCodeVerifier: checks.verifier,
        expectedState: checks.state,
        expectedNonce: checks.nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims || typeof claims.sub !== 'string' || claims.sub === '') {
        throw new Error('ID token carried no subject');
      }
      return {
        sub: claims.sub,
        iss: claims.iss,
        email: typeof claims.email === 'string' ? claims.email : undefined,
        email_verified: claims.email_verified === true,
      };
    },
  };
}

/** The real Google client, from GOOGLE_* in .env. Read on first use, not at boot. */
export function googleFromEnv(): Oidc {
  let inner: Oidc | null = null;
  const get = () =>
    (inner ??= createOidc({
      issuer: GOOGLE_ISSUER,
      clientId: requireEnv('GOOGLE_CLIENT_ID'),
      clientSecret: requireEnv('GOOGLE_CLIENT_SECRET'),
      redirectUri: requireEnv('GOOGLE_REDIRECT_URI'),
    }));
  return {
    begin: () => get().begin(),
    finish: (q, checks) => get().finish(q, checks),
  };
}
