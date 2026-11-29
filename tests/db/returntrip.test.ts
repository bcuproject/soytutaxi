// Return trip booked with the outbound one: linked with the outbound's status token, same passenger only.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DB_URL } from "./pgStore.ts";

let pool: pg.Pool;
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows);
beforeAll(async () => { execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" }); pool = new pg.Pool({ connectionString: DB_URL, max: 3 }); });
afterAll(async () => { await pool?.end(); });

describe("return trips", () => {
  it("links the return to the outbound booking once, only with the outbound's token and the same passenger", async () => {
    const [o] = await q("select * from bookings where reference = 'STT-DEM002'");
    // A fresh booking for the same passenger (the return), with its own quote.
    const [qt] = await q(`insert into quotes (operator_id, session_hash, source, kind, direction, airport_id, zone_id, vehicle_class, passengers, large_bags, carry_on, pickup_at, journey, fare, amount_minor, currency, fare_rule_id, fare_rule_version, policy_id, expires_at)
      select operator_id, 'ret', source, kind, direction, airport_id, zone_id, vehicle_class, passengers, large_bags, carry_on, pickup_at, journey, fare, amount_minor, currency, fare_rule_id, fare_rule_version, policy_id, expires_at
      from quotes where id = $1 returning id`, [o.quote_id]);
    const [r] = await q(`insert into bookings (operator_id, reference, source, quote_id, passenger_id, direction, airport_id, zone_id, pickup_place, dropoff_place, passengers, large_bags, carry_on, vehicle_class, agreed_pickup_at, est_duration_min, state, payment_mode, collection_state, amount_minor, currency, policy_id, locale, status_token_hash, status_token_expires_at, idempotency_key, request_hash)
      select operator_id, 'STT-RET001', source, $2, passenger_id, 'to_airport', airport_id, zone_id, dropoff_place, pickup_place, passengers, large_bags, carry_on, vehicle_class, agreed_pickup_at + interval '3 days', est_duration_min, 'needs_driver', payment_mode, collection_state, amount_minor, currency, policy_id, locale, 'r', now() + interval '1 day', 'return-trip-test-0001', 'x'
      from bookings where id = $1 returning *`, [o.id, qt.id]);
    expect((await q("select booking_link_return($1, 'STT-DEM002', 'wrong') as ok", [r.id]))[0].ok).toBe(false);
    expect((await q("select booking_link_return($1, 'STT-DEM005', (select status_token_hash from bookings where reference = 'STT-DEM005')) as ok", [r.id]))[0].ok).toBe(false); // other passenger
    expect((await q("select booking_link_return($1, 'STT-DEM002', $2) as ok", [r.id, o.status_token_hash]))[0].ok).toBe(true);
    expect((await q("select booking_link_return($1, 'STT-DEM002', $2) as ok", [r.id, o.status_token_hash]))[0].ok).toBe(true);   // retry: same answer
    expect((await q("select return_of from bookings where id = $1", [r.id]))[0].return_of).toBe(o.id);
    const ev = await q("select booking_id, to_value, payload ->> 'role' as role from trip_events where kind = 'booking.return_linked' order by role");
    expect(ev).toEqual([{ booking_id: o.id, to_value: "STT-RET001", role: "outbound" }, { booking_id: r.id, to_value: "STT-DEM002", role: "return" }]);
  });
});
