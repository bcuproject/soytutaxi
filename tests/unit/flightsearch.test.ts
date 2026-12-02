// Flights on WhatsApp (2 Dec): cities, routes, the simulated timetable/fares/status, and AviationStack route rows.
import { describe, expect, it } from "vitest";
import {
  arrivalsOn, buenosAiresFor, cityByIata, citiesIn, demoPnr, localParts, routeIn, simulatedOffers, simulatedRoute, simulatedStatus, zonedToUtc,
} from "@shared/flights/search.ts";
import { parseRouteAs } from "@shared/flights/aviationstack.ts";

describe("cities and routes in a message", () => {
  it("finds cities by their Spanish and English names, longest first", () => {
    expect(citiesIn("vengo de Santiago de Chile").map((c) => c.iata)).toEqual(["SCL"]);
    expect(citiesIn("de Córdoba a Buenos Aires").map((c) => c.iata)).toEqual(["COR", "EZE"]);
    expect(citiesIn("flights to Rome").map((c) => c.iata)).toEqual(["FCO"]);
    expect(citiesIn("nueva york").map((c) => c.iata)).toEqual(["JFK"]);
    expect(citiesIn("mañana a las 8")).toEqual([]);
  });
  it("origin and destination; Buenos Aires is the default origin; Aeroparque for domestic", () => {
    expect(routeIn("pasaje a Madrid")).toMatchObject({ from: { iata: "EZE" }, to: { iata: "MAD" } });
    expect(routeIn("de Mendoza a Buenos Aires")).toMatchObject({ from: { iata: "MDZ" }, to: { iata: "EZE" } });
    expect(routeIn("a Madrid desde Barcelona")).toMatchObject({ from: { iata: "BCN" }, to: { iata: "MAD" } });
    expect(routeIn("desde Miami")).toMatchObject({ from: { iata: "MIA" }, to: { iata: "EZE" } });
    expect(buenosAiresFor(cityByIata("COR")!).iata).toBe("AEP");
    expect(buenosAiresFor(cityByIata("MAD")!).iata).toBe("EZE");
  });
});

describe("simulated data (demo)", () => {
  it("the same route and day always give the same flights, all marked simulated", () => {
    const a = simulatedRoute(cityByIata("MAD")!, cityByIata("EZE")!, "2026-12-20");
    expect(a).toEqual(simulatedRoute(cityByIata("MAD")!, cityByIata("EZE")!, "2026-12-20"));
    expect(a.length).toBeGreaterThanOrEqual(2);
    expect(a.every((f) => f.simulated && /^[A-Z0-9]{2} \d+$/.test(f.number))).toBe(true);
    const hours = (new Date(a[0].arrives).getTime() - new Date(a[0].departs).getTime()) / 3_600_000;
    expect(hours).toBeGreaterThan(11); expect(hours).toBeLessThan(15);              // Madrid → Buenos Aires ~13 h
  });
  it("domestic routes use Argentine airlines; fares are cheapest first", () => {
    const f = simulatedOffers(cityByIata("COR")!, cityByIata("AEP")!, "2026-12-20");
    expect(f.every((o) => ["Aerolíneas Argentinas", "Flybondi", "JetSMART"].includes(o.airline))).toBe(true);
    expect(f.map((o) => o.priceMinor)).toEqual([...f.map((o) => o.priceMinor)].sort((x, y) => x - y));
    expect(f[0].priceMinor).toBeLessThan(30000);                                      // under USD 300
  });
  it("arrivals: live first, simulated when the provider fails, only those landing that day", async () => {
    const mad = cityByIata("MAD")!, eze = cityByIata("EZE")!;
    const live = { number: "IB 6845", airline: "Iberia", from: "MAD", to: "EZE", departs: zonedToUtc("2026-12-19", "23:55", "Europe/Madrid"), arrives: zonedToUtc("2026-12-20", "08:40", "America/Argentina/Buenos_Aires") };
    expect(await arrivalsOn(mad, eze, "2026-12-20", async () => [live])).toEqual({ flights: [live], simulated: false });
    const sim = await arrivalsOn(mad, eze, "2026-12-20", async () => { throw new Error("rate_limit"); });
    expect(sim.simulated).toBe(true);
    expect(sim.flights.every((f) => localParts(f.arrives, "America/Argentina/Buenos_Aires").date === "2026-12-20")).toBe(true);
  });
  it("status follows the clock and says it's simulated; booking codes look like an airline's", () => {
    const s = simulatedStatus("AR1303", "2026-12-02", new Date("2026-12-03T12:00:00Z"));
    expect(s).toMatchObject({ flight: "AR 1303", status: "landed", simulated: true });
    expect(simulatedStatus("AR1303", "2026-12-02", new Date("2026-12-01T12:00:00Z")).status).toMatch(/scheduled|delayed/);
    expect(demoPnr("x")).toMatch(/^[A-Z2-9]{6}$/);
  });
});

it("AviationStack route rows: one per operated flight (codeshares out), local times converted to UTC", () => {
  const row = (iata: string, codeshared: unknown) => ({
    flight: { iata, codeshared }, airline: { name: "Iberia" },
    departure: { iata: "MAD", timezone: "Europe/Madrid", scheduled: "2026-12-02T23:55:00+00:00" },
    arrival: { iata: "EZE", timezone: "America/Argentina/Buenos_Aires", scheduled: "2026-12-03T08:40:00+00:00" },
  });
  const r = parseRouteAs({ data: [row("IB6845", null), row("LA5470", { flight_iata: "IB6845" }), row("IB6845", null)] });
  expect(r).toHaveLength(1);
  expect(r[0]).toMatchObject({ number: "IB 6845", from: "MAD", to: "EZE", departs: "2026-12-02T22:55:00.000Z", arrives: "2026-12-03T11:40:00.000Z" });
});
