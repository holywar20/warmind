-- ============================================================================
-- Warmind — schema
-- 28 tables · 2 materialized views
--
-- Authored 2026-12-01 from warmind/schema-erd.html and the 29 Nov re-scope.
-- Scope: LOCAL ONLY. Single owner role, no grant ceremony, no agent role.
-- Deferred and deliberately absent: field_current, contradiction  (the
-- precedence and review WORKFLOW, which needs tuning before it is built).
--
-- FIRST APPLIED 2026-12-08 ( TASK-5276 ) against postgis/postgis:16-3.4. It
-- loaded clean once PostGIS was present; the DDL needed no change. Loading is
-- not the same as being right: no row has been inserted through these
-- constraints yet.
--
-- Applied by the migration runner, never by hand:  npm run migrate
-- ( src/scripts/migrate.ts ). Once applied, this file is FROZEN — the runner
-- refuses a changed checksum. Schema changes go in a new NNN_name.sql.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS postgis;

-- ============================================================================
-- BUCKET 1 — GEOGRAPHY
-- ============================================================================

CREATE TABLE geo_unit (
  geoid         TEXT     NOT NULL,
  level         TEXT     NOT NULL,   -- state|county|cousub|place|tract|bg|cd|sldu|sldl
  vintage       SMALLINT NOT NULL,
  name          TEXT     NOT NULL,
  name_legal    TEXT,                -- NAMELSAD: "City known as the Town of Watertown"
  legal_status  TEXT,                -- incorporated|cdp|mcd|ccd|statistical  (from LSAD)
  state_fips    TEXT     NOT NULL,
  land_m2       BIGINT,
  PRIMARY KEY (geoid, level, vintage)
);

-- GEOID IS FIXED-WIDTH TEXT, EVERYWHERE. Never an integer: '01' must not
-- become '1'. This is enforced by staging every attribute as text.
CREATE INDEX geo_unit_level_vintage_idx  ON geo_unit (level, vintage);
CREATE INDEX geo_unit_state_idx          ON geo_unit (state_fips, level, vintage);

-- Free hierarchy traversal: geoid LIKE '25009%' with no join and no geometry.
CREATE INDEX geo_unit_prefix_idx         ON geo_unit (geoid text_pattern_ops);


CREATE TABLE geo_geom (
  geoid        TEXT     NOT NULL,
  level        TEXT     NOT NULL,
  vintage      SMALLINT NOT NULL,
  geom         geometry(MultiPolygon, 4326) NOT NULL,  -- TIGER, for analysis
  geom_display geometry(MultiPolygon, 4326),           -- CB 500k, for drawing
  PRIMARY KEY (geoid, level, vintage),
  CONSTRAINT geo_geom_unit_fk FOREIGN KEY (geoid, level, vintage)
    REFERENCES geo_unit (geoid, level, vintage) ON DELETE CASCADE,
  -- Cheap insurance against the 4269/4326 trap, which is dangerous precisely
  -- because the wrong answer LOOKS fine.
  CONSTRAINT geo_geom_srid_chk CHECK (ST_SRID(geom) = 4326)
);
CREATE INDEX geo_geom_gix         ON geo_geom USING GIST (geom);
CREATE INDEX geo_geom_display_gix ON geo_geom USING GIST (geom_display);


-- The containment table. The reason PostGIS stays OUT of the query path:
-- built on a schedule by the one job allowed to do spatial math.
--
-- Two deliberate limits:
--   * NON-NESTING PAIRS ONLY. tract -> county is answered by prefix matching
--     for free; storing it would be millions of rows restating LIKE.
--   * STOPS ABOVE BLOCK. Blocks are 8M+ rows and multiply absurdly.
CREATE TABLE geo_containment (
  child_geoid   TEXT     NOT NULL,
  child_level   TEXT     NOT NULL,
  parent_geoid  TEXT     NOT NULL,
  parent_level  TEXT     NOT NULL,
  vintage       SMALLINT NOT NULL,
  relation      TEXT     NOT NULL,   -- within|contains|coextensive|crosses
  area_pct      REAL,                -- for 'crosses'
  pop_pct       REAL,                -- PREFERRED weight; area lies across water
  PRIMARY KEY (child_geoid, child_level, parent_geoid, parent_level, vintage),
  CONSTRAINT geo_cont_child_fk FOREIGN KEY (child_geoid, child_level, vintage)
    REFERENCES geo_unit (geoid, level, vintage) ON DELETE CASCADE,
  CONSTRAINT geo_cont_parent_fk FOREIGN KEY (parent_geoid, parent_level, vintage)
    REFERENCES geo_unit (geoid, level, vintage) ON DELETE CASCADE
);
CREATE INDEX geo_cont_parent_idx ON geo_containment (parent_geoid, parent_level, vintage);
CREATE INDEX geo_cont_child_idx  ON geo_containment (child_geoid, child_level, vintage);


