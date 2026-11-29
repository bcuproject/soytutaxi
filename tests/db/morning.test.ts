// Early-morning allocation from where drivers start, driver emergency details, hotel QR codes.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_DRIVERS, DEMO_OPERATOR_ID, DEMO_STAFF } from "@shared/domain/fixtures.ts";
import { DB_URL } from "./pgStore.ts";

let pool: pg.Pool;
const byName = (n: string) => DEMO_DRIVERS.find((d) => d.fullName.startsWith(n))!.id;
const [MARTIN, DIEGO, JAVIER] = ["Martín", "Diego", "Javier"].map(byName);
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
const fails = (p: Promise<unknown>) => p.then(() => "ok", (e: Error) => e.message);
const booking = async (ref: string) => (await q("select * from bookings where reference = $1", [ref]))[0];
let seq = 0;
/** A needs_driver to-airport booking (sedan, Recoleta) picked up at a local time `days` days from today. */
async function job(days: number, hhmm: string) {
  const ref = `STT-MOR${String(++seq).padStart(3, "0")}`;
  const b = await booking("STT-DEM007");
  const at = `((now() at time zone 'America/Argentina/Buenos_Aires')::date + ${days} + time '${hhmm}') at time zone 'America/Argentina/Buenos_Aires'`;
  const quote = (await q(`insert into quotes (operator_id, session_hash, source, kind, direction, airport_id, zone_id, vehicle_class, passengers, large_bags, carry_on, pickup_at, journey, fare, amount_minor, currency, fare_rule_id, fare_rule_version, policy_id, expires_at)
    select operator_id, 'm', source, kind, direction, airport_id, zone_id, vehicle_class, passengers, large_bags, carry_on, ${at}, journey, fare, amount_minor, currency, fare_rule_id, fare_rule_version, policy_id, expires_at
    from quotes where id = $1 returning id`, [b.quote_id]))[0].id;
  await q(`insert into bookings (operator_id, reference, source, quote_id, passenger_id, direction, airport_id, zone_id, pickup_place, dropoff_place, passengers, large_bags, carry_on, vehicle_class, agreed_pickup_at, est_duration_min, state, payment_mode, collection_state, amount_minor, currency, policy_id, locale, status_token_hash, status_token_expires_at, idempotency_key, request_hash)
    select operator_id, $2, source, $3, passenger_id, direction, airport_id, zone_id, pickup_place, dropoff_place, passengers, large_bags, carry_on, vehicle_class, ${at}, est_duration_min, 'needs_driver', 'pay_on_pickup_cash', collection_state, amount_minor, currency, policy_id, locale, 'x', now() + interval '9 days', 'mor-' || $2, 'x'
    from bookings where id = $1`, [b.id, ref, quote]);
  return booking(ref);
}
const openOffers = async (id: string) => (await q("select driver_id, expires_at from booking_offers where booking_id = $1 and status = 'open'", [id]));
const home = (driver: string, lat: number, lng: number) =>
  as(ADMIN, "select admin_driver_private_set($1, $2::jsonb) as r", [driver, JSON.stringify({ homeAddress: "Calle 123", homeLat: lat, homeLng: lng, kinName: "Ana", kinPhone: "+5491100000000", kinRelation: "hermana" })]);

beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 10 });
  for (const s of DEMO_STAFF) {
    await q("insert into auth.users (id, email) values ($1, $2)", [s.userId, s.email]);
    await q("select app.grant_role_by_email('soytutaxi', $1, $2)", [s.email, s.role]);
  }
  await q("update bookings set board_hold = true where reference like 'STT-DEM%' and state = 'needs_driver'");
  await q("delete from driver_availability");
  await q("update drivers set on_shift = false");
  await q(`update policies set config = config || '{"instant_dispatch": true, "morning_allocation": true, "morning_offer_at": "00:00"}'::jsonb where operator_id = $1`, [DEMO_OPERATOR_ID]);
});
afterAll(async () => { await pool?.end(); });

