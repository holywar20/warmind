// ============================================================================
// STUB — THE BILLS BULK TRANSPORT IS NOT BUILT. It issues ZERO requests and
// writes NOTHING to raw_fetch. It exists so the verb's shape is honest about
// its second half rather than pretending bills are handled.
// ============================================================================
//
// Ruled 08 Dec ( connectors.md §3.6 ): bills come from Plural's bulk download,
// never the paged API — MA alone is 77,108 bills = 1,543 requests against a
// rate limit nobody has measured. Bryan: "initial data population should be
// restricted to bulk runs."
//
// WHAT IS UNKNOWN, and why this is a stub rather than code:
//   * the bulk file's URL pattern for a jurisdiction and session — never probed
//   * its format ( per-session CSV zip vs JSON ) and whether it needs the key
//   * its size, which decides whether one JSONB row is even sane ( Postgres
//     caps a single jsonb value at ~255 MB; a whole-state archive may not fit )
//
// WHEN BUILT, the R-rules do not relax because the bytes arrived as a file:
//   one raw_fetch row per downloaded file, whole body, written before any field
//   is read. If the file is not JSON, the body column stores it as a JSON
//   string ( the same fallback ingest.ts already applies to any non-JSON body ).

import type { Scope } from './fetch.js';

export interface BulkStubReport {
  endpoint: 'bills';
  stub: true;
  requests: 0;
  wouldFetch: string;
}

export function fetchBillsBulk(scope: Scope): BulkStubReport {
  return {
    endpoint: 'bills',
    stub: true,
    requests: 0,
    wouldFetch:
      `Plural bulk download for ${scope.jurisdiction} ( ${scope.osJurisdiction}` +
      `${scope.session ? `, session ${scope.session}` : ', current session'} ) — URL pattern unverified, see open.pluralpolicy.com/data`,
  };
}