-- Block population — the weight for every aggregation across a non-nesting
-- boundary. Without this, pop_pct is impossible and area weighting is the
-- alternative, which produces confident nonsense across water and empty land.
--
-- NO FOREIGN KEY: blocks are deliberately NOT loaded into geo_unit (see the
-- containment note above), so there is no parent row to reference.
CREATE TABLE geo_block_pop (
  block_geoid TEXT     NOT NULL,   -- 15-digit block GEOID
  vintage     SMALLINT NOT NULL,   -- decennial year
  population  INTEGER  NOT NULL,
  tract_geoid TEXT     NOT NULL,   -- 11-digit prefix, denormalized for grouping
  PRIMARY KEY (block_geoid, vintage)
);
CREATE INDEX geo_block_pop_tract_idx  ON geo_block_pop (tract_geoid, vintage);
CREATE INDEX geo_block_pop_prefix_idx ON geo_block_pop (block_geoid text_pattern_ops);


-- ============================================================================
-- BUCKET 5 (declared early — measure_value references it)
-- INGEST PROVENANCE
-- ============================================================================

-- THE TABLE THE PROVENANCE PROMISE RESTS ON.
-- measure_value.run_id was declared NOT NULL in schema.md v0.1 and referenced
-- nothing, so every figure in the spine claimed a provenance row that had no
-- home. Found by drawing the ERD, 29 Nov.
CREATE TABLE ingest_run (
  id             BIGSERIAL PRIMARY KEY,
  connector      TEXT        NOT NULL,   -- census.tiger | census.acs | ...
  stage          TEXT        NOT NULL,   -- acquire|stage|transform
  scope_state    TEXT,                   -- state FIPS, NULL = national
  scope_vintage  SMALLINT,
  scope_level    TEXT,
  source_url     TEXT,                   -- REDACT the key before writing this
  checksum       TEXT,                   -- of the acquired bytes
  row_count      BIGINT,
  started_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at    TIMESTAMPTZ,
  status         TEXT        NOT NULL DEFAULT 'running',  -- running|ok|failed
  failure_reason TEXT
);
CREATE INDEX ingest_run_connector_idx ON ingest_run (connector, scope_state, scope_vintage);
CREATE INDEX ingest_run_recent_idx    ON ingest_run (started_at DESC);


-- ============================================================================
-- BUCKET 2 — MEASURES
-- ============================================================================

CREATE TABLE measure_def (
  measure_key TEXT PRIMARY KEY,     -- median_household_income
  label       TEXT NOT NULL,
  source      TEXT NOT NULL,        -- acs5|decennial|rdh|cdc_places|bls
  table_id    TEXT,                 -- B19013, B03002
  universe    TEXT,                 -- "Households"
  unit        TEXT,                 -- usd|pct|years|count
  levels      TEXT[] NOT NULL       -- where it is ACTUALLY published
);


CREATE TABLE measure_value (
  geoid       TEXT     NOT NULL,
  level       TEXT     NOT NULL,
  vintage     SMALLINT NOT NULL,
  measure_key TEXT     NOT NULL,
  period      TEXT     NOT NULL,    -- "2019-2023"
  value       NUMERIC,
  moe         NUMERIC,              -- A COLUMN, NOT AN AFTERTHOUGHT. A tract
                                    -- margin can exceed the difference someone
                                    -- is about to act on. NULL beats a wrong
                                    -- number: a ratio's MOE is NOT the ratio
                                    -- of the MOEs.
  derived     BOOLEAN  NOT NULL DEFAULT FALSE,
  method      TEXT,                 -- "block-weighted, bg -> cd"
  run_id      BIGINT   NOT NULL,
  PRIMARY KEY (geoid, level, vintage, measure_key, period),
  CONSTRAINT mv_unit_fk FOREIGN KEY (geoid, level, vintage)
    REFERENCES geo_unit (geoid, level, vintage) ON DELETE CASCADE,
  CONSTRAINT mv_def_fk  FOREIGN KEY (measure_key) REFERENCES measure_def,
  CONSTRAINT mv_run_fk  FOREIGN KEY (run_id)      REFERENCES ingest_run
);
CREATE INDEX mv_key_idx ON measure_value (measure_key, level, vintage);
CREATE INDEX mv_run_idx ON measure_value (run_id);


