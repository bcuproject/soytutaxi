// Passenger changes a booking by phone (Sofía's change_booking) — wa_passenger_change against PostgreSQL.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DB_URL } from "./pgStore.ts";

let pool: pg.Pool;
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows);
const one = async (sql: string, params: unknown[] = []) => (await q(sql, params))[0];
const err = (p: Promise<unknown>) => p.then(() => "ok", (e: Error) => e.message);
const OP = "11111111-1111-4111-8111-111111111111";
const PHONE = "+5491155550002";            // STT-DEM002: confirmed, cash, driver assigned
const SESSION = "voice-session-hash-for-tests";

/** A new priced quote for the same trip as the booking's, at another time and (optionally) another price. */
async function newQuote(ref: string, hoursAhead: number, amountMinor?: number, session = SESSION) {
  const r = await one(`
    insert into quotes select (jsonb_populate_record(null::quotes, to_jsonb(q) || jsonb_build_object(
      'id', gen_random_uuid(), 'session_hash', $2::text, 'source', 'voice', 'consumed_booking_id', null, 'consumed_at', null,
      'expires_at', now() + interval '30 minutes',
      'pickup_at', date_trunc('minute', now()) + make_interval(hours => $3::int),
      'amount_minor', coalesce($4::bigint, q.amount_minor),
      'journey', jsonb_set(q.journey, '{pickupAt}', to_jsonb(date_trunc('minute', now()) + make_interval(hours => $3::int)))))).*
    from quotes q join bookings b on b.quote_id = q.id where b.reference = $1
    returning id`, [ref, session, hoursAhead, amountMinor ?? null]);
  return r.id as string;
}
const change = (ref: string, quote: string, confirm: boolean, phone = PHONE, session = SESSION) =>
  one("select wa_passenger_change($1, $2, $3, $4, $5, $6, 'voice') as r", [OP, phone, ref, quote, session, confirm]).then((x) => x.r);

beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 5 });
});
afterAll(async () => { await pool?.end(); });

describe("Passenger changes a booking by phone", () => {
  it("previews before/after, then applies: same reference, new time and price, driver released and re-offered", async () => {
    const before = await one("select * from bookings where reference = 'STT-DEM002'");
    expect(before.state).toBe("confirmed");
    const quote = await newQuote("STT-DEM002", 30, Number(before.amount_minor) + 100000);

    const preview = await change("STT-DEM002", quote, false);
    expect(preview).toMatchObject({ allowed: true, reference: "STT-DEM002", driverAssigned: true, paid: false });
    expect(preview.new.amountMinor).toBe(Number(before.amount_minor) + 100000);
    expect((await one("select version from bookings where id = $1", [before.id])).version).toBe(before.version);   // nothing changed yet

    const r = await change("STT-DEM002", quote, true);
    expect(r).toMatchObject({ changed: true, reference: "STT-DEM002" });
    const after = await one("select * from bookings where id = $1", [before.id]);
    expect(after.reference).toBe("STT-DEM002");
    expect(after.quote_id).toBe(quote);
    expect(after.state).toBe("needs_driver");                      // the driver accepted the old trip
    expect(Number(after.amount_minor)).toBe(Number(before.amount_minor) + 100000);
    expect(new Date(after.agreed_pickup_at).getTime()).toBeGreaterThan(Date.now() + 29 * 3600_000);
    expect(after.version).toBe(before.version + 1);
    expect((await q("select 1 from assignments where booking_id = $1 and state <> 'released'", [before.id])).length).toBe(0);
    expect((await one("select consumed_booking_id from quotes where id = $1", [quote])).consumed_booking_id).toBe(before.id);
    expect((await one("select payload from trip_events where booking_id = $1 and kind = 'booking.changed'", [before.id])).payload)
      .toMatchObject({ by: "passenger", via: "voice" });
    expect((await one("select summary from exceptions where booking_id = $1 and kind = 'passenger_changed'", [before.id])).summary)
      .toContain("el chofer fue liberado");
    expect(await err(change("STT-DEM002", quote, true))).toBe("quote_already_used");
  });

  it("only for the caller's own number and its own call's quote", async () => {
    const quote = await newQuote("STT-DEM002", 40);
    expect(await err(change("STT-DEM002", quote, false, "+5491100000000"))).toBe("booking_not_found");
    expect(await err(change("STT-DEM002", quote, false, PHONE, "another-call"))).toBe("quote_not_found");
  });

  it("refused once the driver is on the way, or when a paid booking's price would change", async () => {
    const b = await one("select * from bookings where reference = 'STT-DEM007'");
    const phone = (await one("select phone_e164 from passengers where id = $1", [b.passenger_id])).phone_e164;
    await q(`insert into payments (operator_id, booking_id, provider_payment_id, status, amount_minor, currency, approved_at, is_fare_payment)
             values ($1, $2, 'mp-change-test', 'approved', $3, $4, now(), true)`, [OP, b.id, b.amount_minor, b.currency]);
    const dearer = await newQuote("STT-DEM007", 50, Number(b.amount_minor) + 1);
    expect(await err(change("STT-DEM007", dearer, false, phone))).toBe("paid_price_change");
    const same = await newQuote("STT-DEM007", 50);
    expect(await change("STT-DEM007", same, false, phone)).toMatchObject({ allowed: true, paid: true });

    await q("update assignments set trip_stage = 'en_route' where booking_id = $1 and state <> 'released'", [b.id]);
    if ((await q("select 1 from assignments where booking_id = $1 and state <> 'released'", [b.id])).length) {
      expect(await err(change("STT-DEM007", same, false, phone))).toBe("driver_on_the_way");
    }
  });
});
