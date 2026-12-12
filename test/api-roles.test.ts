// Seam D8, proven AS THE API's ROLES ( TASK-5282 ). Needs db-up and
// warmind-migrate ( 004 ). The pools come from connectApi() — the same code
// the server uses — so a misconfigured URL fails here, not in a demo.
//
// A single shared superuser connection would pass every read in this file and
// fail the refusals. That is the point of them.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import '../src/env.js';
import { API_READ_ROLE, API_WRITE_ROLE, closeApi, connectApi, type Db } from '../src/db.js';

const INSUFFICIENT_PRIVILEGE = '42501';
const ROLLBACK = new Error('rollback');

let db: Db;
let systemId: string;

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
  db = connectApi(1);
  const [row] = await db.read<{ id: string }[]>`SELECT id FROM app_user WHERE email = 'system@warmind.invalid'`;
  if (!row) throw new Error('system principal not seeded — has migration 002 run?');
  systemId = row.id;
});

afterAll(async () => {
  if (db) await closeApi(db);
});

describe('the pools connect as the API roles', () => {
  it('read is warmind_api_read, write is warmind_api_write — neither superuser', async () => {
    const [r] = await db.read<{ u: string; su: boolean }[]>`SELECT current_user AS u, rolsuper AS su FROM pg_roles WHERE rolname = current_user`;
    const [w] = await db.write<{ u: string; su: boolean }[]>`SELECT current_user AS u, rolsuper AS su FROM pg_roles WHERE rolname = current_user`;
    expect(r).toEqual({ u: API_READ_ROLE, su: false });
    expect(w).toEqual({ u: API_WRITE_ROLE, su: false });
  });

  it('both carry a statement timeout', async () => {
    const [r] = await db.read<{ t: string }[]>`SELECT current_setting('statement_timeout') AS t`;
    const [w] = await db.write<{ t: string }[]>`SELECT current_setting('statement_timeout') AS t`;
    expect(r!.t).toBe('5s');
    expect(w!.t).toBe('5s');
  });
});

describe('the read role is read-only, by Postgres', () => {
  it('can SELECT the presented layer', async () => {
    const rows = await db.read`SELECT connector, jurisdiction FROM source_config`;
    expect(rows.length).toBeGreaterThan(0);
  });

  it('an INSERT is refused with a privilege error, not accepted', async () => {
    await expect(db.read`INSERT INTO config (key, value) VALUES ('api-read-probe', 'x')`)
      .rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    await expect(
      db.read`INSERT INTO subscription (user_id, slot, connector, jurisdiction, endpoint)
              VALUES (${systemId}, 1, 'openstates', 'MA', 'people')`,
    ).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
  });

  it('UPDATE and DELETE are refused too', async () => {
    await expect(db.read`UPDATE source_config SET enabled = enabled`).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    await expect(db.read`DELETE FROM entity WHERE false`).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
  });

  it('cannot raise the gate', async () => {
    await expect(db.read`UPDATE app_user SET activated = true WHERE id = ${systemId}`)
      .rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
  });
});

describe('the write role is narrow', () => {
  it('can claim and cancel a subscription', async () => {
    await inRollback(db.write, async (tx) => {
      const [s] = await tx<{ id: string }[]>`
        INSERT INTO subscription (user_id, slot, connector, jurisdiction, endpoint)
        VALUES (${systemId}, 1, 'openstates', 'MA', 'people') RETURNING id`;
      const res = await tx`UPDATE subscription SET cancelled_at = now() WHERE id = ${s!.id}`;
      expect(res.count).toBe(1);
    });
  });

  it('can flip enabled on a configured state, but not reconfigure it', async () => {
    await inRollback(db.write, async (tx) => {
      const res = await tx`
        UPDATE source_config SET enabled = enabled, enabled_by = ${systemId}, enabled_at = now()
        WHERE connector = 'openstates' AND jurisdiction = 'MA'`;
      expect(res.count).toBe(1);
    });
    await expect(db.write`UPDATE source_config SET os_jurisdiction = 'x' WHERE false`)
      .rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    await expect(db.write`INSERT INTO source_config (connector, jurisdiction, os_jurisdiction) VALUES ('openstates', 'ZZ', 'x')`)
      .rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
  });

  it('cannot write activated, activated_by, activated_at, developer or role — by UPDATE or INSERT', async () => {
    for (const col of ['activated', 'activated_by', 'activated_at', 'developer', 'role'] as const) {
      const value =
        col === 'activated' || col === 'developer' ? true
        : col === 'activated_at' ? new Date()
        : col === 'role' ? 'admin'
        : systemId;
      await expect(db.write`UPDATE app_user SET ${db.write(col)} = ${value} WHERE id = ${systemId}`)
        .rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    }
    await expect(db.write`INSERT INTO app_user (email, activated) VALUES ('escalate@warmind.invalid', true)`)
      .rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
  });

  it('a sign-up INSERT succeeds and lands unactivated', async () => {
    await inRollback(db.write, async (tx) => {
      const [row] = await tx<{ activated: boolean; developer: boolean }[]>`
        INSERT INTO app_user (email, oauth_sub, oauth_iss, last_login_at)
        VALUES ('api-signup@warmind.invalid', 'sub-api-test', 'https://accounts.google.com', now())
        RETURNING activated, developer`;
      expect(row).toEqual({ activated: false, developer: false });
    });
  });

  it('cannot touch the ingested layer', async () => {
    await expect(db.write`DELETE FROM entity WHERE false`).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    await expect(db.write`INSERT INTO raw_fetch (run_id, connector, endpoint, source_url, http_status, body) VALUES (1, 'x', 'x', 'x', 200, '{}')`)
      .rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
  });
});
