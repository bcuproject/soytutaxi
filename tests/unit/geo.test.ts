import { describe, expect, it } from "vitest";
import { doorOf, googleGeocoder, localPlace, hasDoor, isPrecise, looksLikePlace, placeLabel, quoteWithPlace, type Geocoder } from "@shared/geo/google.ts";
import { localWallToUtc, parseBoardAs, parseFlightAs } from "@shared/flights/aviationstack.ts";
import { demoOperatorConfig } from "@shared/domain/fixtures.ts";
import { MemoryStore } from "@shared/api/memoryStore.ts";
import { handleMessage, type ConversationState, type EngineDeps } from "@shared/whatsapp/engine.ts";
import { previewOf, type InboundMessage } from "@shared/whatsapp/meta.ts";

const NOW = new Date("2026-11-27T12:00:00Z");
const cfg = demoOperatorConfig();
const fake = (hits: Record<string, { label: string; lat: number; lng: number } | null>): Geocoder & { asked: string[] } => {
  const asked: string[] = [];
  return { asked, async find(q) { asked.push(q); return Object.entries(hits).find(([k]) => q.toLowerCase().includes(k))?.[1] ?? null; } };
};
const trip = (over: Record<string, unknown> = {}) => ({
  direction: "to_airport" as const, airport: "EZE", zoneCode: "palermo", place: { text: "Honduras 5600" }, date: "2026-11-28", time: "08:00",
  passengers: 2, largeBags: 1, carryOn: 0, locale: "es-AR" as const, ...over,
});