-- ============================================================================
-- BUCKET 2b — ELECTIONS
-- Precincts are NOT census geography. Their own tables, joined to the spine
-- through a crosswalk that carries its OWN vintage.
-- ============================================================================

CREATE TABLE precinct (
  src_id           TEXT     NOT NULL,   -- locally defined, UNSTABLE between elections
  county_geoid     TEXT     NOT NULL,   -- the anchor into the spine
  election_vintage SMALLINT NOT NULL,
  name             TEXT,
  geom             geometry(MultiPolygon, 4326),
  PRIMARY KEY (src_id, county_geoid, election_vintage),
  CONSTRAINT precinct_srid_chk CHECK (geom IS NULL OR ST_SRID(geom) = 4326)
);
CREATE INDEX precinct_gix        ON precinct USING GIST (geom);
CREATE INDEX precinct_county_idx ON precinct (county_geoid, election_vintage);
-- NOTE: no FK to geo_unit on county_geoid. A county's GEOID is stable but its
-- geo VINTAGE is not carried here, and an election's precincts must not be
-- deleted by a geography re-vintage. Resolved at read time.


CREATE TABLE precinct_result (
  src_id           TEXT     NOT NULL,
  county_geoid     TEXT     NOT NULL,
  election_vintage SMALLINT NOT NULL,
  office           TEXT     NOT NULL,   -- parsed from G24PREDXXX-style columns
  party            TEXT     NOT NULL,
  candidate        TEXT,
  votes            INTEGER  NOT NULL,
  PRIMARY KEY (src_id, county_geoid, election_vintage, office, party),
  CONSTRAINT pr_precinct_fk FOREIGN KEY (src_id, county_geoid, election_vintage)
    REFERENCES precinct ON DELETE CASCADE
);
CREATE INDEX pr_office_idx ON precinct_result (election_vintage, office);


-- TWO VINTAGES, BOTH IN THE KEY. Caught by drawing the ERD: this joins an
-- ELECTION vintage to a GEOGRAPHY vintage. One vintage column would silently
-- mix 2020 precincts into 2026 districts — invisible until a number is wrong.
CREATE TABLE precinct_crosswalk (
  src_id           TEXT     NOT NULL,
  county_geoid     TEXT     NOT NULL,
  election_vintage SMALLINT NOT NULL,
  geoid            TEXT     NOT NULL,
  level            TEXT     NOT NULL,
  geo_vintage      SMALLINT NOT NULL,
  pop_weight       REAL     NOT NULL,   -- block-weighted share of the precinct
  PRIMARY KEY (src_id, county_geoid, election_vintage, geoid, level, geo_vintage),
  CONSTRAINT pxw_precinct_fk FOREIGN KEY (src_id, county_geoid, election_vintage)
    REFERENCES precinct ON DELETE CASCADE,
  CONSTRAINT pxw_unit_fk FOREIGN KEY (geoid, level, geo_vintage)
    REFERENCES geo_unit (geoid, level, vintage) ON DELETE CASCADE
);
CREATE INDEX pxw_target_idx ON precinct_crosswalk (geoid, level, geo_vintage);


-- ============================================================================
-- BUCKET 6 — OPERATIONS (declared before entity: entity references app_user)
-- ============================================================================

CREATE TABLE app_user (
  id            BIGSERIAL PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,   -- how a HUMAN authors the whitelist row
  role          TEXT NOT NULL,          -- viewer|editor|enricher|admin
  oauth_sub     TEXT UNIQUE,            -- THE IDENTITY. Bound on first login.
  oauth_iss     TEXT,
  added_by      BIGINT REFERENCES app_user,   -- who admitted whom
  added_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ,
  disabled_at   TIMESTAMPTZ,            -- DISABLE, NEVER DELETE: six tables
                                        -- reference a user, so a row can
                                        -- never go. This is the off switch.
  CONSTRAINT app_user_role_chk CHECK (role IN ('viewer','editor','enricher','admin'))
);

-- A Google Workspace address can be reassigned when somebody leaves, so a
-- departed partner's email reissued to a new person would otherwise inherit
-- their access. Match on oauth_sub; the email is only the authoring handle.


CREATE TABLE config (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);


-- ============================================================================
-- BUCKET 3 — ENTITIES
-- ============================================================================

