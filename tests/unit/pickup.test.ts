import { beforeEach, describe, expect, it } from "vitest";
import { handle, type HandlerContext } from "@shared/api/handler.ts";
import { MemoryStore } from "@shared/api/memoryStore.ts";
import { isPeak, suggestPickup } from "@shared/domain/pickupSuggest.ts";
import { parseDepartureAs } from "@shared/flights/aviationstack.ts";
import type { FlightProvider } from "@shared/flights/aerodatabox.ts";

let now = new Date("2026-11-26T15:00:00Z");
let ctx: HandlerContext;
beforeEach(() => {
  now = new Date("2026-11-26T15:00:00Z");
  ctx = { store: new MemoryStore(() => now), statusTokenSecret: "s", operatorSlug: "soytutaxi", publicAppUrl: "https://x.test", now: () => now };
});
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await handle(new Request(`https://api.test/functions/v1/api${path}`, {
    method, headers: { "content-type": "application/json", "x-session-id": "sess_0123456789abcdef", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), ctx);
  return { status: res.status, body: await res.json() };
}

describe("pickup suggestion (to the airport)", () => {
  it("international 09:00 departure, 50 min drive, early morning (no rush hour): 05:00", () => {
    const s = suggestPickup(new Date("2026-11-28T12:00:00Z"), true, 50);   // 09:00 Buenos Aires
    expect(s).toMatchObject({ pickupLocalTime: "05:00", pickupLocalDate: "2026-11-28", checkinMin: 180, trafficMin: 0, marginMin: 10 });
  });
  it("domestic in the weekday rush: traffic added, rounded down to 5 minutes", () => {
    const s = suggestPickup(new Date("2026-11-27T13:00:00Z"), false, 40);   // Fri 10:00 local; drive ≈ 07:10 → rush
    expect(s.trafficMin).toBe(15);
    expect(s.pickupLocalTime).toBe("06:55");    // 10:00 − 2 h − 40 − 15 − 10 = 06:55
  });
  it("a very early flight puts the pickup on the evening before", () => {
    expect(suggestPickup(new Date("2026-11-28T05:30:00Z"), true, 60).pickupLocalDate).toBe("2026-11-27");   // 02:30 departure
  });
  it("rush hours are weekdays only", () => {
    expect(isPeak(new Date("2026-11-28T11:00:00Z"))).toBe(false);  // Saturday 08:00
    expect(isPeak(new Date("2026-11-27T11:00:00Z"))).toBe(true);   // Friday 08:00
  });

  it("API with a typed departure time (no flight lookup set up)", async () => {
    const r = await call("POST", "/pickup-suggestion", { airport: "EZE", zoneCode: "palermo", date: "2026-11-28", departureTime: "09:00" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ found: true, international: true, checkinMin: 180, pickupLocalDate: "2026-11-28" });
    expect(r.body.pickupLocalTime < "06:00").toBe(true);
  });
  it("API asks for the time when the flight can't be looked up", async () => {
    const r = await call("POST", "/pickup-suggestion", { airport: "AEP", zoneCode: "palermo", date: "2026-11-28", flightDesignator: "AR1302" });
    expect(r.body).toEqual({ found: false, needTime: true, flightLookup: false });
  });
  it("API with a flight found: departure, destination and domestic/international come from the flight", async () => {
    const p: FlightProvider = {
      board: async () => [], flight: async () => [],
      departure: async () => ({ number: "AR 1302", airline: "Aerolíneas", scheduled: "2026-11-28T10:00:00Z", estimated: null,
                                destination: "BRC", destinationCity: "Bariloche", terminal: "A" }),
    };
    ctx.flights = () => p;
    const r = await call("POST", "/pickup-suggestion", { airport: "AEP", zoneCode: "palermo", date: "2026-11-28", flightDesignator: "ar 1302" });
    expect(r.body).toMatchObject({ found: true, international: false, checkinMin: 120, flight: { destination: "BRC" } });
  });
  it("rejects a departure in the past", async () => {
    const r = await call("POST", "/pickup-suggestion", { airport: "EZE", zoneCode: "palermo", date: "2026-11-25", departureTime: "09:00" });
    expect(r.body.error.code).toBe("departure_in_past");
  });

  it("AviationStack: picks the leg leaving our airport on that day", () => {
    const body = { data: [
      { flight: { iata: "AR1302" }, airline: { name: "Aerolineas" }, flight_status: "scheduled",
        departure: { iata: "AEP", scheduled: "2026-11-29T07:00:00+00:00", timezone: "America/Argentina/Buenos_Aires" }, arrival: { iata: "BRC", airport: "Bariloche" } },
      { flight: { iata: "AR1302" }, airline: { name: "Aerolineas" }, flight_status: "scheduled",
        departure: { iata: "AEP", scheduled: "2026-11-28T07:00:00+00:00", timezone: "America/Argentina/Buenos_Aires" }, arrival: { iata: "BRC", airport: "Bariloche" } },
    ] };
    expect(parseDepartureAs(body, "AEP", "2026-11-28")).toMatchObject({ scheduled: "2026-11-28T10:00:00.000Z", destination: "BRC" });
  });
});

describe("hotel QR booking", () => {
  it("GET /hotels/:code shows the hotel; unknown codes 404", async () => {
    expect((await call("GET", "/hotels/demohotel1")).body).toMatchObject({ name: "Hotel Alvear (demo)", zoneCode: "recoleta" });
    expect((await call("GET", "/hotels/nothere1")).status).toBe(404);
  });
  it("a booking sent with the hotel code is tagged to the hotel", async () => {
    const q = await call("POST", "/quotes", { direction: "to_airport", airport: "EZE", zoneCode: "recoleta", place: { text: "Av. Alvear 1891" },
      date: "2026-11-28", time: "05:10", passengers: 2, largeBags: 2, carryOn: 1, locale: "en" });
    const b = await call("POST", "/bookings", { quoteId: q.body.quoteId, contact: { name: "Guest One", phone: "+447700900123", locale: "en" },
      paymentMode: "pay_on_pickup_cash", hotel: "demohotel1" }, { "idempotency-key": "hotel-booking-0001" });
    expect(b.status).toBe(201);
    const store = ctx.store as MemoryStore;
    expect([...store.bookings.values()].find((x) => x.reference === b.body.reference)?.referralCode).toBe("demohotel1");
  });
});