describe("driver emergency details", () => {
  it("admins save them; the area is worked out; dispatchers can't read them", async () => {
    const r = await home(DIEGO, -34.588, -58.393);              // Recoleta
    expect(r).toMatchObject({ homeAddress: "Calle 123", kinName: "Ana", homeArea: "Recoleta" });
    await home(JAVIER, -34.562, -58.456);                        // Belgrano
    await home(MARTIN, -34.425, -58.58);                         // Tigre
    expect(await fails(as(DISPATCHER, "select admin_driver_private_get($1) as r", [DIEGO]))).toBe("forbidden");
    expect(await as(DISPATCHER, "select count(*)::int as r from driver_private")).toBe(0);   // RLS
    expect(await as(ADMIN, "select count(*)::int as r from driver_private")).toBe(3);
  });
});

describe("morning allocation", () => {
  it("not before the evening offers open, and the instant rounds leave it alone", async () => {
    await q(`update policies set config = config || '{"morning_offer_at": "23:59"}'::jsonb where operator_id = $1`, [DEMO_OPERATOR_ID]);
    await q("update drivers set on_shift = true where id = $1", [JAVIER]);   // someone on shift: instant would reach them
    const b = await job(2, "05:30");
    await q("select app.escalate_board()");
    expect(await openOffers(b.id)).toEqual([]);
    await q(`update policies set config = config || '{"morning_offer_at": "00:00"}'::jsonb where operator_id = $1`, [DEMO_OPERATOR_ID]);
    await q("update drivers set on_shift = false");
    await q("update bookings set board_hold = true where id = $1", [b.id]);
  });

  it("offers to ONE driver: the one who starts nearest (home), with a longer time to answer", async () => {
    const b = await job(1, "05:30");
    await q("select app.escalate_board()");
    const open = await openOffers(b.id);
    expect(open.map((o: { driver_id: string }) => o.driver_id)).toEqual([DIEGO]);
    const mins = (new Date(open[0].expires_at).getTime() - Date.now()) / 60000;
    expect(mins).toBeGreaterThan(40);
    expect(await booking(b.reference)).toMatchObject({ morning_state: "offering", morning_rounds: 1 });
  });

  it("dispatch sees the ranking with areas and drive times, never addresses", async () => {
    const b = await booking("STT-MOR002");
    const r = await as(DISPATCHER, "select dispatch_morning_candidates($1) as r", [b.id]);
    expect(r).toMatchObject({ morning: true, enabled: true, managed: true });
    const names = r.candidates.map((c: { name: string }) => c.name);
    expect(names.indexOf("Diego Romero")).toBeLessThan(names.indexOf("Javier Benítez"));
    expect(names.indexOf("Javier Benítez")).toBeLessThan(names.indexOf("Martín Gómez"));
    expect(r.candidates[0]).toMatchObject({ area: "Recoleta", start: "home", feasible: true, offered: true });
    expect(JSON.stringify(r)).not.toContain("Calle 123");
  });

  it("declined → the next nearest; a driver busy until just before can't be picked", async () => {
    const b = await booking("STT-MOR002");
    // Javier is on a trip that frees up 5 minutes before this pickup, far away at EZE: he can't make it.
    const other = await job(1, "04:00");
    await q(`insert into assignments (operator_id, booking_id, driver_id, vehicle_id, state, occupied, claim_source)
             select operator_id, $1, $2, app.driver_vehicle_at($2, agreed_pickup_at), 'confirmed',
                    tstzrange(agreed_pickup_at, $3::timestamptz - interval '5 minutes', '[)'), 'staff' from bookings where id = $1`,
      [other.id, JAVIER, b.agreed_pickup_at]);
    await q("update bookings set state = 'confirmed' where id = $1", [other.id]);
    await q("update booking_offers set status = 'declined' where booking_id = $1 and status = 'open'", [b.id]);
    const c = await q("select driver_id, start_kind, feasible from app.morning_candidates((select b from bookings b where id = $1))", [b.id]);
    expect(c.find((x: { driver_id: string }) => x.driver_id === JAVIER)).toMatchObject({ start_kind: "previous_job", feasible: false });
    await q("select app.escalate_board()");
    expect((await openOffers(b.id)).map((o: { driver_id: string }) => o.driver_id)).toEqual([MARTIN]);
  });

  it("nobody left: handed to the usual rounds (drivers on shift) and dispatch is alerted", async () => {
    const b = await booking("STT-MOR002");
    // everyone feasible says no
    for (let i = 0; i < 6; i++) {
      await q("update booking_offers set status = 'declined' where booking_id = $1 and status = 'open'", [b.id]);
      await q("select app.escalate_board()");
      if ((await booking(b.reference)).morning_state === "exhausted") break;
    }
    expect((await booking(b.reference)).morning_state).toBe("exhausted");
    expect(await q("select 1 from exceptions where booking_id = $1 and kind = 'morning_no_driver'", [b.id])).toHaveLength(1);
    // Javier's earlier trip is cancelled and he comes on shift: the usual nearest-on-shift round reaches him
    await q("update assignments set state = 'released' where driver_id = $1", [JAVIER]);
    await q("update drivers set on_shift = true where id = $1", [JAVIER]);
    await q("select app.escalate_board()");
    expect((await openOffers(b.id)).map((o: { driver_id: string }) => o.driver_id)).toContain(JAVIER);
  });

  it("outside the morning window nothing changes (instant rounds as before)", async () => {
    await q("update drivers set on_shift = true where id = $1", [DIEGO]);
    const b = await job(1, "11:00");
    await q("select app.escalate_board()");
    expect((await booking(b.reference)).morning_state).toBeNull();
    expect((await openOffers(b.id)).map((o: { driver_id: string }) => o.driver_id)).toContain(DIEGO);
  });
});