describe("Google address check", () => {
  it("tells precise hits (door number, named place) from vague ones", () => {
    const door = { types: ["street_address"], address_components: [{ types: ["street_number"], long_name: "5600" }] };
    expect(isPrecise("Honduras 5600", door)).toBe(true);
    expect(isPrecise("Honduras 5700", door)).toBe(false);                               // wrong door → not the place
    expect(isPrecise("Honduras 5600", { types: ["route"], address_components: [] })).toBe(false);
    expect(isPrecise("Palermo", { types: ["sublocality"], partial_match: true, address_components: [] })).toBe(false);
    expect(looksLikePlace("Hotel Alvear Palace")).toBe(true);
    expect(looksLikePlace("Av. Alvear 1891")).toBe(false);
    expect(placeLabel("Alvear Palace Hotel", "Av. Alvear 1891, C1129 CABA, Argentina")).toBe("Alvear Palace Hotel, Av. Alvear 1891, C1129 CABA");
  });

  it("uses Places for named places and Geocoding for addresses, with the key in a header or the query", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (u: string | URL, init?: RequestInit) => {
      calls.push(String(u));
      if (String(u).includes("places.googleapis.com")) {
        expect((init?.headers as Record<string, string>)["x-goog-api-key"]).toBe("K");
        return new Response(JSON.stringify({ places: [{ displayName: { text: "Alvear Palace Hotel" }, formattedAddress: "Av. Alvear 1891, CABA, Argentina", location: { latitude: -34.588, longitude: -58.389 }, types: ["lodging"] }] }));
      }
      return new Response(JSON.stringify({ results: [{ formatted_address: "Honduras 5600, C1414 CABA, Argentina", types: ["street_address"], geometry: { location: { lat: -34.579, lng: -58.433 } }, address_components: [{ types: ["street_number"], long_name: "5600" }] }] }));
    }) as typeof fetch;
    const g = googleGeocoder("K", fetchImpl);
    expect(await g.find("Alvear Palace")).toMatchObject({ label: "Alvear Palace Hotel, Av. Alvear 1891, CABA", lat: -34.588 });
    expect(await g.find("Honduras 5600")).toMatchObject({ label: "Honduras 5600, C1414 CABA", lng: -58.433 });
    expect(calls[1]).toContain("geocode/json");
    expect(calls[1]).toContain("key=K");
  });

  it("never swaps the house number: Gorriti 359 isn't Espacio Gorriti (3914); Gorriti 3944 finds the hotel at 3944", async () => {
    expect(doorOf("Gorriti 3944, Palermo")).toBe("3944");
    expect(doorOf("Honduras y Fitz Roy")).toBeNull();
    expect(hasDoor("Hotel Familiar Gorriti, Gorriti 3944, C1172ACL CABA", "3944")).toBe(true);
    expect(hasDoor("Espacio Gorriti, Gorriti 3914, C1172ACL CABA", "359")).toBe(false);
    expect(hasDoor("Gorriti 3944, C1172ACL CABA", "1172")).toBe(false);          // the postcode isn't a door
    const placesOnly = (places: unknown[]) => (async (url: string | URL) => {
      if (String(url).includes("geocode/json")) return new Response(JSON.stringify({ status: "REQUEST_DENIED", error_message: "API not enabled", results: [] }));
      return new Response(JSON.stringify({ places }));
    }) as typeof fetch;
    const hotel = { displayName: { text: "Hotel Familiar Gorriti" }, formattedAddress: "Gorriti 3944, C1172ACL Cdad. Autónoma de Buenos Aires, Argentina",
      location: { latitude: -34.5954, longitude: -58.4204 }, types: ["lodging"] };
    const espacio = { displayName: { text: "Espacio Gorriti" }, formattedAddress: "Gorriti 3914, C1172ACL Cdad. Autónoma de Buenos Aires, Argentina",
      location: { latitude: -34.5955, longitude: -58.4200 }, types: ["event_venue", "establishment"] };
    const premise = { displayName: { text: "" }, formattedAddress: "Gorriti 3944, C1172ACL Cdad. Autónoma de Buenos Aires, Argentina",
      location: { latitude: -34.5954, longitude: -58.4204 }, types: ["premise"] };
    // Geocoding switched off for the key: Places still places the address, at the same number.
    expect(await googleGeocoder("K", placesOnly([espacio, hotel])).find("Gorriti 3944, Palermo")).toMatchObject({ label: "Hotel Familiar Gorriti, Gorriti 3944, C1172ACL Cdad. Autónoma de Buenos Aires" });
    expect(await googleGeocoder("K", placesOnly([premise])).find("Gorriti 3944, Palermo")).toMatchObject({ lat: -34.5954 });
    expect((await googleGeocoder("K", placesOnly([premise])).find("Gorriti 3944, Palermo"))?.differs).toBeUndefined();
    // Only another number known: offered, flagged, never used as the address.
    expect(await googleGeocoder("K", placesOnly([espacio])).find("Gorriti 359, Palermo")).toMatchObject({ differs: true });
    const asked = await quoteWithPlace(trip({ place: { text: "Gorriti 359" } }), cfg, { now: NOW },
      { async find() { return { label: "Espacio Gorriti, Gorriti 3914, CABA", lat: -34.59, lng: -58.42, differs: true }; } }, "Palermo");
    expect(asked.found).toBeNull();
    expect(asked.suggestion).toBe("Espacio Gorriti, Gorriti 3914, CABA");
    if (asked.result.kind === "invalid") throw new Error();
    expect(asked.result.journey.pickup.label).toBe("Gorriti 359");      // the quote keeps what was said until they confirm
  });

  it("saves the exact point; moves to the right zone; never blocks when outside our zones", async () => {
    const inPalermo = await quoteWithPlace(trip(), cfg, { now: NOW }, fake({ honduras: { label: "Honduras 5600, CABA", lat: -34.579, lng: -58.433 } }), "Palermo");
    expect(inPalermo.result.kind).toBe("priced");
    if (inPalermo.result.kind === "invalid") throw new Error();
    expect(inPalermo.result.journey.pickup).toMatchObject({ label: "Honduras 5600, CABA", lat: -34.579, lng: -58.433, verified: true });

    // Typed Palermo, but the address is in Recoleta → the quote uses Recoleta.
    const moved = await quoteWithPlace(trip(), cfg, { now: NOW }, fake({ honduras: { label: "Posadas 1350, CABA", lat: -34.59, lng: -58.39 } }), "Palermo");
    expect(moved.zoneChangedTo).toBe("recoleta");
    if (moved.result.kind === "invalid") throw new Error();
    expect(moved.result.journey.zoneCode).toBe("recoleta");

    // Website keeps the zone the passenger chose and only saves the point.
    const web = await quoteWithPlace(trip(), cfg, { now: NOW }, fake({ honduras: { label: "Posadas 1350, CABA", lat: -34.59, lng: -58.39 } }), "Palermo", true);
    if (web.result.kind === "invalid") throw new Error();
    expect(web.result.journey.zoneCode).toBe("palermo");
    expect(web.result.journey.pickup).toMatchObject({ lat: -34.59, verified: false });

    // Far outside every zone: still quoted with the chosen zone, point kept unverified for the driver.
    const far = await quoteWithPlace(trip(), cfg, { now: NOW }, fake({ honduras: { label: "Córdoba", lat: -31.4, lng: -64.18 } }), "Palermo");
    expect(far.outsideZones).toBe(true);
    if (far.result.kind === "invalid") throw new Error();
    expect(far.result.journey.pickup).toMatchObject({ lat: -31.4, verified: false });

    // No key / not found: exactly as before.
    const none = await quoteWithPlace(trip(), cfg, { now: NOW }, null);
    if (none.result.kind === "invalid") throw new Error();
    expect(none.result.journey.pickup).toMatchObject({ label: "Honduras 5600", lat: null });
  });

  it("a neighbourhood that isn't a zone (Caballito) is priced from the zone the address is in or next to", async () => {
    // 3 Dec: "General Martín de Gainza 1053, Caballito" was refused as "no service" from Ezeiza and to Aeroparque.
    const gainza = fake({ gainza: { label: "Gral. Martín de Gainza 1053, C1405 CABA", lat: -34.609, lng: -58.447 } });
    const near = await quoteWithPlace(trip({ zoneCode: "Caballito", place: { text: "General Martín de Gainza 1053" } }), cfg, { now: NOW }, gainza, "Caballito");
    expect(gainza.asked[0]).toBe("General Martín de Gainza 1053, Caballito");
    expect(near.result.kind).toBe("priced");
    expect(near.zoneChangedTo).toBe("palermo");
    if (near.result.kind === "invalid") throw new Error();
    expect(near.result.journey.pickup).toMatchObject({ lat: -34.609, verified: true });

    // Inside one of our zones although the caller named another neighbourhood: that zone.
    const inside = await quoteWithPlace(trip({ zoneCode: "Barrio Norte", place: { text: "Honduras 5600" } }), cfg, { now: NOW },
      fake({ honduras: { label: "Posadas 1350, CABA", lat: -34.59, lng: -58.39 } }), "Barrio Norte");
    expect(inside.zoneChangedTo).toBe("recoleta");
    expect(inside.result.kind).toBe("priced");

    // Really far from every zone: still refused (no zone to price from).
    const far = await quoteWithPlace(trip({ zoneCode: "Lugano", place: { text: "Honduras 5600" } }), cfg, { now: NOW },
      fake({ honduras: { label: "Lejos", lat: -34.68, lng: -58.47 } }), "Lugano");
    expect(far.result.kind).toBe("invalid");
  });

  it("WhatsApp bot: asks once for street and number when the address isn't on the map", async () => {
    const store = new MemoryStore(() => NOW);
    const geo = fake({ "honduras 5600": { label: "Honduras 5600, CABA", lat: -34.579, lng: -58.433 } });
    const deps: EngineDeps = { cfg, now: NOW, store, ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [], geocoder: geo };
    let conv: ConversationState = { id: "c1", operatorId: cfg.operatorId, waId: "447700900123", profileName: "Emma", kind: "passenger", locale: "es-AR", step: "carry",
      draft: { direction: "to_airport", airport: "EZE", zoneCode: "palermo", placeText: "la casa de mi tía", date: "2026-11-28", time: "08:00", passengers: 2, largeBags: 1 } };
    let n = 0;
    const send = async (m: Partial<InboundMessage>) => {
      const r = await handleMessage(conv, { id: `w${++n}`, from: conv.waId, timestamp: 0, rawType: "text", type: "text", ...m } as InboundMessage, deps);
      conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
      return r.replies.map(previewOf).join("\n");
    };
    const first = await send({ type: "reply", replyId: "carry:0", replyTitle: "0" });
    expect(first).toContain("No encontré esa dirección en el mapa");
    expect(conv.draft.placeText).toBeUndefined();
    const review = await send({ type: "text", text: "Honduras 5600" });
    expect(review).toContain("Honduras 5600, CABA");
    expect(conv.step).toBe("review");
  });
});

