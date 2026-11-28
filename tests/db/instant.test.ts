// Instant dispatch: a booking that reaches dispatch is offered at once, nearest first, to drivers ON shift only.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_DRIVERS, DEMO_OPERATOR_ID } from "@shared/domain/fixtures.ts";
import { DB_URL } from "./pgStore.ts";

let pool: pg.Pool;
const DID = DEMO_DRIVERS.map((d) => d.id);
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows);
const booking = async (ref: string) => (await q("select * from bookings where reference = $1", [ref]))[0];
let seq = 0;
/** New needs_driver booking cloned from a demo booking, picked up `hours` from now. */
async function job(fromRef: string, hours: number) {
  const ref = `STT-INS${String(++seq).padStart(3, "0")}`;
  const b = await booking(fromRef);
  const quote = (await q(`insert into quotes (operator_id, session_hash, source, kind, direction, airport_id, zone_id, vehicle_class, passengers, large_bags, carry_on, pickup_at, journey, fare, amount_minor, currency, fare_rule_id, fare_rule_version, policy_id, expires_at)
    select operator_id, 'b', source, kind, direction, airport_id, zone_id, vehicle_class, passengers, large_bags, carry_on, now() + make_interval(mins => $2), journey, fare, amount_minor, currency, fare_rule_id, fare_rule_version, policy_id, expires_at
    from quotes where id = $1 returning id`, [b.quote_id, Math.round(hours * 60)]))[0].id;
  await q(`insert into bookings (operator_id, reference, source, quote_id, passenger_id, direction, airport_id, zone_id, pickup_place, dropoff_place, passengers, large_bags, carry_on, vehicle_class, flight_designator, flight_local_arrival_date, agreed_pickup_at, est_duration_min, state, payment_mode, collection_state, amount_minor, currency, policy_id, locale, status_token_hash, status_token_expires_at, idempotency_key, request_hash)
    select operator_id, $2, source, $3, passenger_id, direction, airport_id, zone_id, pickup_place, dropoff_place, passengers, large_bags, carry_on, vehicle_class, flight_designator, flight_local_arrival_date, now() + make_interval(mins => $4), est_duration_min, 'needs_driver', payment_mode, collection_state, amount_minor, currency, policy_id, locale, 'x', now() + interval '9 days', 'board-' || $2, 'x'
    from bookings where id = $1`, [b.id, ref, quote, Math.round(hours * 60)]);
  return booking(ref);
}


beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 10 });
  await q("update bookings set board_hold = true where reference like 'STT-DEM%' and state = 'needs_driver'");
  // No schedules at all (like real drivers who just send GPS), everyone off shift.
  await q("delete from driver_availability");
  await q("update drivers set on_shift = false");
  await q("update policies set config = config || '{\"instant_dispatch\": true}'::jsonb where operator_id = $1", [DEMO_OPERATOR_ID]);
});
afterAll(async () => { await pool?.end(); });

describe("instant dispatch", () => {
  it("nobody on shift: the booking waits (no offers to drivers who sent END)", async () => {
    const b = await job("STT-DEM001", 72);
    expect(await q("select 1 from booking_offers where booking_id = $1", [b.id])).toEqual([]);
  });

  it("a driver on shift with no schedule gets a 3-day-ahead booking at once; off-shift drivers don't", async () => {
    await q("update drivers set on_shift = true where id = $1", [DID[0]]);
    const b = await job("STT-DEM001", 72);
    const offers = await q("select driver_id, status from booking_offers where booking_id = $1", [b.id]);
    expect(offers).toEqual([{ driver_id: DID[0], status: "open" }]);
    expect(await q("select 1 from outbox_jobs where kind = 'notify.driver.offer' and payload->>'booking_id' = $1", [b.id])).toHaveLength(1);
    expect((await booking(b.reference)).auto_dispatch).toBe(true);
  });

  it("the next round (cron) reaches a driver who came on shift later", async () => {
    const b = (await q("select * from bookings where reference like 'STT-INS%' order by created_at limit 1"))[0];
    await q("update drivers set on_shift = true where id = $1", [DID[2]]);
    await q("update booking_offers set status = 'expired' where booking_id = $1", [b.id]);
    await q("select app.escalate_board()");
    const open = await q("select driver_id from booking_offers where booking_id = $1 and status = 'open'", [b.id]);
    expect(open.map((r: { driver_id: string }) => r.driver_id)).toContain(DID[2]);
  });
});
