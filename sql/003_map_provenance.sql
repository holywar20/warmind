-- ============================================================================
-- Warmind — migration 003 · the map verb ( TASK-5281, plan 191 step 3.d )
--
-- What `map` needs on top of 002:
--   * ingest_run carries its DROPS WITH REASONS ( R6 ), not a bare total, and
--     names the fetch run a map run read from.
--   * entity carries the raw_fetch row it was filled from — which is how a
--     presented row reaches the URL and timestamp it came from.
--
-- raw_fetch_id is NOT an entity.id: it points INTO the append-only layer,
-- which is never flushed, so it survives a refill. It is identical across two
-- fills of the same capture, which keeps the idempotence proof honest.
-- ============================================================================

ALTER TABLE ingest_run
  ADD COLUMN records_read  BIGINT,                         -- what map looked at
  ADD COLUMN drop_count    BIGINT,                         -- the total ...
  ADD COLUMN drops         JSONB,                          -- ... and WHY: [{reason, count, examples}]
  ADD COLUMN input_run_id  BIGINT REFERENCES ingest_run;   -- map: the fetch run it read

ALTER TABLE entity
  ADD COLUMN raw_fetch_id BIGINT REFERENCES raw_fetch;     -- the capture this row came from

-- Column additions inherit the table-level grants 002 set; nothing to re-grant.

-- ============================================================================
-- End of 003.
-- ============================================================================
