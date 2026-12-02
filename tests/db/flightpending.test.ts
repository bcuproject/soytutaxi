// Arrivals without a flight number (2 Dec): booked on the landing time as "flight pending", on Postgres.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handle, type HandlerContext } from "@shared/api/handler.ts";
import { addDaysLocal, utcToLocalDate } from "@shared/domain/time.ts";
import { DB_URL, PgStore } from "./pgStore.ts";

let pool: pg.Pool; let ctx: HandlerContext;
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await handle(new Request(`https://x.supabase.co/functions/v1/api${path}`, {
    method, headers: { "content-type": "application/json", "x-session-id": "noflight_session_0001", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), ctx);
  return { status: res.status, body: await res.json() };
};
const arrival = () => ({ direction: "from_airport", airport: "COR", zoneCode: "cordoba_centro", place: { text: "Hotel Córdoba" },
  date: addDaysLocal(utcToLocalDate(new Date()), 2), time: "06:00", flightDesignator: null, passengers: 2, largeBags: 4, carryOn: 3, locale: "es-AR" });
beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 5 });
  ctx = { store: new PgStore(pool), statusTokenSecret: "s", operatorSlug: "soytutaxi", publicAppUrl: "https://example.test" };
});
afterAll(async () => { await pool?.end(); });

describe("arrival without a flight number", () => {
  it("is quoted and booked on the landing time, marked flight_pending, no staff needed", async () => {
    const q = await call("POST", "/quotes", arrival());
    expect(q.status).toBe(201);
    expect(q.body.review.pickupLocalTime).toBe("06:30");                 // 06:00 landing + Córdoba's 30 min
    const b = await call("POST", "/bookings", { quoteId: q.body.quoteId, contact: { name: "Nicolás", phone: "+5491124073544", locale: "es-AR" },
      paymentMode: "pay_on_pickup_cash" }, { "idempotency-key": "noflight-booking-0001" });
    expect(b.status).toBe(201);
    const [row] = (await pool.query("select flight_designator, flight_exception_reason, flight_exception_by from bookings where reference = $1", [b.body.reference])).rows;
    expect(row).toEqual({ flight_designator: null, flight_exception_reason: "flight_pending", flight_exception_by: null });
    const [audit] = (await pool.query("select detail from audit_log where action = 'booking.create' and detail ->> 'reference' = $1", [b.body.reference])).rows;
    expect(audit.detail).toMatchObject({ flight_pending: true, flight_exception: false });
  });

  it("a written reason from a passenger is still refused (staff exception only)", async () => {
    const q = await call("POST", "/quotes", arrival());
    const b = await call("POST", "/bookings", { quoteId: q.body.quoteId, contact: { name: "X", phone: "+5491100000001", locale: "es-AR" },
      paymentMode: "pay_on_pickup_cash", flightExceptionReason: "charter" }, { "idempotency-key": "noflight-booking-0002" });
    expect(b.status).toBe(403);
  });
});