CREATE TABLE entity (
  id              BIGSERIAL PRIMARY KEY,
  kind            TEXT NOT NULL,        -- org|person
  name            TEXT NOT NULL,
  name_norm       TEXT NOT NULL,        -- for dedupe. Derived, mechanical.
  form            TEXT,                 -- 501c3|501c4|501c6|pac|union|coalition|informal
  ein             TEXT,
  filing_address  TEXT,                 -- NOT a home geography. See below.
  focus           TEXT,                 -- NTEE_CD. Coarse but sourced.

  -- ALIGNMENT IS A JUDGMENT, not a fact. No source asserts it. It stays a
  -- column rather than a tag because it is single-valued, exclusive, and a
  -- filter predicate on the core "friends and enemies here" query — but it
  -- now has to say WHO decided.
  alignment       TEXT,                 -- ally|neutral|opposed|unknown
  alignment_by    BIGINT REFERENCES app_user,
  alignment_at    TIMESTAMPTZ,
  alignment_note  TEXT,

  -- HOME GEOGRAPHY IS ASSIGNED AND FUZZY BY DESIGN. Indivisible Methuen sits
  -- at place; a labor council at county; a statewide coalition at state.
  --
  -- THE TRAP, enforced by column naming: a filing address is frequently a PO
  -- box or an accountant's office. No connector may ever derive home_geoid
  -- from filing_address. It is assigned by a human, or by an agent that cites.
  home_geoid       TEXT,
  home_level       TEXT,
  home_vintage     SMALLINT,
  home_confidence  TEXT,                -- stated|geocoded|inferred
  home_source_url  TEXT,                -- the citation the rule already required
  lon              DOUBLE PRECISION,
  lat              DOUBLE PRECISION,

  created_by      BIGINT NOT NULL REFERENCES app_user,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT entity_kind_chk CHECK (kind IN ('org','person')),
  CONSTRAINT entity_align_chk
    CHECK (alignment IS NULL OR alignment IN ('ally','neutral','opposed','unknown')),
  -- A re-vintage must not delete the organization, only forget where it sat.
  CONSTRAINT entity_home_fk FOREIGN KEY (home_geoid, home_level, home_vintage)
    REFERENCES geo_unit (geoid, level, vintage) ON DELETE SET NULL
);
CREATE INDEX entity_kind_align_idx ON entity (kind, alignment);
CREATE INDEX entity_home_idx       ON entity (home_geoid, home_level);
CREATE INDEX entity_name_norm_idx  ON entity (name_norm);
CREATE INDEX entity_ein_idx        ON entity (ein);


CREATE TABLE entity_contact (
  entity_id  BIGINT NOT NULL REFERENCES entity ON DELETE CASCADE,
  kind       TEXT   NOT NULL,           -- email|web|social|phone
  value      TEXT   NOT NULL,
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (entity_id, kind, value)
);
-- PUBLIC OFFICE CONTACT ONLY. The schema refuses home addresses, private
-- family members, and anything resembling a pressure list for a non-public
-- person. Structural, not a norms document that erodes under deadline.


CREATE TABLE entity_rel (
  from_entity   BIGINT NOT NULL REFERENCES entity ON DELETE CASCADE,
  to_entity     BIGINT NOT NULL REFERENCES entity ON DELETE CASCADE,
  rel           TEXT   NOT NULL,   -- member_of|affiliate|cosigned|employs|board_of|sponsored
  observed_from DATE,
  observed_to   DATE,
  PRIMARY KEY (from_entity, to_entity, rel)
);
CREATE INDEX entity_rel_to_idx ON entity_rel (to_entity, rel);


CREATE TABLE entity_keyword (
  entity_id BIGINT NOT NULL REFERENCES entity ON DELETE CASCADE,
  keyword   TEXT   NOT NULL,
  added_by  BIGINT NOT NULL REFERENCES app_user,
  PRIMARY KEY (entity_id, keyword)
);
CREATE INDEX entity_keyword_kw_idx ON entity_keyword (keyword);


-- Bill TEXT is stored from the start. Backfilling it later is expensive and
-- keeping it now is free — it is what cross-state model-legislation detection
-- will eventually run on.
CREATE TABLE bill (
  id            BIGSERIAL PRIMARY KEY,
  state_fips    TEXT NOT NULL,
  session       TEXT NOT NULL,
  identifier    TEXT NOT NULL,
  title         TEXT,
  subject       TEXT[],
  full_text     TEXT,
  introduced_at DATE,
  source_url    TEXT,
  run_id        BIGINT REFERENCES ingest_run,
  UNIQUE (state_fips, session, identifier)
);
CREATE INDEX bill_subject_idx ON bill USING GIN (subject);


