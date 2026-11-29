// "I'm here": landed command, GPS pin and pickup-point QR codes.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_DRIVERS, DEMO_OPERATOR_ID, DEMO_STAFF } from "@shared/domain/fixtures.ts";
import { DB_URL } from "./pgStore.ts";

let pool: pg.Pool;
const DU = DEMO_DRIVERS.map((_, i) => `88888888-0000-4000-8000-00000000000${i + 1}`);
const DID = DEMO_DRIVERS.map((d) => d.id);
const LUCIA = DEMO_DRIVERS.findIndex((d) => d.fullName === "Lucía Fernández");
const DISPATCHER = DEMO_STAFF[1].userId, FINANCE = DEMO_STAFF[2].userId;
const PHONE = "+5491155550002";
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows);
const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: Error) => e.message);
async function as(sub: string, sql: string, params: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query("begin"); await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [sub]);
    const r = await c.query(sql, params); await c.query("commit"); return r.rows[0]?.r;
  } catch (e) { await c.query("rollback").catch(() => {}); throw e; } finally { c.release(); }
}
const bk = async (ref: string) => (await q("select * from bookings where reference = $1", [ref]))[0];

beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 5 });
  await q(`insert into auth.users (id, email) values ($1,$2),($3,$4)`, [DISPATCHER, DEMO_STAFF[1].email, FINANCE, DEMO_STAFF[2].email]);
  await q("select app.grant_role_by_email('soytutaxi', $1, 'dispatcher')", [DEMO_STAFF[1].email]);
  await q("select app.grant_role_by_email('soytutaxi', $1, 'finance')", [DEMO_STAFF[2].email]);
  await q("insert into auth.users (id, email) values ($1, $2)", [DU[LUCIA], "lucia@demo.test"]);
  await q("select app.link_driver_by_email($1, $2)", [DID[LUCIA], "lucia@demo.test"]);
  // Lucía's airport pickup (DEM002) is "now": 30 minutes from now.
  await q("update bookings set agreed_pickup_at = now() + interval '30 minutes' where reference = 'STT-DEM002'");
});
afterAll(async () => { await pool?.end(); });

