-- ============================================================================
-- Warmind — migration 005 · the flush guard ( TASK-5393 )
--
-- `map` flushes and refills the presented layer with a scoped
-- DELETE FROM entity. Until now every entity child was ON DELETE CASCADE, so
-- a refill silently destroyed ANNOTATION — field_claim ( append-only by
-- design ), entity_keyword and news_entity_match — along with the presented
-- rows. This re-points those three to ON DELETE RESTRICT: a flush that would
-- delete annotation now FAILS, the fill rolls back, and the previous surface
-- stands. map.ts turns the violation into a failed run with a readable reason.
--
-- THIS IS THE GUARD, NOT THE FIX. The fix is re-keying annotation to the
-- durable ( source, source_id ) identity instead of the ephemeral entity.id,
-- and that is a separate ruling ( Bryan ). Until then, annotating a presented
-- entity blocks its jurisdiction from refilling — loudly, on purpose.
--
-- Two things this file deliberately does NOT cover:
--   * entity.alignment / alignment_by / alignment_at / alignment_note live ON
--     the entity row, so no constraint can protect them. map.ts preflights.
--   * tag_assignment ( subject_kind = 'entity' ) has no FK at all — it is
--     polymorphic ( see 001 ). map.ts preflights that too.
--
-- Left as CASCADE, deliberately:
--   * entity_contact — presented layer; it is flushed and refilled with entity.
--   * entity_rel — sponsorships are presented and refilled with entity.
--     WARNING: HAND-AUTHORED RELS ( member_of, affiliate, cosigned, employs,
--     board_of ) ARE NOT SAFE UNDER THIS. A rel a person wrote between two
--     presented entities is deleted by the next refill without complaint. If
--     anyone starts authoring rels, they need the same treatment as the three
--     tables below, or the re-key.
--
-- Constraint names are READ from pg_constraint, never guessed: 001 declared
-- these inline, so their names are whatever Postgres minted. Exactly one FK
-- from each table to entity is expected; anything else aborts the migration.
-- ============================================================================

DO $$
DECLARE
  t      TEXT;
  found  INT;
  conname_old TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['field_claim', 'entity_keyword', 'news_entity_match'] LOOP
    SELECT count(*), min(c.conname) INTO found, conname_old
    FROM pg_constraint c
    WHERE c.contype = 'f'
      AND c.conrelid = t::regclass
      AND c.confrelid = 'entity'::regclass;

    IF found <> 1 THEN
      RAISE EXCEPTION '005: expected exactly one FK from % to entity, found %', t, found;
    END IF;

    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', t, conname_old);
    EXECUTE format(
      'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (entity_id) REFERENCES entity (id) ON DELETE RESTRICT',
      t, t || '_entity_restrict_fk');
  END LOOP;
END
$$;

-- Constraint changes touch no grants; 002's table-level grants still hold.

-- ============================================================================
-- End of 005.
-- ============================================================================
