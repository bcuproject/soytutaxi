// Despacho → Cobros: the payments test-mode switch (finance/admin set it; dispatch can only read it).
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_STAFF } from "@shared/domain/fixtures.ts";
import { DB_URL } from "./pgStore.ts";

let pool: pg.Pool;
const DISPATCHER = DEMO_STAFF[1].userId, FINANCE = DEMO_STAFF[2].userId;
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows);
async function as(sub: string, sql: string, params: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query("begin"); await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [sub]);
    const r = await c.query(sql, params); await c.query("commit"); return r.rows[0]?.r;
  } catch (e) { await c.query("rollback").catch(() => {}); throw e; } finally { c.release(); }
}
beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 3 });
  await q(`insert into auth.users (id, email) values ($1,$2),($3,$4)`, [DISPATCHER, DEMO_STAFF[1].email, FINANCE, DEMO_STAFF[2].email]);
  await q("select app.grant_role_by_email('soytutaxi', $1, 'dispatcher')", [DEMO_STAFF[1].email]);
  await q("select app.grant_role_by_email('soytutaxi', $1, 'finance')", [DEMO_STAFF[2].email]);
});
afterAll(async () => { await pool?.end(); });

describe("payments test mode switch", () => {
  it("finance turns it on and off; dispatch can read but not change it; the payments function sees it", async () => {
    expect(await as(FINANCE, "select payments_test_mode_set(true) as r")).toMatchObject({ testMode: true });
    expect((await q("select pay_test_mode() as on"))[0].on).toBe(true);
    expect(await as(DISPATCHER, "select payments_test_mode_get() as r")).toMatchObject({ testMode: true });
    await expect(as(DISPATCHER, "select payments_test_mode_set(false) as r")).rejects.toThrow(/forbidden/);
    expect(await as(FINANCE, "select payments_test_mode_set(false) as r")).toMatchObject({ testMode: false });
    expect((await q("select pay_test_mode() as on"))[0].on).toBe(false);
    expect((await q("select count(*)::int n from audit_log where action = 'payments.test_mode'"))[0].n).toBe(2);
  });
});
