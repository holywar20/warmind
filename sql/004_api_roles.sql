-- ============================================================================
-- Warmind — migration 004 · the API's two roles ( TASK-5282, plan 191 step 4.a )
--
-- Seam D8 ( demo-architecture.html ): the API reads through a READ-ONLY role
-- and writes through a NARROW write role, both with a statement timeout.
-- Neither may write app_user.activated — that is the §02 gate property,
-- enforced here by grant, not by discipline.
--
--   warmind_api_read   SELECT, nothing else. Every GET handler.
--   warmind_api_write  subscription claim / cancel, click-to-enable on
--                      source_config, and the sign-in columns of app_user.
--                      Nothing on entity, bill, raw_fetch, ingest_run.
--
-- warmind_app stays what it is: the INGEST runtime ( it must write entity,
-- raw_fetch, ingest_run ). The API never connects as it.
--
-- Roles are cluster-wide and survive `migrate --reset`, so creation tolerates
-- the role existing. Grants are per-schema and are re-established in full.
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'warmind_api_read') THEN
    CREATE ROLE warmind_api_read LOGIN PASSWORD 'warmind_dev';   -- DEV ONLY, see 002
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'warmind_api_write') THEN
    CREATE ROLE warmind_api_write LOGIN PASSWORD 'warmind_dev';  -- DEV ONLY, see 002
  END IF;
END
$$;

-- Statement timeout, held by the ROLE so it applies whatever the client
-- forgets to send. db.ts sends the same value per connection as well.
ALTER ROLE warmind_api_read  SET statement_timeout = '5s';
ALTER ROLE warmind_api_write SET statement_timeout = '5s';

REVOKE ALL ON ALL TABLES    IN SCHEMA public FROM warmind_api_read, warmind_api_write;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM warmind_api_read, warmind_api_write;
GRANT USAGE ON SCHEMA public TO warmind_api_read, warmind_api_write;

-- ---------------------------------------------------------------- read role
GRANT SELECT ON ALL TABLES IN SCHEMA public TO warmind_api_read;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES    FROM warmind_api_read, warmind_api_write;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM warmind_api_read, warmind_api_write;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO warmind_api_read;
-- The write role gets NO default privileges: a new table is closed to it until
-- a migration says otherwise. That is what "narrow" means.

-- --------------------------------------------------------------- write role
-- subscription: claim and cancel. Cancelling is an UPDATE of cancelled_at; a
-- row is never deleted, and the slot cap stays the partial unique index.
GRANT SELECT ON subscription TO warmind_api_write;
GRANT INSERT (user_id, slot, connector, jurisdiction, endpoint) ON subscription TO warmind_api_write;
GRANT UPDATE (cancelled_at) ON subscription TO warmind_api_write;
GRANT USAGE ON SEQUENCE subscription_id_seq TO warmind_api_write;

-- source_config: click-to-enable turns a CONFIGURED state on and off. Adding a
-- state is a seeded INSERT by migration, never the API ( §04 ).
GRANT SELECT ON source_config TO warmind_api_write;
GRANT UPDATE (enabled, enabled_by, enabled_at) ON source_config TO warmind_api_write;

-- app_user: the sign-in path ( step 7 ) — bind a Google identity, stamp a
-- login. NOT activated, activated_by, activated_at, developer or role.
GRANT SELECT ON app_user TO warmind_api_write;
GRANT INSERT (email, oauth_sub, oauth_iss, last_login_at) ON app_user TO warmind_api_write;
GRANT UPDATE (oauth_sub, oauth_iss, last_login_at) ON app_user TO warmind_api_write;
GRANT USAGE ON SEQUENCE app_user_id_seq TO warmind_api_write;

-- ============================================================================
-- End of 004.
-- ============================================================================
