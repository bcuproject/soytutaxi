// A trip inside the city (no airport) is quoted by distance and saved as a booking, end to end on Postgres.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handle, type HandlerContext } from "@shared/api/handler.ts";
import { addDaysLocal, utcToLocalDate } from "@shared/domain/time.ts";
import { DB_URL, PgStore } from "./pgStore.ts";

let pool: pg.Pool; let ctx: HandlerContext;
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await handle(new Request(`https://x.supabase.co/functions/v1/api${path}`, {
    method, headers: { "content-type": "application/json", "x-session-id": "citytest_session_0001", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), ctx);
  return { status: res.status, body: await res.json() };
};
beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 5 });
  ctx = { store: new PgStore(pool), statusTokenSecret: "s", operatorSlug: "soytutaxi", publicAppUrl: "https://example.test" };
});
afterAll(async () => { await pool?.end(); });

describe("city trips", () => {
  it("quotes by distance and books, with no airport and no flight", async () => {
    const q = await call("POST", "/quotes", {
      direction: "city", airport: "", zoneCode: "",
      place: { text: "Av. Corrientes 1659", lat: -34.6045, lng: -58.3915 }, dropoff: { text: "Puerto Madero", lat: -34.6118, lng: -58.3627 },
      date: addDaysLocal(utcToLocalDate(new Date()), 2), time: "10:00", passengers: 2, largeBags: 1, carryOn: 0, locale: "es-AR",
    });
    expect(q.status).toBe(201);
    expect(q.body.manualReasons ?? q.body).toEqual([]); expect(q.body.kind).toBe("priced");
    expect(q.body.review.distanceKm).toBeGreaterThan(2);
    const b = await call("POST", "/bookings", { quoteId: q.body.quoteId, contact: { name: "Ana", phone: "+5491100001111", locale: "es-AR" }, paymentMode: "pay_on_pickup_cash" },
      { "idempotency-key": "city-trip-test-0001" });
    expect(b.status).toBe(201);
    const [row] = await pool.query("select b.direction, a.iata, b.pickup_place ->> 'label' as p, b.dropoff_place ->> 'label' as d from bookings b join airports a on a.id = b.airport_id where b.reference = $1", [b.body.reference]).then((r) => r.rows);
    expect(row).toMatchObject({ direction: "city", iata: "CIU" });
    expect(row.d).toContain("Puerto Madero");
  });

  it("a completed trip teaches the place names; numbered addresses and unverified places are not learned", async () => {
    const q = await call("POST", "/quotes", {
      direction: "city", airport: "", zoneCode: "",
      place: { text: "Av. Corrientes 1659", lat: -34.6045, lng: -58.3915 }, dropoff: { text: "Plaza Serrano", lat: -34.58848, lng: -58.43053 },
      date: addDaysLocal(utcToLocalDate(new Date()), 3), time: "11:00", passengers: 1, largeBags: 0, carryOn: 0, locale: "es-AR",
    });
    const b = await call("POST", "/bookings", { quoteId: q.body.quoteId, contact: { name: "Leo", phone: "+5491100002222", locale: "es-AR" }, paymentMode: "pay_on_pickup_cash" },
      { "idempotency-key": "city-trip-learn-0001" });
    const [row] = (await pool.query("select id, operator_id, agreed_pickup_at, est_duration_min from bookings where reference = $1", [b.body.reference])).rows;
    const [drv] = (await pool.query("select d.id as driver_id, v.id as vehicle_id from drivers d join vehicles v on v.operator_id = d.operator_id where d.approval_status = 'approved' limit 1")).rows;
    const [a] = (await pool.query(`insert into assignments (operator_id, booking_id, driver_id, vehicle_id, state, occupied)
      values ($1, $2, $3, $4, 'confirmed', tstzrange($5::timestamptz, $5::timestamptz + interval '1 hour', '[)')) returning id`,
      [row.operator_id, row.id, drv.driver_id, drv.vehicle_id, row.agreed_pickup_at])).rows;
    expect((await pool.query("select count(*)::int as n from known_places")).rows[0].n).toBe(0);
    await pool.query("update assignments set trip_stage = 'onboard' where id = $1", [a.id]);
    expect((await pool.query("select count(*)::int as n from known_places")).rows[0].n).toBe(0);   // only when complete
    await pool.query("update assignments set trip_stage = 'complete' where id = $1", [a.id]);
    const learned = (await pool.query("select key, lat, lng, uses from known_places order by key")).rows;
    expect(learned).toEqual([{ key: "plaza serrano", lat: -34.58848, lng: -58.43053, uses: 1 }]);   // not "Av. Corrientes 1659"
    // Found again whatever the spelling, and never for something with a number.
    for (const t of ["Plaza Serrano", "la plaza serrano", "PLAZA SERRANO, Ciudad Autónoma de Buenos Aires"]) {
      expect((await pool.query("select * from known_place_find(null, $1)", [t])).rows).toHaveLength(1);
    }
    expect((await pool.query("select * from known_place_find(null, 'Plaza Serrano 123')")).rows).toHaveLength(0);
  });
});
