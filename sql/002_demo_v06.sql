-- ============================================================================
-- Warmind — migration 002 · demo v0.6 ( TASK-5277, plan 191 step 2.c )
--
-- Adds what the local demo needs on top of 001_schema.sql:
--   * app_user gate flags        activated, developer, activated_by, activated_at
--   * source_config, subscription, raw_fetch
--   * provenance on entity and bill   source, source_id, source_jurisdiction
--   * the two runtime roles, and the grants that make the gate a DATABASE fact
--   * three seeds: the system principal, Bryan as developer, Massachusetts
--
-- Sources: demo-architecture.html §02 ( gate ), §03 ( subscription ),
-- §04 ( source_config ); connectors.md §2.1 ( raw_fetch ), §2.1.1 ( flush and
-- fill, which is why the provenance columns exist ).
--
-- Applied by the runner in one transaction. Roles are CLUSTER-wide and survive
-- `migrate --reset`, so every role statement here must tolerate the role
-- already existing. Grants and default privileges are per-SCHEMA and do NOT
-- survive a reset ( dropping schema public drops them ), so they are all
-- re-established here rather than assumed from hand setup.
-- ============================================================================


-- ============================================================================
-- ROLES
--
-- DEV ONLY. The fixed password below is acceptable ONLY because this is a
-- local container bound to 127.0.0.1 with nothing but demo data in it. It must
-- NEVER be what production does: a production role gets a generated secret
-- that never appears in a file under version control.
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'warmind_app') THEN
    CREATE ROLE warmind_app LOGIN PASSWORD 'warmind_dev';   -- DEV ONLY, see above
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'warmind_debug') THEN
    CREATE ROLE warmind_debug LOGIN PASSWORD 'warmind_dev'; -- DEV ONLY, see above
  END IF;
END
$$;


-- ============================================================================
-- app_user — the gate's columns ( §02 )
-- ============================================================================

ALTER TABLE app_user
  ADD COLUMN activated    BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN developer    BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN activated_by BIGINT REFERENCES app_user,
  ADD COLUMN activated_at TIMESTAMPTZ;

-- Self-signup assigns no role. The column stays, defaulted and READ NOWHERE —
-- a breadcrumb for the permissions this demo deliberately defers.
ALTER TABLE app_user ALTER COLUMN role SET DEFAULT 'viewer';


-- ============================================================================
-- source_config ( §04 ) — what may be fetched. Adding a state is a seeded
-- INSERT; the click only turns a configured state on and off.
-- ============================================================================

CREATE TABLE source_config (
  connector       TEXT    NOT NULL,          -- 'openstates'
  jurisdiction    TEXT    NOT NULL,          -- 'MA' — what a person types
  os_jurisdiction TEXT    NOT NULL,          -- the OCD id the API wants
  session         TEXT,                      -- NULL = whatever the API calls current
  enabled         BOOLEAN NOT NULL DEFAULT FALSE,
  enabled_by      BIGINT  REFERENCES app_user,   -- who clicked
  enabled_at      TIMESTAMPTZ,
  added_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (connector, jurisdiction)
);


-- ============================================================================
-- subscription ( §03 ) — per connectors.md 08 Dec these are INTERESTS: they
-- drive what a user sees, not what is fetched. The cap of two survives.
-- ============================================================================

CREATE TABLE subscription (
  id           BIGSERIAL PRIMARY KEY,
  user_id      BIGINT   NOT NULL REFERENCES app_user ON DELETE CASCADE,
  slot         SMALLINT NOT NULL,       -- 1 or 2. THE CAP, structurally.
  connector    TEXT     NOT NULL,
  jurisdiction TEXT     NOT NULL,
  endpoint     TEXT     NOT NULL,       -- 'people' | 'bills'
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_at TIMESTAMPTZ,             -- cancelling FREES the slot
  CONSTRAINT subscription_slot_chk CHECK (slot IN (1,2)),
  -- You cannot subscribe to a jurisdiction nobody configured.
  CONSTRAINT subscription_source_fk FOREIGN KEY (connector, jurisdiction)
    REFERENCES source_config (connector, jurisdiction)
);

-- THE CAP IS THE INDEX, not a COUNT(*) the application remembers to run.
CREATE UNIQUE INDEX subscription_slot_idx ON subscription (user_id, slot)
  WHERE cancelled_at IS NULL;

-- The same thing cannot be claimed twice, which would waste a slot.
CREATE UNIQUE INDEX subscription_once_idx
  ON subscription (user_id, connector, jurisdiction, endpoint)
  WHERE cancelled_at IS NULL;


-- ============================================================================
-- raw_fetch ( connectors.md §2.1 ) — APPEND-ONLY, written before any field is
-- read. The whole response, never a projection of it.
-- ============================================================================