describe("AviationStack format", () => {
  it("reads local wall-clock times in the airport's time zone", () => {
    expect(localWallToUtc("2026-11-29T07:25:00+00:00", "America/Argentina/Buenos_Aires")).toBe("2026-11-29T10:25:00.000Z");
    expect(localWallToUtc("2026-11-29T07:25:00+00:00", "Europe/Madrid")).toBe("2026-11-29T06:25:00.000Z");
    expect(localWallToUtc(null, "UTC")).toBeNull();
  });

  const BODY = { data: [
    { flight_date: "2026-11-29", flight_status: "active", airline: { name: "Aerolineas Argentinas", iata: "AR" }, flight: { number: "1303", iata: "AR1303", codeshared: null },
      departure: { airport: "Mendoza", iata: "MDZ", timezone: "America/Argentina/Mendoza", scheduled: "2026-11-29T05:00:00+00:00" },
      arrival: { airport: "Ministro Pistarini", iata: "EZE", timezone: "America/Argentina/Buenos_Aires", terminal: "A", baggage: "5",
        scheduled: "2026-11-29T07:00:00+00:00", estimated: "2026-11-29T07:25:00+00:00", delay: 25 } },
    { flight_date: "2026-11-29", flight_status: "scheduled", airline: { name: "LATAM" }, flight: { iata: "LA8020", codeshared: { flight_iata: "ar1303" } },
      departure: { iata: "MDZ", timezone: "America/Argentina/Mendoza", scheduled: "2026-11-29T05:00:00+00:00" },
      arrival: { iata: "EZE", timezone: "America/Argentina/Buenos_Aires", scheduled: "2026-11-29T07:00:00+00:00" } },
  ] };

  it("normalises a flight like AeroDataBox (UTC times, status, terminal, belt)", () => {
    const [f] = parseFlightAs(BODY, "2026-11-29");
    expect(f).toMatchObject({ number: "AR 1303", airline: "Aerolineas Argentinas", airport: "EZE", date: "2026-11-29", status: "en_route",
      scheduled: "2026-11-29T10:00:00.000Z", estimated: "2026-11-29T10:25:00.000Z", terminal: "A", belt: "5", other: { iata: "MDZ", city: "Mendoza" } });
    expect(parseFlightAs(BODY, "2026-11-30")).toEqual([]);
  });

  it("builds an arrivals board without codeshares, inside the time window", () => {
    const b = parseBoardAs(BODY, "arr", Date.parse("2026-11-29T09:00:00Z"), Date.parse("2026-11-29T17:00:00Z"));
    expect(b.map((x) => x.number)).toEqual(["AR 1303"]);
    expect(parseBoardAs(BODY, "arr", Date.parse("2026-11-29T12:00:00Z"), Date.parse("2026-11-29T13:00:00Z"))).toEqual([]);
  });
});

