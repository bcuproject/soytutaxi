// Mercado Pago test mode: the full prepaid flow without credentials, against PostgreSQL.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_STAFF } from "@shared/domain/fixtures.ts";
import { simulatedMp } from "@shared/payments/simulator.ts";
import { checkout, processPaymentJobs, simulatePay, type PayDb } from "@shared/payments/service.ts";
import { ApiError } from "@shared/api/store.ts";
import { DB_URL } from "./pgStore.ts";

let pool: pg.Pool;
const [ADMIN, DISPATCHER] = [DEMO_STAFF[0].userId, DEMO_STAFF[1].userId];
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows);
async function as<T = any>(sub: string, sql: string, params: unknown[] = []): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin"); await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [sub]);
    const r = await c.query(sql, params); await c.query("commit"); return r.rows[0]?.r as T;
  } catch (e) { await c.query("rollback").catch(() => {}); throw e; } finally { c.release(); }
}
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: Error) => (e instanceof ApiError ? e.code : e.message));
const booking = async (ref: string) => (await q("select * from bookings where reference = $1", [ref]))[0];
async function rpc<T = any>(fn: string, args: Record<string, unknown>): Promise<T> {
  const keys = Object.keys(args);
  try {
    const rows = await q(`select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")}) as r`, keys.map((k) => args[k]));
    return rows[0].r as T;
  } catch (e: any) {
    if (/^[a-z_]+$/.test(e.message)) throw new ApiError(Number(e.detail) || 400, e.message, e.message);
    throw e;
  }
}

const TOKEN = "status-token-for-tests-0123456789";
const payDb: PayDb = {
  checkoutContext: (ref, h) => rpc("pay_checkout_context", { p_reference: ref, p_token_hash: h }),
  createAttempt: (b, amount, cur, fare, fareCur, fx, exp) => rpc("pay_attempt_create", { p_booking: b, p_amount: amount, p_currency: cur, p_fare_amount: fare, p_fare_currency: fareCur, p_fx: fx, p_expires: exp }),
  attemptReady: async (id, pref, url, ok) => { await rpc("pay_attempt_ready", { p_attempt: id, p_preference: pref, p_url: url, p_ok: ok }); },
  record: (a, p, s, amt, cur, at) => rpc("pay_record", { p_attempt: a, p_provider_payment_id: p, p_status: s, p_amount: amt, p_currency: cur, p_approved_at: at }),
  inboxClaim: async () => true,
  inboxDone: async () => {},
  outboxClaim: async (limit) => q("select * from pay_outbox_claim($1)", [limit]),
  outboxFinish: async (job, ok, error, final) => { await rpc("wa_outbox_finish", { p_job: job, p_ok: ok, p_error: error, p_final: final }); },
  refundContext: (id) => rpc("pay_refund_context", { p_refund: id }),
  refundSet: async (id, state, pid, error) => { await rpc("pay_refund_set", { p_refund: id, p_state: state, p_provider_refund_id: pid, p_error: error }); },
};
const APP = "https://app.test/soytutaxi";
const deps = { db: payDb, mp: simulatedMp(APP), simulated: true, publicAppUrl: APP, notificationUrl: "https://x/functions/v1/payments/webhook" };

beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 10 });
  for (const s of DEMO_STAFF) {
    await q("insert into auth.users (id, email) values ($1, $2)", [s.userId, s.email]);
    await q("select app.grant_role_by_email('soytutaxi', $1, $2)", [s.email, s.role]);
  }
  await q(`update bookings set status_token_hash = $1, status_token_expires_at = now() + interval '9 days' where reference = 'STT-DEM003'`,
    [createHash("sha256").update(TOKEN).digest("hex")]);
  await as(ADMIN, "select admin_set_payment_settings('ARS', '{\"USD\": 1450}') as r");
});
afterAll(async () => { await pool?.end(); });

