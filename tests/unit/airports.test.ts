// More airports (2 Dec): Bariloche, Mendoza and Córdoba as configuration (demo zones and prices), not code.
import { beforeEach, describe, expect, it } from "vitest";
import {
  airportForZone, airportFromAliases, airportsSentence, departureLeadMinutes, offeredAirports, zonesForAirport,
} from "@shared/domain/airports.ts";
import { demoOperatorConfig } from "@shared/domain/fixtures.ts";
import { computeQuote } from "@shared/domain/quote.ts";
import type { JourneyInput } from "@shared/domain/types.ts";
import { rowsToConfig } from "@shared/api/configMapping.ts";
import { googleGeocoder, nearAirport, quoteWithPlace, type Geocoder, type Near } from "@shared/geo/google.ts";
import { extractAll, parseAirport } from "@shared/whatsapp/parse.ts";
import { MemoryStore } from "@shared/api/memoryStore.ts";
import { handleMessage, type ConversationState, type EngineDeps } from "@shared/whatsapp/engine.ts";
import { previewOf, type InboundMessage, type Outbound } from "@shared/whatsapp/meta.ts";

const NOW = new Date("2026-11-27T12:00:00Z"); // 09:00 in Buenos Aires
const cfg = demoOperatorConfig();
const journey = (p: Partial<JourneyInput>): JourneyInput => ({
  direction: "from_airport", airport: "MDZ", zoneCode: "mendoza_centro", place: { text: "Hotel Diplomatic" },
  date: "2026-11-29", time: "10:30", flightDesignator: "AR1404", passengers: 2, largeBags: 2, carryOn: 1, locale: "es-AR", ...p,
});

describe("airport configuration", () => {
  it("offers the active airports in order, Buenos Aires first, never the city-trips place", () => {
    expect(offeredAirports(cfg).map((a) => a.iata)).toEqual(["EZE", "AEP", "BRC", "MDZ", "COR"]);
    expect(airportsSentence(cfg, "es")).toBe("Ezeiza, Aeroparque, Bariloche, Mendoza o Córdoba");
    expect(airportsSentence(cfg, "en")).toBe("Ezeiza, Aeroparque, Bariloche, Mendoza or Córdoba");
  });

  it("each airport serves only its own city's zones", () => {
    expect(zonesForAirport(cfg, "MDZ").map((z) => z.code)).toEqual(["mendoza_centro", "godoy_cruz", "chacras_de_coria"]);
    expect(zonesForAirport(cfg, "EZE").map((z) => z.code)).toContain("palermo");
    expect(zonesForAirport(cfg, "EZE").map((z) => z.code)).not.toContain("cerro_catedral");
    expect(zonesForAirport(cfg, "AEP").map((z) => z.code)).toEqual(zonesForAirport(cfg, "EZE").map((z) => z.code));
    // A zone tells the airport only when its city has one airport.
    expect(airportForZone(cfg, "godoy_cruz")?.iata).toBe("MDZ");
    expect(airportForZone(cfg, "palermo")).toBeUndefined();
  });

  it("departure lead time per airport (Ezeiza 3 h, Aeroparque and the others 2 h)", () => {
    const by = (i: string) => cfg.airports.find((a) => a.iata === i)!;
    expect([departureLeadMinutes(by("EZE")), departureLeadMinutes(by("AEP")), departureLeadMinutes(by("BRC"))]).toEqual([180, 120, 120]);
    expect(departureLeadMinutes(undefined)).toBe(180);
  });

  it("maps the airports table settings and lets the policy's arrival waits win", () => {
    const op = { id: "o", slug: "s", name: "n", timezone: "America/Argentina/Buenos_Aires", demo_mode: true };
    const ap = [
      { id: "1", iata: "EZE", name: "Ezeiza", meeting_point_es: "", meeting_point_en: "", lat: 0, lng: 0, active: true, city: "Buenos Aires", arrival_buffer_minutes: 99, aliases: [] },
      { id: "2", iata: "MDZ", name: "El Plumerillo", meeting_point_es: "", meeting_point_en: "", lat: 0, lng: 0, active: true, city: "Mendoza",
        short_name: "Mendoza (MDZ)", aliases: ["el plumerillo"], arrival_buffer_minutes: 30, departure_lead_minutes: 120, mostly_international: false, sort_order: 40 },
    ];
    const c = rowsToConfig(op, [], ap, [{ id: "z", code: "mendoza_centro", name: "Centro", polygon: [], active: true, city: "Mendoza" }], [],
      { id: "p", version: 1, label: "", is_demo: true, config: { arrival_buffer_minutes: { EZE: 60 } } });
    expect(c.policy.config.arrival_buffer_minutes).toEqual({ EZE: 60, MDZ: 30 });
    expect(c.airports[1]).toMatchObject({ city: "Mendoza", shortName: "Mendoza (MDZ)", aliases: ["el plumerillo"], departureLeadMin: 120, sortOrder: 40 });
    expect(c.zones[0].city).toBe("Mendoza");
  });
});