-- ============================================================================
-- BUCKET 4 — CLAIMS
--
-- APPEND-ONLY. No UPDATE, no DELETE: an overwrite destroys the evidence
-- needed to settle the next disagreement.
--
-- In phase 1 the ONLY writer is ingest, with actor_type='import'. That costs
-- nothing now and means the human and agent writers of phase 3 bolt onto a
-- provenance chain that already exists, instead of retrofitting one under
-- live data.
--
-- field_current and contradiction are DELIBERATELY ABSENT. They are the
-- precedence rule and the review queue — the workflow that needs tuning.
-- ============================================================================

CREATE TABLE field_claim (
  id          BIGSERIAL PRIMARY KEY,
  entity_id   BIGINT NOT NULL REFERENCES entity ON DELETE CASCADE,
  field       TEXT   NOT NULL,
  value       TEXT,
  actor_type  TEXT   NOT NULL,   -- human|agent|import
  actor_ref   TEXT   NOT NULL,   -- user id | job id | ingest run id
  source_url  TEXT,
  excerpt     TEXT,
  confidence  TEXT   NOT NULL DEFAULT 'unverified',
  pinned      BOOLEAN NOT NULL DEFAULT FALSE,
  observed_at DATE,              -- when the fact was TRUE
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),  -- when WE learned it
  retracted   BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT fc_actor_chk CHECK (actor_type IN ('human','agent','import')),
  CONSTRAINT fc_conf_chk
    CHECK (confidence IN ('unverified','corroborated','verified','disputed')),
  -- Anything not asserted by a person must cite. Enforced, not advised.
  CONSTRAINT fc_cite_chk
    CHECK (actor_type = 'human' OR source_url IS NOT NULL)
);
CREATE INDEX fc_entity_idx ON field_claim (entity_id, field, retracted);

-- observed_at vs recorded_at keeps CHANGE apart from CONTRADICTION. An org
-- that moved offices in 2025 is a change: both claims are true, at different
-- times. Two sources disagreeing about the office TODAY is a contradiction.
-- Without both timestamps these are indistinguishable, and a review queue
-- that is mostly false positives is one nobody triages.


-- ============================================================================
-- BUCKET 5 — INFORMATION
-- ============================================================================

CREATE TABLE news_item (
  id           BIGSERIAL PRIMARY KEY,
  url          TEXT NOT NULL UNIQUE,    -- the dedupe key
  outlet       TEXT,
  title        TEXT,
  published_at TIMESTAMPTZ,
  retrieved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source       TEXT NOT NULL,           -- gdelt|user|manual
  tone         REAL,
  run_id       BIGINT REFERENCES ingest_run,
  CONSTRAINT news_source_chk CHECK (source IN ('gdelt','user','manual'))
);
CREATE INDEX news_published_idx ON news_item (published_at DESC);
CREATE INDEX news_source_idx    ON news_item (source);
-- 'manual' is a row from a hand-run SQL dump. It must stay distinguishable
-- from a GDELT row forever, which is what this column is for.


CREATE TABLE news_geo (
  news_id    BIGINT   NOT NULL REFERENCES news_item ON DELETE CASCADE,
  geoid      TEXT     NOT NULL,
  level      TEXT     NOT NULL,
  vintage    SMALLINT NOT NULL,
  -- THE USEFUL COLUMN. Coordinate resolution is mechanical; gazetteer
  -- name-matching is a guess. Keeping them apart makes "only the reliably
  -- geotagged stories" a WHERE clause instead of a judgment call — rather
  -- than averaging both into one confidence float.
  method     TEXT     NOT NULL,   -- point_in_polygon|gazetteer|manual
  confidence REAL,
  PRIMARY KEY (news_id, geoid, level, vintage),
  CONSTRAINT ng_unit_fk FOREIGN KEY (geoid, level, vintage)
    REFERENCES geo_unit (geoid, level, vintage) ON DELETE CASCADE,
  CONSTRAINT ng_method_chk CHECK (method IN ('point_in_polygon','gazetteer','manual'))
);
CREATE INDEX ng_geo_idx ON news_geo (geoid, level, vintage);
-- An article that fails to geotag is a KNOWN UNKNOWN, not an absence. The
-- drop count goes on ingest_run and is reported on screen, never swallowed.


