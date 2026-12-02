// More airports (2 Dec): a Mendoza arrival quoted and booked on Postgres from the airports table's settings.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handle, type HandlerContext } from "@shared/api/handler.ts";
import { addDaysLocal, utcToLocalDate } from "@shared/domain/time.ts";
import { DB_URL, PgStore } from "./pgStore.ts";

let pool: pg.Pool; let ctx: HandlerContext;
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await handle(new Request(`https://x.supabase.co/functions/v1/api${path}`, {
    method, headers: { "content-type": "application/json", "x-session-id": "airports_session_0001", ...headers },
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

describe("other cities' airports", () => {
  it("the public config offers them with their city, and zones carry their city", async () => {
    const c = await call("GET", "/config");
    expect(c.body.airports.map((a: { iata: string }) => a.iata)).toEqual(["EZE", "AEP", "BRC", "MDZ", "COR"]);
    expect(c.body.airports.find((a: { iata: string }) => a.iata === "MDZ")).toMatchObject({ city: "Mendoza", shortName: "Mendoza (MDZ)" });
    expect(c.body.zones.find((z: { code: string }) => z.code === "godoy_cruz")).toMatchObject({ city: "Mendoza" });
    expect(c.body.policy.arrivalBufferMinutes).toMatchObject({ EZE: 60, AEP: 30, MDZ: 30 });
  });

  it("quotes and books a Mendoza arrival at the demo price, met 30 min after landing", async () => {
    const date = addDaysLocal(utcToLocalDate(new Date()), 3);
    const q = await call("POST", "/quotes", {
      direction: "from_airport", airport: "MDZ", zoneCode: "godoy_cruz", place: { text: "Hotel Huentala" },
      date, time: "10:30", flightDesignator: "AR1404", passengers: 2, largeBags: 2, carryOn: 1, locale: "es-AR",
    });
    expect(q.status).toBe(201);
    expect(q.body).toMatchObject({ kind: "priced", vehicleClass: "sedan_premium", isDemo: true });
    expect(q.body.fare.totalMinor).toBe(2400);
    expect(q.body.review.pickupLocalTime).toBe("11:00");
    const b = await call("POST", "/bookings", { quoteId: q.body.quoteId, contact: { name: "Lucía", phone: "+5492614000000", locale: "es-AR" }, paymentMode: "pay_on_pickup_cash" },
      { "idempotency-key": "airports-mdz-0001" });
    expect(b.status).toBe(201);
    const [row] = (await pool.query("select a.iata, z.code, z.city from bookings b join airports a on a.id = b.airport_id join zones z on z.id = b.zone_id where b.reference = $1", [b.body.reference])).rows;
    expect(row).toEqual({ iata: "MDZ", code: "godoy_cruz", city: "Mendoza" });
  });

  it("refuses a Buenos Aires zone from Bariloche", async () => {
    const q = await call("POST", "/quotes", {
      direction: "to_airport", airport: "BRC", zoneCode: "palermo", place: { text: "Honduras 5600" },
      date: addDaysLocal(utcToLocalDate(new Date()), 3), time: "10:30", passengers: 1, largeBags: 1, carryOn: 0, locale: "es-AR",
    });
    expect(q.status).toBe(422);
    expect(JSON.stringify(q.body)).toContain("zone_not_served_from_airport");
  });
});