describe("recognising the new airports in messages", () => {
  it("by their configured names, Buenos Aires first", () => {
    expect(parseAirport("llego a Bariloche mañana", cfg.airports)).toBe("BRC");
    expect(parseAirport("aterrizo en El Plumerillo", cfg.airports)).toBe("MDZ");
    expect(parseAirport("Aeropuerto de Córdoba, Pajas Blancas", cfg.airports)).toBe("COR");
    // The flight's destination is not the trip's airport: we drive them to Aeroparque.
    expect(parseAirport("mi vuelo a Bariloche sale de Aeroparque", cfg.airports)).toBe("AEP");
    // Streets in Buenos Aires named after cities are not airports.
    expect(parseAirport("desde Av. Córdoba 1200", cfg.airports)).toBeNull();
    expect(parseAirport("Mendoza 2500, Belgrano", cfg.airports)).toBeNull();
    // Without the airports list (old callers) only Ezeiza and Aeroparque.
    expect(parseAirport("llego a Bariloche")).toBeNull();
    expect(airportFromAliases("BRC", cfg.airports)).toBe("BRC");
  });

  it("extracts a Bariloche arrival with its zone", () => {
    const e = extractAll("Llego a Bariloche el 29/11 a las 10:30 en AR1672, voy al Cerro Catedral, somos 2", cfg.zones, "2026-11-27", "es-AR", cfg.airports);
    expect(e).toMatchObject({ direction: "from_airport", airport: "BRC", zoneCode: "cerro_catedral", passengers: 2, flight: "AR1672" });
  });
});

describe("pricing", () => {
  it("prices a Mendoza arrival from its own (demo) fares, with Mendoza's arrival wait", () => {
    const r = computeQuote(journey({}), cfg, { now: NOW });
    expect(r.kind).toBe("priced");
    if (r.kind !== "priced") return;
    expect(r.vehicleClass).toBe("sedan_premium");
    expect(r.fare.totalMinor).toBe(2000);
    expect(r.journey.airportIata).toBe("MDZ");
    expect(r.journey.pickupLocalTime).toBe("11:00");            // 10:30 landing + 30 min (airport setting)
  });

  it("refuses a zone of another city", () => {
    const r = computeQuote(journey({ airport: "EZE", zoneCode: "mendoza_centro", flightDesignator: "AR1303" }), cfg, { now: NOW });
    expect(r).toMatchObject({ kind: "invalid", errors: [{ field: "zoneCode", code: "zone_not_served_from_airport" }] });
  });

  it("Buenos Aires prices are unchanged", () => {
    const r = computeQuote(journey({ airport: "EZE", zoneCode: "palermo", flightDesignator: "AR1303" }), cfg, { now: NOW });
    expect(r.kind === "priced" && r.fare.totalMinor).toBe(3000);
  });
});

