// Migration 002's grants, proven AS THE RESTRICTED ROLES ( TASK-5277 ).
//
// The superuser would pass every one of these whatever the grants said, so
// each assertion connects as warmind_app ( DATABASE_URL ) or warmind_debug
// ( DATABASE_URL_DEBUG ). Needs `db-up` and `warmind-migrate` first.
//
// Every write that is expected to SUCCEED runs inside a transaction that is
// rolled back, so the suite leaves the database as it found it.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import '../src/env.js';
import { requireEnv } from '../src/env.js';

const INSUFFICIENT_PRIVILEGE = '42501';
const ROLLBACK = new Error('rollback');

let app: postgres.Sql;
let debug: postgres.Sql;
let systemId: string;

/** Run `fn` in a transaction and always roll it back. Rethrows anything but our sentinel. */
async function inRollback(sql: postgres.Sql, fn: (tx: postgres.TransactionSql) => Promise<unknown>) {
  try {
    await sql.begin(async (tx) => {
      await fn(tx);
      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
}

beforeAll(async () => {
  app = postgres(requireEnv('DATABASE_URL'), { max: 1, onnotice: () => {} });
  debug = postgres(requireEnv('DATABASE_URL_DEBUG'), { max: 1, onnotice: () => {} });
  const [row] = await app<{ id: string }[]>`SELECT id FROM app_user WHERE email = 'system@warmind.invalid'`;
  if (!row) throw new Error('system principal not seeded — has migration 002 run?');
  systemId = row.id;
});

afterAll(async () => {
  await app?.end({ timeout: 5 });
  await debug?.end({ timeout: 5 });
});

describe('connected as the right roles', () => {
  it('DATABASE_URL is warmind_app and DATABASE_URL_DEBUG is warmind_debug', async () => {
    const [a] = await app<{ u: string }[]>`SELECT current_user AS u`;
    const [d] = await debug<{ u: string }[]>`SELECT current_user AS u`;
    expect(a!.u).toBe('warmind_app');
    expect(d!.u).toBe('warmind_debug');
  });
});

describe('warmind_app cannot raise the gate', () => {
  it('UPDATE app_user SET activated = true is refused by Postgres', async () => {
    await expect(
      app`UPDATE app_user SET activated = true WHERE id = ${systemId}`,
    ).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
  });

  it('activated_by, activated_at and developer are refused too', async () => {
    for (const col of ['activated_by', 'activated_at', 'developer'] as const) {
      const value = col === 'activated_at' ? new Date() : col === 'developer' ? true : systemId;
      await expect(
        app`UPDATE app_user SET ${app(col)} = ${value} WHERE id = ${systemId}`,
      ).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    }
  });

  it('INSERT naming activated is refused — a row cannot be born activated', async () => {
    await expect(
      app`INSERT INTO app_user (email, activated) VALUES ('escalate@warmind.invalid', true)`,
    ).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
  });

  it('the revoke was column-scoped: UPDATE disabled_at still succeeds', async () => {
    await inRollback(app, async (tx) => {
      const res = await tx`UPDATE app_user SET disabled_at = now() WHERE id = ${systemId}`;
      expect(res.count).toBe(1);
    });
  });

  it('a self-signup INSERT succeeds and lands unactivated', async () => {
    await inRollback(app, async (tx) => {
      const [row] = await tx<{ activated: boolean; developer: boolean; role: string }[]>`
        INSERT INTO app_user (email, oauth_sub, oauth_iss)
        VALUES ('signup@warmind.invalid', 'sub-test', 'https://accounts.google.com')
        RETURNING activated, developer, role`;
      expect(row).toEqual({ activated: false, developer: false, role: 'viewer' });
    });
  });
});

describe('ingest can write as the system principal', () => {
  it('inserts an entity with created_by = system and home_geoid NULL', async () => {
    await inRollback(app, async (tx) => {
      const [row] = await tx<{ home_geoid: string | null }[]>`
        INSERT INTO entity (kind, name, name_norm, created_by, source, source_id, source_jurisdiction)
        VALUES ('person', 'Test Person', 'test person', ${systemId},
                'openstates', 'ocd-person/00000000-test', 'MA')
        RETURNING home_geoid`;
      expect(row!.home_geoid).toBeNull();
    });
  });
});

describe('warmind_debug is read-only', () => {
  it('can SELECT', async () => {
    const rows = await debug`SELECT connector, jurisdiction, enabled FROM source_config`;
    expect(rows).toContainEqual({ connector: 'openstates', jurisdiction: 'MA', enabled: true });
  });

  it('cannot INSERT, UPDATE or DELETE', async () => {
    await expect(debug`INSERT INTO config (key, value) VALUES ('x', 'y')`)
      .rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    await expect(debug`UPDATE config SET value = value`)
      .rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    await expect(debug`DELETE FROM config`)
      .rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
  });
});

describe('structure from 002', () => {
  it('the partial unique indexes on subscription exist', async () => {
    const rows = await debug<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE tablename = 'subscription' AND indexname IN ('subscription_slot_idx', 'subscription_once_idx')`;
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.indexdef).toMatch(/UNIQUE/);
      expect(r.indexdef).toMatch(/WHERE \(cancelled_at IS NULL\)/);
    }
  });

  it('entity and bill carry the provenance columns and UNIQUE (source, source_id)', async () => {
    const cols = await debug<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_name IN ('entity', 'bill')
        AND column_name IN ('source', 'source_id', 'source_jurisdiction')`;
    expect(cols).toHaveLength(6);
    const uq = await debug<{ conname: string }[]>`
      SELECT conname FROM pg_constraint
      WHERE contype = 'u' AND conname IN ('entity_source_uq', 'bill_source_uq')`;
    expect(uq).toHaveLength(2);
  });
});