describe("zone gaps (30/11: Hotel Familiar Gorriti is 50 m south of the Palermo box)", () => {
  it("an address just past a zone's edge gets the nearest zone; far away stays outside", async () => {
    const { zoneFor, kmToZone } = await import("@shared/domain/geo.ts");
    const palermo = cfg.zones.find((z) => z.code === "palermo")!;
    expect(kmToZone(-58.4204, -34.5954, palermo)).toBeLessThan(0.1);
    expect(zoneFor(-58.4204, -34.5954, cfg.zones)?.code).toBe("palermo");          // Gorriti 3944
    expect(zoneFor(-58.43, -34.58, cfg.zones)?.code).toBe("palermo");              // inside
    expect(zoneFor(-58.5, -34.7, cfg.zones)).toBeUndefined();                       // really outside (≈10 km)
    expect(zoneFor(-60.65, -32.95, cfg.zones)).toBeUndefined();                     // Rosario: no zones there
    expect(zoneFor(-64.18, -31.41, cfg.zones)?.code).toBe("cordoba_centro");        // Córdoba has its own (demo) zones
  });

  it("quotes Gorriti 3944 as Palermo with the map point confirmed, for typed and shared locations", async () => {
    const gorriti = { label: "Hotel Familiar Gorriti, Gorriti 3944, CABA", lat: -34.5954, lng: -58.4204 };
    const typed = await quoteWithPlace(trip({ zoneCode: "recoleta" }), cfg, { now: NOW }, fake({ honduras: gorriti }), "Recoleta");
    expect(typed.zoneChangedTo).toBe("palermo");
    expect(typed.outsideZones).toBe(false);
    if (typed.result.kind === "invalid") throw new Error(JSON.stringify(typed.result.errors));
    expect(typed.result.journey.zoneCode).toBe("palermo");
    expect(typed.result.journey.pickup).toMatchObject({ lat: -34.5954, verified: true });
    const { computeQuote } = await import("@shared/domain/quote.ts");
    const shared = computeQuote(trip({ place: { text: "Ubicación enviada", lat: -34.5954, lng: -58.4204 } }), cfg, { now: NOW });
    if (shared.kind === "invalid") throw new Error(JSON.stringify(shared.errors));
    expect(shared.journey.pickup).toMatchObject({ verified: true });
  });
});