describe("morning allocation and timetables", () => {
  it("a driver whose shift starts after they'd have to leave home isn't picked; one who starts earlier is", async () => {
    await q("update booking_offers set status = 'expired' where status = 'open'");
    await q("update drivers set on_shift = false");
    const b = await job(1, "05:30");
    await q("update booking_offers set status = 'expired' where booking_id = $1 and status = 'open'", [b.id]);
    await q("update bookings set morning_state = null, morning_rounds = 0 where id = $1", [b.id]);
    const days = [0, 1, 2, 3, 4, 5, 6];
    // Diego lives ~9 min away but only starts at 05:25 (would have to leave ~05:21); Javier starts at 04:00
    await as(ADMIN, "select driver_timetable_set($1::jsonb, $2) as r", [JSON.stringify({ shifts: days.map((w) => ({ weekday: w, start: "05:25", end: "14:00" })) }), DIEGO]);
    await as(ADMIN, "select driver_timetable_set($1::jsonb, $2) as r", [JSON.stringify({ shifts: days.map((w) => ({ weekday: w, start: "04:00", end: "12:00" })) }), JAVIER]);
    await q("update assignments set state = 'released' where driver_id = $1", [JAVIER]);
    const c = await q("select driver_id from app.morning_candidates((select b from bookings b where id = $1))", [b.id]);
    const ids = c.map((x: { driver_id: string }) => x.driver_id);
    expect(ids).not.toContain(DIEGO);
    expect(ids[0]).toBe(JAVIER);
  });
});

describe("hotel QR codes", () => {
  it("staff make a code; the public lookup shows only the hotel; a booking is tagged, not billed", async () => {
    const acc = await as(ADMIN, "select admin_save_account(null, 'Hotel Alvear', 'hotel', null, null, null, 'Av. Alvear 1891', 0, 30, true, null) as r");
    const qr = await as(DISPATCHER, "select account_qr_set($1, 'recoleta', -34.5875, -58.3895) as r", [acc]);
    expect(qr.qrCode).toMatch(/^[a-z0-9]{10}$/);
    const h = (await q("select hotel_by_code($1) as r", [qr.qrCode.toUpperCase()]))[0].r;
    expect(h).toEqual({ code: qr.qrCode, name: "Hotel Alvear", kind: "hotel", address: "Av. Alvear 1891", zoneCode: "recoleta", lat: -34.5875, lng: -58.3895 });
    expect((await q("select hotel_by_code('nope12') as r"))[0].r).toBeNull();
    const b = await job(3, "14:00");
    expect((await q("select booking_set_referral($1, $2) as r", [b.id, qr.qrCode]))[0].r).toBe(true);
    expect(await booking(b.reference)).toMatchObject({ referral_account_id: acc, account_id: null });
    const list = await as(DISPATCHER, "select account_qr_list() as r");
    expect(list.find((a: { name: string }) => a.name === "Hotel Alvear")).toMatchObject({ qrCode: qr.qrCode, referralsTotal: 1, zoneCode: "recoleta" });
  });
});
