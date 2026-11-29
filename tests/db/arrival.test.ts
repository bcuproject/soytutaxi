// Airport arrivals: landed message → passenger updates (immigration / baggage / outside + door) → driver,
// and the driver's waiting spot → passenger.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_DRIVERS, DEMO_OPERATOR_ID, DEMO_STAFF } from "@shared/domain/fixtures.ts";
import { DB_URL } from "./pgStore.ts";

let pool: pg.Pool;
const DU = DEMO_DRIVERS.map((_, i) => `88888888-0000-4000-8000-00000000000${i + 1}`);
const DID = DEMO_DRIVERS.map((d) => d.id);
const LUCIA = DEMO_DRIVERS.findIndex((d) => d.fullName === "Lucía Fernández");
const CARLA = DEMO_DRIVERS.findIndex((d) => d.fullName === "Carla Medina");
const DISPATCHER = DEMO_STAFF[1].userId, FINANCE = DEMO_STAFF[2].userId;
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows);
const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: Error) => e.message);

async function as(sub: string, sql: string, params: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [sub]);
    const r = await c.query(sql, params);
    await c.query("commit");
    return r.rows[0]?.r;
  } catch (e) { await c.query("rollback").catch(() => {}); throw e; } finally { c.release(); }
}
const bk = async (ref: string) => (await q("select * from bookings where reference = $1", [ref]))[0];
const outbox = async (bookingId: string, kind: string) => q("select payload from outbox_jobs where kind = $1 and payload ->> 'booking_id' = $2", [kind, bookingId]);

beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 5 });
  await q(`insert into auth.users (id, email) values ($1,$2),($3,$4)`, [DISPATCHER, DEMO_STAFF[1].email, FINANCE, DEMO_STAFF[2].email]);
  await q("select app.grant_role_by_email('soytutaxi', $1, 'dispatcher')", [DEMO_STAFF[1].email]);
  await q("select app.grant_role_by_email('soytutaxi', $1, 'finance')", [DEMO_STAFF[2].email]);
  for (const i of [LUCIA, CARLA]) {
    await q("insert into auth.users (id, email) values ($1, $2)", [DU[i], `driver${i + 1}@demo.test`]);
    await q("select app.link_driver_by_email($1, $2)", [DID[i], `driver${i + 1}@demo.test`]);
  }
});
afterAll(async () => { await pool?.end(); });

describe("airport arrivals", () => {
  it("landing message goes out once, when the flight lands or the expected landing time has passed", async () => {
    const b = await bk("STT-DEM002");                     // EZE → city, confirmed, Lucía
    expect(await q("select app.queue_landed($1) as n", [new Date(new Date(b.agreed_pickup_at).getTime() - 3 * 3600_000)])).toEqual([{ n: 0 }]);
    // Flight tracking says "landed" early → sent now.
    await q("update bookings set flight_status = 'landed' where id = $1", [b.id]);
    expect((await q("select app.queue_landed($1) as n", [new Date(new Date(b.agreed_pickup_at).getTime() - 2 * 3600_000)]))[0].n).toBe(1);
    expect((await q("select app.queue_landed() as n"))[0].n).toBe(0);                     // only once
    expect(await outbox(b.id, "notify.passenger.landed")).toHaveLength(1);
    expect((await bk("STT-DEM002")).arrival_status).toBe("landed");
    // Without tracking: expected landing = pickup − arrival buffer.
    const c = await bk("STT-DEM005");                     // to the airport: never
    expect((await q("select app.queue_landed($1) as n", [new Date(new Date(c.agreed_pickup_at).getTime())]))[0].n).toBe(0);
  });

  it("passenger updates (WhatsApp and status page) reach the driver; double taps are ignored", async () => {
    const b = await bk("STT-DEM002");
    const r1 = (await q("select wa_arrival($1, '+5491155550002', $2, 'immigration') as r", [DEMO_OPERATOR_ID, b.id]))[0].r;
    expect(r1).toMatchObject({ status: "immigration", replay: false });
    expect((await q("select wa_arrival($1, '+5491155550002', $2, 'immigration') as r", [DEMO_OPERATOR_ID, b.id]))[0].r.replay).toBe(true);
    expect(await code(q("select wa_arrival($1, '+5491100000000', $2, 'baggage')", [DEMO_OPERATOR_ID, b.id]))).toBe("booking_not_found");   // someone else's phone
    const r2 = (await q("select passenger_arrival('STT-DEM002', $1, 'outside', '  Puerta 5  ') as r", [b.status_token_hash]))[0].r;
    expect(r2).toMatchObject({ status: "outside", door: "Puerta 5" });
    expect(await code(q("select passenger_arrival('STT-DEM002', 'wrong', 'outside')"))).toBe("booking_not_found");
    expect(await code(q("select passenger_arrival('STT-DEM002', $1, 'teleported')", [b.status_token_hash]))).toBe("invalid_arrival_status");
    expect(await outbox(b.id, "notify.driver.arrival")).toHaveLength(2);

    const ctx = (await q("select wa_notification_context('notify.driver.arrival', $1) as r", [{ booking_id: b.id }]))[0].r;
    expect(ctx.arrival).toMatchObject({ status: "outside", door: "Puerta 5" });
    const mine = await as(DU[LUCIA], "select driver_arrivals() as r");
    expect(Object.values(mine)).toEqual([expect.objectContaining({ status: "outside", door: "Puerta 5" })]);
    expect(await as(DU[CARLA], "select driver_arrivals() as r")).toEqual({});           // not Carla's job
    const st = (await q("select get_booking_status('STT-DEM002', $1) as r", [b.status_token_hash]))[0].r;
    expect(st.arrival).toMatchObject({ status: "outside", door: "Puerta 5" });
  });

  it("driver tells the passenger where they wait; staff can enter updates; others can't", async () => {
    const b = await bk("STT-DEM002");
    const [s] = await q("select id from assignments where booking_id = $1 and state = 'confirmed'", [b.id]);
    expect(await as(DU[LUCIA], "select driver_set_spot($1, 'Puerta 5 · cartel azul') as r", [s.id])).toMatchObject({ spot: "Puerta 5 · cartel azul", replay: false });
    expect(await as(DU[LUCIA], "select driver_set_spot($1, 'Puerta 5 · cartel azul') as r", [s.id])).toMatchObject({ replay: true });
    expect(await code(as(DU[CARLA], "select driver_set_spot($1, 'x')", [s.id]))).toBe("job_not_found");
    expect(await outbox(b.id, "notify.passenger.driver_spot")).toHaveLength(1);
    expect((await q("select get_booking_status('STT-DEM002', $1) as r", [b.status_token_hash]))[0].r.arrival.driverSpot).toBe("Puerta 5 · cartel azul");

    expect(await as(DISPATCHER, "select dispatch_arrival($1, 'baggage') as r", [b.id])).toMatchObject({ status: "baggage", door: "Puerta 5" });
    expect(await code(as(FINANCE, "select dispatch_arrival($1, 'baggage')", [b.id]))).toBe("forbidden");
    const all = await as(DISPATCHER, "select dispatch_arrivals() as r");
    expect(all[b.id]).toMatchObject({ status: "baggage", spot: "Puerta 5 · cartel azul" });
    const c = await bk("STT-DEM005");
    expect(await code(as(DISPATCHER, "select dispatch_arrival($1, 'outside')", [c.id]))).toBe("not_airport_pickup");
  });
});