describe("named places that are squares, parks, bars… (1 Dec: Plaza Serrano)", () => {
  const placesOnly = (places: unknown[]) => (async (url: string | URL) => {
    if (String(url).includes("places.googleapis.com")) return new Response(JSON.stringify({ places }));
    return new Response(JSON.stringify({ status: "ZERO_RESULTS", results: [] }));
  }) as typeof fetch;
  it("a square typed only as park/plaza is found", async () => {
    const g = googleGeocoder("K", placesOnly([{ displayName: { text: "Plaza Serrano" }, formattedAddress: "Serrano 1500, C1414 CABA, Argentina",
      location: { latitude: -34.5886, longitude: -58.4302 }, types: ["park", "plaza"] }]));
    expect((await g.find("Plaza Serrano, Ciudad Autónoma de Buenos Aires"))?.label).toContain("Plaza Serrano");
  });
  it("a whole street or neighbourhood isn't taken as the place", async () => {
    const g = googleGeocoder("K", placesOnly([{ displayName: { text: "Palermo" }, formattedAddress: "Palermo, CABA, Argentina",
      location: { latitude: -34.58, longitude: -58.42 }, types: ["neighborhood", "political"] }]));
    expect(await g.find("Palermo")).toBeNull();
  });
});

describe("local names Google doesn't know (Plaza Serrano)", () => {
  it("is searched as the corner Jorge Luis Borges y Honduras and shown with its name", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (u: string | URL) => {
      const url = String(u);
      if (url.includes("geocode")) {
        asked.push(new URL(url).searchParams.get("address") ?? "");
        return new Response(JSON.stringify({ status: "OK", results: [{ formatted_address: "Honduras & Serrano, C1414 Cdad. Autónoma de Buenos Aires, Argentina",
          types: ["intersection"], address_components: [], geometry: { location: { lat: -34.58884, lng: -58.42991 } } }] }));
      }
      return new Response(JSON.stringify({ places: [{ displayName: { text: "Serrano" }, location: { latitude: -34.59, longitude: -58.43 }, types: ["route"] }] }));
    }) as typeof fetch;
    const g = googleGeocoder("K", fetchImpl);
    for (const q of ["Plaza Serrano, Ciudad Autónoma de Buenos Aires", "plazoleta Cortázar", "la plaza serrano"]) {
      const hit = await g.find(q);
      expect(hit?.label).toBe("Plaza Serrano, Honduras & Serrano, C1414 Cdad. Autónoma de Buenos Aires");
      expect(hit?.lat).toBeCloseTo(-34.5888, 3);
    }
    expect(asked[0]).toBe("Jorge Luis Borges y Honduras, Ciudad Autónoma de Buenos Aires");
  });
  it("other names are untouched", () => { expect(localPlace("Plaza Italia")).toBeNull(); expect(localPlace("Serrano 1500")).toBeNull(); });
});
