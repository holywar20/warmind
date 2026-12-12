# Fixtures

Real OpenStates responses, captured 2026-12-08 by step zero (task:5278) against the live API
with a real key. **Committed on purpose** — `map` is developed and tested against these, so a
cold checkout can run `--map-only` with no network and no credential.

Captured by `../scripts/probe-openstates.js` and `../scripts/probe-people.js`.

| File | What it is |
|---|---|
| `openstates-jurisdictions.json` | `/jurisdictions?classification=state&per_page=52`. **52 of 56** OCD ids ( page 1 of 2 — Washington, West Virginia, Wisconsin and Wyoming are NOT in it; the 56 include DC, PR and four territories ), plus `latest_bill_update` / `latest_people_update` per state. This is the lookup table for configuring any future state |
| `openstates-people-ma.json` | `/people?jurisdiction=<MA>&per_page=50`. Page 1 of 5; 203 people in total — **not all legislators**: record 11 is the Attorney General ( `org_classification: "executive"` ) |
| `openstates-per-page-refusal.json` | The 400 body returned for `per_page=100`. Kept because it is the only place the cap is documented at all. Observed on `/people` only — `/jurisdictions` accepted `per_page=52` |
| `openstates-bills-ma-page1.json` | `/bills?jurisdiction=<MA>&per_page=1`. One bill, and the pagination envelope reporting `total_items: 77108` |

**These contain no secrets.** The key travels in a request header and was never written to any of
these files. All content is public legislative data.

**Known gap — there is no separate test database.** The tests that seed rows ( 13 of the files under
`../test/` INSERT directly — auth, gate, scope, store, map, roster, subscription and read-endpoint
tests among them ) still write to the shared dev database, the same one `db-up`
starts and `warmind-ingest` fills. A test run can therefore leave rows behind that a later dev
session sees, and vice versa. `npm run test` is kept independent of ingested data ( the
`*-live.test.ts` files that read a real ingest — raw-fetch, read-endpoints, roster-page and the
cold walk — run only under `npm run test:live` ), but that is
isolation by convention, not by construction. A dedicated test database is deliberately out of
scope for task:5395.

**They are a snapshot, not a contract.** If a mapping starts failing against the live API, compare
against these before assuming the mapper is wrong — a changed API is an incident (R7), not a bad
record. Field shape, emptiness rates and the empty-string convention are written up in
`../../connectors.md` §3.6.1.