CREATE TABLE raw_fetch (
  id          BIGSERIAL PRIMARY KEY,
  run_id      BIGINT NOT NULL REFERENCES ingest_run,
  connector   TEXT   NOT NULL,
  endpoint    TEXT   NOT NULL,        -- 'people' | 'bills'
  source_url  TEXT   NOT NULL,        -- REDACTED. The key may be in the query string.
  http_status INT    NOT NULL,
  body        JSONB  NOT NULL,        -- THE WHOLE RESPONSE. Not the fields we want.
  fetched_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX raw_fetch_run_idx ON raw_fetch (run_id, endpoint);


-- ============================================================================
-- PROVENANCE on the presented tables ( connectors.md §2.1.1 )
--
-- NOT OPTIONAL. entity.id and bill.id are BIGSERIAL, so every flush-and-fill
-- re-mints them. (source, source_id) is the identity that survives a refill,
-- and (source, source_jurisdiction) is the predicate `map` flushes by —
-- without it a flush would have to empty the whole table.
--
-- Nullable on purpose: Postgres treats NULLs as distinct under UNIQUE, so a
-- row with no source does not collide. Every connector-written row sets all
-- three.
-- ============================================================================

ALTER TABLE entity
  ADD COLUMN source              TEXT,   -- 'openstates'
  ADD COLUMN source_id           TEXT,   -- 'ocd-person/4183f327-...'
  ADD COLUMN source_jurisdiction TEXT,   -- 'MA'
  ADD CONSTRAINT entity_source_uq UNIQUE (source, source_id);
CREATE INDEX entity_source_scope_idx ON entity (source, source_jurisdiction);

ALTER TABLE bill
  ADD COLUMN source              TEXT,
  ADD COLUMN source_id           TEXT,   -- 'ocd-bill/...'
  ADD COLUMN source_jurisdiction TEXT,
  ADD CONSTRAINT bill_source_uq UNIQUE (source, source_id);
CREATE INDEX bill_source_scope_idx ON bill (source, source_jurisdiction);


-- ============================================================================
-- SEEDS — what makes the first ingest possible at all
-- ============================================================================

-- The system principal ( blockers B1, B3 ). entity.created_by is NOT NULL and
-- ingest has no human to name. NEVER activated and NO oauth_sub, so nothing
-- can ever sign in as it.
INSERT INTO app_user (email, role, oauth_sub, activated, developer)
VALUES ('system@warmind.invalid', 'viewer', NULL, FALSE, FALSE)
ON CONFLICT (email) DO NOTHING;

-- Bryan: activated developer. 001 already seeded the row, so this flips it.
-- Done here by the migration's superuser, which is the only kind of writer
-- `activated` is meant to have.
INSERT INTO app_user (email, role, activated, developer, activated_at)
VALUES ('bryancwinter@gmail.com', 'admin', TRUE, TRUE, now())
ON CONFLICT (email) DO UPDATE
  SET activated    = TRUE,
      developer    = TRUE,
      activated_at = COALESCE(app_user.activated_at, now());

-- Massachusetts, enabled. OCD id verified by step zero; the ids for all 52
-- jurisdictions are in fixtures/openstates-jurisdictions.json.
INSERT INTO source_config (connector, jurisdiction, os_jurisdiction, enabled, enabled_by, enabled_at)
SELECT 'openstates', 'MA', 'ocd-jurisdiction/country:us/state:ma/government',
       TRUE, u.id, now()
FROM app_user u WHERE u.email = 'bryancwinter@gmail.com'
ON CONFLICT (connector, jurisdiction) DO NOTHING;


-- ============================================================================
-- GRANTS
--
-- Start from nothing and grant exactly, so the result does not depend on
-- whatever was typed by hand while the container was being stood up.
-- No TRUNCATE for anyone: TRUNCATE ... CASCADE is not a runtime operation.
-- ============================================================================

REVOKE ALL ON ALL TABLES    IN SCHEMA public FROM warmind_app, warmind_debug;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM warmind_app, warmind_debug;
GRANT USAGE ON SCHEMA public TO warmind_app, warmind_debug;

-- App runtime: read and write the data.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO warmind_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO warmind_app;

-- Debug pipe: read only.
GRANT SELECT ON ALL TABLES    IN SCHEMA public TO warmind_debug;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO warmind_debug;

-- The app has no business editing the migration history.
REVOKE INSERT, UPDATE, DELETE ON schema_migration FROM warmind_app;

-- Future tables created by the migration role inherit the same shape. Clear
-- any hand-set defaults first ( global and per-schema ) so they cannot widen it.
ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES    FROM warmind_app, warmind_debug;
ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM warmind_app, warmind_debug;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES    FROM warmind_app, warmind_debug;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM warmind_app, warmind_debug;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO warmind_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO warmind_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES    TO warmind_debug;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON SEQUENCES TO warmind_debug;


-- ============================================================================
-- THE GATE'S ONLY REAL ENFORCEMENT ( note 6 )
--
-- Default privileges cannot express a column grant, so app_user is narrowed by
-- hand here. Until these lines ran, `canUseApp` was an application check with
-- no database backing.
--
-- warmind_app may NOT write activated, activated_by or activated_at — by
-- UPDATE or by INSERT. Blanket INSERT would let a buggy signup route insert a
-- row already activated, which is the same escalation by a different door, so
-- INSERT is column-scoped too and the flag can only arrive as its default.
--
-- `developer` is withheld as well. It is a privilege flag ( it gates
-- click-to-enable ) and, like `activated`, has no endpoint that writes it.
--
-- No DELETE: "disable, never delete" ( 001 ). Turning someone off is
-- activated = false, which is SQL by hand.
-- ============================================================================

REVOKE INSERT, UPDATE, DELETE ON app_user FROM warmind_app;
GRANT INSERT (email, role, oauth_sub, oauth_iss, last_login_at)
  ON app_user TO warmind_app;
GRANT UPDATE (email, role, oauth_sub, oauth_iss, last_login_at, disabled_at)
  ON app_user TO warmind_app;

-- ============================================================================
-- End of 002.
-- ============================================================================