describe("addresses are searched in the airport's city", () => {
  it("passes the city to the map and keeps Buenos Aires searches as they were", async () => {
    const seen: (Near | undefined)[] = [];
    const geo: Geocoder = { async find(_t, near) { seen.push(near); return { label: "Av. San Martín 1200, Mendoza", lat: -32.885, lng: -68.84 }; } };
    const placed = await quoteWithPlace(journey({ zoneCode: "godoy_cruz", place: { text: "San Martín 1200" } }), cfg, { now: NOW }, geo);
    expect(seen[0]).toMatchObject({ city: "Mendoza" });
    expect(placed.zoneChangedTo).toBe("mendoza_centro");       // the point is in Mendoza Centro, not Godoy Cruz
    expect(placed.result.kind === "priced" && placed.result.fare.totalMinor).toBe(2000);
    expect(nearAirport(cfg, "EZE")).toBeUndefined();
    expect(nearAirport(cfg, "AEP")).toBeUndefined();
  });

  it("asks Google for the address in that city and biases Places there", async () => {
    const calls: { url: string; body?: string }[] = [];
    const fetchImpl = (async (u: string | URL, init?: RequestInit) => {
      calls.push({ url: String(u), body: init?.body as string | undefined });
      if (String(u).includes("places.googleapis.com")) return new Response(JSON.stringify({ places: [] }));
      return new Response(JSON.stringify({ results: [{ formatted_address: "Av. San Martín 1200, M5500 Mendoza, Argentina", types: ["street_address"],
        geometry: { location: { lat: -32.885, lng: -68.84 } }, address_components: [{ types: ["street_number"], long_name: "1200" }] }] }));
    }) as typeof fetch;
    const g = googleGeocoder("K", fetchImpl);
    const near = nearAirport(cfg, "MDZ")!;
    expect(await g.find("San Martín 1200", near)).toMatchObject({ lat: -32.885 });
    expect(decodeURIComponent(calls[0].url).replace(/\+/g, " ")).toContain("San Martín 1200, Mendoza, Argentina");
    await g.find("Hotel Diplomatic", near);
    const places = calls.find((c) => c.url.includes("places.googleapis.com"))!;
    expect(JSON.parse(places.body!).locationBias.circle.center).toEqual({ latitude: -32.8317, longitude: -68.7929 });
    // Buenos Aires: as before.
    await g.find("Honduras 5600");
    const lastGeocode = calls.filter((c) => c.url.includes("geocode/json")).at(-1)!;
    expect(decodeURIComponent(lastGeocode.url).replace(/\+/g, " ")).toContain("Honduras 5600, Buenos Aires, Argentina");
  });
});

describe("WhatsApp booking in another city", () => {
  let store: MemoryStore, conv: ConversationState, deps: EngineDeps, seq = 0;
  beforeEach(() => {
    store = new MemoryStore(() => NOW);
    conv = { id: "c9", operatorId: cfg.operatorId, waId: "5492614000000", profileName: "Lucía", kind: "passenger", locale: "es-AR", step: "menu", draft: {} };
    deps = { cfg, now: NOW, store, ai: null, statusTokenSecret: "s", publicAppUrl: "https://example.test", bookingsForPhone: async () => [] };
  });
  const msg = (m: Partial<InboundMessage>): InboundMessage => ({ id: `wamid.a${++seq}`, from: conv.waId, timestamp: 0, rawType: "text", type: "text", ...m });
  async function send(m: string | { reply: string }): Promise<Outbound[]> {
    const r = await handleMessage(conv, typeof m === "string" ? msg({ text: m }) : msg({ type: "reply", replyId: m.reply, replyTitle: m.reply }), deps);
    conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
    return r.replies;
  }
  const ids = (rs: Outbound[]) => rs.flatMap((r) => (r.type === "buttons" ? r.buttons.map((b) => b.id) : r.type === "list" ? r.rows.map((x) => x.id) : []));
  const all = (rs: Outbound[]) => rs.map(previewOf).join("\n");

  it("welcomes with every airport and lists Mendoza's zones after choosing MDZ", async () => {
    expect(all(await send("hola"))).toContain("entre Ezeiza, Aeroparque, Bariloche, Mendoza o Córdoba y la ciudad");
    await send({ reply: "menu:book" });
    const airports = await send({ reply: "dir:from_airport" });
    expect(airports[0]).toMatchObject({ type: "list" });
    expect(ids(airports)).toEqual(["ap:EZE", "ap:AEP", "ap:BRC", "ap:MDZ", "ap:COR"]);
    expect(ids(await send({ reply: "ap:MDZ" }))).toEqual(["zone:mendoza_centro", "zone:godoy_cruz", "zone:chacras_de_coria"]);
  });

  it("prices a Bariloche arrival typed in one message", async () => {
    const card = all(await send("Llego a Bariloche el 29/11 a las 10:30 en AR1672, voy al Hotel Llao Llao en Cerro Catedral, somos 2 con 2 valijas"));
    expect(conv.draft).toMatchObject({ airport: "BRC", zoneCode: "cerro_catedral" });
    expect(card).toMatch(/USD\s*40,00/);
  });

  it("a zone of the only airport in its city sets the airport", async () => {
    await send("Necesito un traslado desde el aeropuerto a Godoy Cruz");
    expect(conv.draft).toMatchObject({ direction: "from_airport", airport: "MDZ", zoneCode: "godoy_cruz" });
  });
});