describe("Mercado Pago test mode", () => {
  it("is read from the newest policy and is off by default", async () => {
    expect((await q("select pay_test_mode() as r"))[0].r).toBe(false);
    await q("update policies set config = config || '{\"payments_enabled\": true, \"payments_test_mode\": true}'::jsonb");
    expect((await q("select pay_test_mode() as r"))[0].r).toBe(true);
  });

  it("checkout sends the passenger to the test page with the locked peso amount", async () => {
    expect((await booking("STT-DEM003")).state).toBe("held");
    const { url } = await checkout(deps, "STT-DEM003", TOKEN);
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe(`${APP}/pago-prueba`);
    const [a] = await q("select a.* from payment_attempts a join bookings b on b.id = a.booking_id where b.reference = 'STT-DEM003'");
    expect(u.searchParams.get("a")).toBe(a.id);
    expect(u.searchParams.get("r")).toBe("STT-DEM003");
    expect(u.searchParams.get("t")).toBe(TOKEN);
    expect(u.searchParams.get("amt")).toBe(a.amount_minor);
    expect(u.searchParams.get("cur")).toBe("ARS");
    expect(u.searchParams.get("back")).toBe(`${APP}/reserva/STT-DEM003?t=${TOKEN}&pago=1`);
  });

  it("only the booking's own live attempt with its status token can be paid; off when test mode is off", async () => {
    const [a] = await q("select a.id from payment_attempts a join bookings b on b.id = a.booking_id where b.reference = 'STT-DEM003'");
    expect(await code(simulatePay({ ...deps, simulated: false }, "STT-DEM003", TOKEN, a.id, true))).toBe("not_found");
    expect(await code(simulatePay(deps, "STT-DEM003", "wrong-token-xxxxxxxxxxxxxxxx", a.id, true))).toBe("booking_not_found");
    expect(await code(simulatePay(deps, "STT-DEM003", TOKEN, "00000000-0000-4000-8000-000000000000", true))).toBe("attempt_expired");
    void DISPATCHER;
  });

  it("a rejected test payment keeps the driver held; the next press opens a new attempt", async () => {
    const [a] = await q("select a.id from payment_attempts a join bookings b on b.id = a.booking_id where b.reference = 'STT-DEM003'");
    expect((await simulatePay(deps, "STT-DEM003", TOKEN, a.id, false)).outcome).not.toBe("confirmed");
    expect((await booking("STT-DEM003")).state).toBe("held");
    const { url } = await checkout(deps, "STT-DEM003", TOKEN);
    expect(new URL(url).searchParams.get("a")).not.toBe(a.id);
  });

  it("an approved test payment confirms the trip and notifies the passenger; a cancel refunds it at once", async () => {
    const { url } = await checkout(deps, "STT-DEM003", TOKEN);
    const attempt = new URL(url).searchParams.get("a")!;
    expect(await simulatePay(deps, "STT-DEM003", TOKEN, attempt, true)).toEqual({ outcome: "confirmed" });
    const b = await booking("STT-DEM003");
    expect(b).toMatchObject({ state: "confirmed", collection_state: "collected" });
    expect((await q("select count(*)::int as n from outbox_jobs where kind = 'notify.passenger.confirmed' and payload->>'booking_id' = $1", [b.id]))[0].n).toBe(1);
    const [p] = await q("select provider_payment_id, amount_minor from payments where booking_id = $1 and is_fare_payment", [b.id]);
    expect(p.provider_payment_id).toMatch(/^SIM-/);
    expect(await code(simulatePay(deps, "STT-DEM003", TOKEN, attempt, true))).toBe("already_paid");

    const r = await as(DISPATCHER, "select dispatch_refund($1, $2, 'Prueba de reembolso') as r", [b.id, Number(p.amount_minor)]);
    expect(await processPaymentJobs(deps)).toEqual({ done: 1, failed: 0 });
    const [rf] = await q("select state, provider_refund_id from refunds where id = $1", [r.refundId]);
    expect(rf.state).toBe("completed");
    expect(rf.provider_refund_id).toMatch(/^SIM-REF-/);
  });
});