CREATE TABLE news_entity_match (
  news_id   BIGINT NOT NULL REFERENCES news_item ON DELETE CASCADE,
  entity_id BIGINT NOT NULL REFERENCES entity    ON DELETE CASCADE,
  keyword   TEXT   NOT NULL,
  PRIMARY KEY (news_id, entity_id, keyword)
);


-- ============================================================================
-- BUCKET 4b — TAGS
-- Closed vocabulary, seeded from corpus/tags.yaml. Human interface in phase 2.
--
-- THE ONE RULE: tags are for RETRIEVAL, never for INFERENCE. Nothing scores
-- off a tag, nothing filters by one by default, nothing concludes anything
-- from one. Three organizers tagging 'astroturf-suspected' is not evidence.
-- ============================================================================

CREATE TABLE tag (
  slug          TEXT PRIMARY KEY,
  label         TEXT NOT NULL,
  category      TEXT NOT NULL,   -- issue|story-type|org-character|tactic
  description   TEXT NOT NULL,   -- what it MEANS. Not optional.
  agent_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  retired_at    TIMESTAMPTZ      -- RETIRE, never delete
);
-- agent_allowed: an agent may apply 'veterans-issue' from an article. It may
-- not apply 'astroturf-suspected', which is an accusation. Judgment tags are
-- human-only, and the line is drawn here rather than in a prompt. Nothing
-- reads this column until phase 3; it is one boolean and adding it later
-- would be a migration.


CREATE TABLE tag_assignment (
  subject_kind TEXT   NOT NULL,   -- entity|news_item
  subject_id   BIGINT NOT NULL,
  slug         TEXT   NOT NULL REFERENCES tag,
  actor_type   TEXT   NOT NULL,   -- human|agent|import
  actor_ref    TEXT   NOT NULL,
  source_url   TEXT,
  applied_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (subject_kind, subject_id, slug),
  CONSTRAINT ta_kind_chk  CHECK (subject_kind IN ('entity','news_item')),
  CONSTRAINT ta_actor_chk CHECK (actor_type IN ('human','agent','import')),
  CONSTRAINT ta_cite_chk  CHECK (actor_type = 'human' OR source_url IS NOT NULL)
);
-- THE RETRIEVAL INDEX: "every opposed org tagged astroturf-suspected".
CREATE INDEX ta_slug_idx ON tag_assignment (slug, subject_kind);

-- NO FOREIGN KEY ON subject_id, AND THAT IS NOT AN OVERSIGHT. The reference
-- is polymorphic on subject_kind, so Postgres cannot enforce it. A trigger or
-- a periodic sweep is the only integrity check available here. Saying so
-- beats pretending otherwise.


-- ============================================================================
-- BUCKET 6b — QUEUE AND PER-USER STATE
-- The task TABLE stays; the queue MACHINERY (leases, heartbeats, crash
-- recovery) waits for a crash that actually loses work.
-- ============================================================================

CREATE TABLE task (
  id             BIGSERIAL PRIMARY KEY,
  type           TEXT NOT NULL,     -- enrich_org|enrich_person|refresh_geo|digest
  target_kind    TEXT,
  target_id      BIGINT,
  requested_by   BIGINT NOT NULL REFERENCES app_user,
  state          TEXT NOT NULL DEFAULT 'queued',  -- queued|running|done|failed|cancelled
  queued_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at     TIMESTAMPTZ,
  finished_at    TIMESTAMPTZ,
  deliver_to     TEXT,
  deliver_at     TIME,
  result_ref     TEXT,              -- where the output landed. Without it a
                                    -- finished run is unreachable from its task.
  cost_usd       NUMERIC(8,4),
  failure_reason TEXT,
  dedupe_key     TEXT
);
-- THE PARTIAL UNIQUE INDEX *IS* THE DEDUPE RULE. A second request for pending
-- work collides and joins the existing task. People press the button twice.
CREATE UNIQUE INDEX task_dedupe_idx ON task (dedupe_key)
  WHERE state IN ('queued','running');
CREATE INDEX task_state_idx ON task (state, queued_at);


-- NO FOREIGN KEY on geoid, deliberately. A favorite carries no vintage, so
-- there is no geo_unit row to point at — and a bookmark SHOULD survive a
-- boundary re-vintage rather than being cascaded away. Resolved at read time
-- against the current vintage.
CREATE TABLE favorite (
  user_id BIGINT NOT NULL REFERENCES app_user ON DELETE CASCADE,
  geoid   TEXT   NOT NULL,
  level   TEXT   NOT NULL,
  PRIMARY KEY (user_id, geoid, level)
);