describe("I'm here", () => {
  it("finds the passenger's trip happening now by phone", async () => {
    const t = (await q("select wa_current_trip($1, $2) as r", [DEMO_OPERATOR_ID, PHONE]))[0].r;
    expect(t).toMatchObject({ reference: "STT-DEM002", direction: "from_airport", driverName: "Lucía" });
    expect((await q("select wa_current_trip($1, '+5491100000000') as r", [DEMO_OPERATOR_ID]))[0].r).toBeNull();
  });

  it("typed 'landed' tells the driver and stops the automatic landing message; never moves a later status back", async () => {
    const b = await bk("STT-DEM002");
    expect((await q("select wa_arrival($1, $2, $3, 'landed') as r", [DEMO_OPERATOR_ID, PHONE, b.id]))[0].r).toMatchObject({ status: "landed", replay: false });
    expect((await bk("STT-DEM002")).landed_notified_at).not.toBeNull();
    expect((await q("select app.queue_landed() as n"))[0].n).toBe(0);
    expect((await q("select count(*)::int as n from outbox_jobs where kind = 'notify.driver.arrival' and payload ->> 'booking_id' = $1", [b.id]))[0].n).toBe(1);
    await q("select wa_arrival($1, $2, $3, 'baggage')", [DEMO_OPERATOR_ID, PHONE, b.id]);
    expect((await q("select wa_arrival($1, $2, $3, 'landed') as r", [DEMO_OPERATOR_ID, PHONE, b.id]))[0].r).toMatchObject({ status: "baggage", replay: true });
  });

  it("a GPS pin goes to the driver (map link) and counts as 'outside' at the airport", async () => {
    const b = await bk("STT-DEM002");
    const r = (await q("select wa_passenger_pin($1, $2, $3, -34.8156, -58.5349, 'Ezeiza Terminal A') as r", [DEMO_OPERATOR_ID, PHONE, b.id]))[0].r;
    expect(r).toMatchObject({ driverTold: true, place: "Ezeiza Terminal A" });
    expect(await code(q("select wa_passenger_pin($1, '+5491100000000', $2, -34.8, -58.5)", [DEMO_OPERATOR_ID, b.id]))).toBe("booking_not_found");
    expect(await code(q("select wa_passenger_pin($1, $2, $3, 200, -58.5)", [DEMO_OPERATOR_ID, PHONE, b.id]))).toBe("invalid_location");
    const after = await bk("STT-DEM002");
    expect([after.arrival_status, after.arrival_door, after.passenger_lat]).toEqual(["outside", "Ezeiza Terminal A", -34.8156]);
    const ctx = (await q("select wa_notification_context('notify.driver.passenger_pin', $1) as r", [{ booking_id: b.id }]))[0].r;
    expect(ctx.arrival.pin).toMatchObject({ lat: -34.8156, lng: -58.5349, place: "Ezeiza Terminal A" });
    const mine = await as(DU[LUCIA], "select driver_arrivals() as r");
    expect(Object.values(mine)[0]).toMatchObject({ pin: { place: "Ezeiza Terminal A" } });
  });

  it("pickup-point QR: staff create it; scanning tells the driver the exact point (web link or WhatsApp)", async () => {
    expect(await code(as(FINANCE, "select pickup_point_save($1)", [{ kind: "airport_bay", name: "Bahía A3", lat: -34.8155, lng: -58.5348 }]))).toBe("forbidden");
    expect(await code(as(DISPATCHER, "select pickup_point_save($1)", [{ kind: "airport_bay", name: "Bahía A3", lat: -34.8, lng: -58.5, airport: "XXX" }]))).toBe("airport_not_found");
    const pt = await as(DISPATCHER, "select pickup_point_save($1) as r", [{ kind: "airport_bay", name: "Bahía A3", detail: "Terminal A, puerta 5", airport: "EZE", lat: -34.8155, lng: -58.5348 }]);
    expect(pt.code).toMatch(/^[a-f0-9]{10}$/);
    expect((await q("select pickup_point_public($1) as r", [pt.code]))[0].r).toMatchObject({ name: "Bahía A3", kind: "airport_bay", airport: "EZE" });
    expect((await q("select pickup_point_public($1) as r", [pt.code]))[0].r.operatorId).toBeUndefined();

    const b = await bk("STT-DEM002");
    const web = (await q("select passenger_at_point('STT-DEM002', $1, $2) as r", [b.status_token_hash, pt.code]))[0].r;
    expect(web).toMatchObject({ place: "Bahía A3 · Terminal A, puerta 5", driverTold: true, lat: -34.8155 });
    expect(await code(q("select passenger_at_point('STT-DEM002', $1, 'nosuchcode1')", [b.status_token_hash]))).toBe("point_not_found");
    const wa = (await q("select wa_at_point($1, $2, $3) as r", [DEMO_OPERATOR_ID, PHONE, pt.code]))[0].r;
    expect(wa.place).toBe("Bahía A3 · Terminal A, puerta 5");
    expect(await code(q("select wa_at_point($1, '+5491100000000', $2)", [DEMO_OPERATOR_ID, pt.code]))).toBe("no_current_trip");
    const list = await as(DISPATCHER, "select pickup_points_list() as r");
    expect(list[0]).toMatchObject({ name: "Bahía A3", scans30d: 2, active: true });
    // A hotel's booking QR works as a pickup point too.
    await q("insert into accounts (operator_id, name, address, qr_code, pickup_lat, pickup_lng) values ($1, 'Hotel Alvear', 'Av. Alvear 1891', 'hotelqr001', -34.5875, -58.3895)", [DEMO_OPERATOR_ID]);
    expect((await q("select pickup_point_public('hotelqr001') as r"))[0].r).toMatchObject({ kind: "hotel", lat: -34.5875 });
  });
});