CREATE TABLE layout (
  user_id   BIGINT   NOT NULL REFERENCES app_user ON DELETE CASCADE,
  widget    TEXT     NOT NULL,   -- the slug; widget-contract §2
  grp       TEXT     NOT NULL,
  col       SMALLINT,
  ord       SMALLINT,
  collapsed BOOLEAN  NOT NULL DEFAULT FALSE,
  PRIMARY KEY (user_id, widget)
);
-- A slug in saved state but absent from the registry is IGNORED silently; one
-- in the registry but absent from state appears at the end of its group. That
-- is what makes shipping a new widget a non-event for existing users.


-- A TRANSCRIPT, NOT A MEMORY. Nothing is embedded and nothing is retrieved
-- across sessions; the database remains the only durable knowledge.
-- Unused until the chat surface lands in phase 3.
CREATE TABLE conversation (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES app_user ON DELETE CASCADE,
  title      TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);


CREATE TABLE message (
  id              BIGSERIAL PRIMARY KEY,
  conversation_id BIGINT NOT NULL REFERENCES conversation ON DELETE CASCADE,
  role            TEXT   NOT NULL,   -- user|assistant|tool
  body            TEXT,
  tool_calls      JSONB,
  tokens_in       INTEGER,
  tokens_out      INTEGER,
  cost_usd        NUMERIC(8,4),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX message_conv_idx ON message (conversation_id, created_at);
-- Token spend lives here: it is how a per-user budget is enforced.


-- ============================================================================
-- MATERIALIZED VIEWS
--
-- Refresh order matters, and getting it wrong leaves a half-stale database
-- that looks fine:
--
--   geo_unit, geo_geom  ->  geo_containment  (the only spatial job)
--                                 |
--   measure_value  ->  geo_profile           |
--                      entity_geo  <---------+
--
-- entity_geo depends on geo_containment, so A GEOGRAPHY RE-VINTAGE
-- INVALIDATES ENTITY REACH. New district boundaries silently change which
-- organizations cover which places, and nothing tells you unless the refresh
-- order is enforced.
-- ============================================================================

-- THE DISCOVERY ENGINE. "veteran share >= 8%, income <= $65k, swung R by > 5"
-- is a B-tree scan over this and TOUCHES NO GEOMETRY AT ALL. Geometry joins in
-- only to draw the answer.
--
-- Race columns come from B03002, which crosses Hispanic origin with race
-- correctly. B02001 alone double-counts and pushes totals past 100%.
--
-- CAVEAT: max(...) collapses multiple periods for one measure. True today
-- because exactly one ACS release is loaded. REVISIT WHEN A SECOND LANDS —
-- this will need the latest period per measure, not an aggregate.
CREATE MATERIALIZED VIEW geo_profile AS
SELECT
  u.geoid, u.level, u.vintage, u.name, u.state_fips, u.legal_status,
  max(v.value) FILTER (WHERE v.measure_key = 'total_population')        AS population,
  max(v.value) FILTER (WHERE v.measure_key = 'median_household_income') AS median_income,
  max(v.value) FILTER (WHERE v.measure_key = 'median_age')              AS median_age,
  max(v.value) FILTER (WHERE v.measure_key = 'pct_bachelors')           AS pct_bachelors,
  max(v.value) FILTER (WHERE v.measure_key = 'pct_veteran')             AS pct_veteran,
  max(v.value) FILTER (WHERE v.measure_key = 'pct_uninsured')           AS pct_uninsured,
  max(v.value) FILTER (WHERE v.measure_key = 'pct_white_nh')            AS pct_white_nh,
  max(v.value) FILTER (WHERE v.measure_key = 'pct_hispanic')            AS pct_hispanic,
  max(v.value) FILTER (WHERE v.measure_key = 'pct_black_nh')            AS pct_black_nh,
  max(v.value) FILTER (WHERE v.measure_key = 'pct_asian_nh')            AS pct_asian_nh,
  max(v.value) FILTER (WHERE v.measure_key = 'swing_2020_2024')         AS swing_2020_2024,
  max(v.value) FILTER (WHERE v.measure_key = 'turnout_2024')            AS turnout_2024
FROM geo_unit u
LEFT JOIN measure_value v
  ON v.geoid = u.geoid AND v.level = u.level AND v.vintage = u.vintage
GROUP BY u.geoid, u.level, u.vintage, u.name, u.state_fips, u.legal_status;

CREATE UNIQUE INDEX geo_profile_pk_idx   ON geo_profile (geoid, level, vintage);
CREATE INDEX geo_profile_income_idx      ON geo_profile (level, vintage, median_income);
CREATE INDEX geo_profile_veteran_idx     ON geo_profile (level, vintage, pct_veteran);
CREATE INDEX geo_profile_swing_idx       ON geo_profile (level, vintage, swing_2020_2024);
CREATE INDEX geo_profile_name_idx        ON geo_profile (level, vintage, name);


-- What makes the organizations scope toggle a plain join.
-- 'based'  = the org sits here.   'covers' = the org's home contains here.
-- So Methuen returns Indivisible Methuen AND the statewide coalition, with no
-- geometry touched. The relation column is the toggle.
CREATE MATERIALIZED VIEW entity_geo AS
  SELECT e.id AS entity_id, e.home_geoid AS geoid, e.home_level AS level,
         e.home_vintage AS vintage, 'based'::TEXT AS relation
  FROM entity e
  WHERE e.home_geoid IS NOT NULL
UNION ALL
  SELECT e.id, c.child_geoid, c.child_level, c.vintage, 'covers'
  FROM entity e
  JOIN geo_containment c
    ON c.parent_geoid = e.home_geoid
   AND c.parent_level = e.home_level
   AND c.vintage      = e.home_vintage;

CREATE INDEX entity_geo_geo_idx    ON entity_geo (geoid, level, vintage, relation);
CREATE INDEX entity_geo_entity_idx ON entity_geo (entity_id);


-- ============================================================================
-- SEEDS
-- ============================================================================

-- The local development user. Role 'admin' so every screen is reachable.
-- Replaced by the OAuth whitelist when auth lands; harmless to leave.
INSERT INTO app_user (email, role, added_at)
VALUES ('bryancwinter@gmail.com', 'admin', now())
ON CONFLICT (email) DO NOTHING;

INSERT INTO config (key, value) VALUES
  ('geo_vintage',      '2023'),
  ('acs_period',       '2019-2023'),
  ('default_state_fips','25')
ON CONFLICT (key) DO NOTHING;

-- The nine ACS measures the demographic profile widget renders.
-- 'levels' is what lets a filter bar grey out a level WITH A REASON instead of
-- returning an empty map.
INSERT INTO measure_def (measure_key, label, source, table_id, universe, unit, levels) VALUES
  ('total_population',        'Total population',          'acs5', 'B01003', 'Total population', 'count',
     ARRAY['state','county','cousub','place','tract','bg','cd','sldu','sldl']),
  ('median_household_income', 'Median household income',   'acs5', 'B19013', 'Households',       'usd',
     ARRAY['state','county','cousub','place','tract','bg','cd','sldu','sldl']),
  ('median_age',              'Median age',                'acs5', 'B01002', 'Total population', 'years',
     ARRAY['state','county','cousub','place','tract','bg','cd','sldu','sldl']),
  ('pct_bachelors',           'Bachelor''s degree or higher','acs5','B15003', 'Population 25+',  'pct',
     ARRAY['state','county','cousub','place','tract','bg','cd','sldu','sldl']),
  ('pct_veteran',             'Veteran share',             'acs5', 'B21001', 'Civilian pop 18+', 'pct',
     ARRAY['state','county','cousub','place','tract','bg','cd','sldu','sldl']),
  ('pct_white_nh',            'White, non-Hispanic',       'acs5', 'B03002', 'Total population', 'pct',
     ARRAY['state','county','cousub','place','tract','bg','cd','sldu','sldl']),
  ('pct_hispanic',            'Hispanic or Latino',        'acs5', 'B03002', 'Total population', 'pct',
     ARRAY['state','county','cousub','place','tract','bg','cd','sldu','sldl']),
  ('pct_black_nh',            'Black, non-Hispanic',       'acs5', 'B03002', 'Total population', 'pct',
     ARRAY['state','county','cousub','place','tract','bg','cd','sldu','sldl']),
  ('pct_asian_nh',            'Asian, non-Hispanic',       'acs5', 'B03002', 'Total population', 'pct',
     ARRAY['state','county','cousub','place','tract','bg','cd','sldu','sldl'])
ON CONFLICT (measure_key) DO NOTHING;

-- pct_uninsured, swing_2020_2024 and turnout_2024 are referenced by
-- geo_profile and NOT seeded: the first needs B27001 and the other two need
-- RDH precinct returns. They read NULL until those connectors run, which is
-- the honest state rather than a zero.

-- ============================================================================
-- End. 28 tables, 2 materialized views.
-- ============================================================================
