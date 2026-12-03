import { describe, expect, it } from "vitest";
import { MemoryStore } from "@shared/api/memoryStore.ts";
import { handleMessage, type ConversationState, type EngineDeps } from "@shared/whatsapp/engine.ts";
import { previewOf } from "@shared/whatsapp/meta.ts";
import { demoOperatorConfig } from "@shared/domain/fixtures.ts";
import { parsePickupTime, strip } from "@shared/whatsapp/parse.ts";
import { matchesPlaceName } from "@shared/geo/google.ts";

const VOICE = "Hola, maestro, ¿todo bien? Che, ¿te molesta un segundo para ver si me podés reservar un taxi para mañana a las cuatro de la tarde? "
  + "Sería desde el aeropuerto de Córdoba hasta el hotel Córdoba. Te aviso por el baúl que somos dos personas, pero llevamos dos valijas grandes y tres bolsos de mano.";

describe("a time said for the taxi is the pickup, not the landing (3 Dec voice note)", () => {
  it("parses the car's time as pickup; landing words keep it a landing time", () => {
    expect(parsePickupTime(VOICE)).toBe("16:00");
    expect(parsePickupTime("Necesito un traslado mañana a las 9 desde Ezeiza")).toBe("09:00");
    expect(parsePickupTime("need a cab at 4pm from the airport")).toBe("16:00");
    expect(parsePickupTime("Necesito un taxi desde Ezeiza, aterrizo a las 16")).toBeNull();
    expect(parsePickupTime("Taxi desde Ezeiza, mi vuelo llega a las 7:10")).toBeNull();
    expect(parsePickupTime("Quiero un taxi a Palermo")).toBeNull();
    expect(parsePickupTime("Pasanos a buscar a las 8:15")).toBe("08:15");
  });

  it("an Ezeiza arrival asked 'taxi a las 16': asks the landing time and keeps the 16:00 pickup", async () => {
    const g = { async find(q: string) {
      return strip(q).startsWith("hotel madero") ? { label: "Hotel Madero, Rosario Vera Peñaloza 360, C1107 CABA", lat: -34.6145, lng: -58.3640 } : null;
    } };
    const NOW = new Date("2026-12-01T13:00:00Z"); const cfg = demoOperatorConfig(); cfg.policy.config.lead_time_minutes = 0;
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [], geocoder: g as never };
    let conv: ConversationState = { id: "c1", operatorId: cfg.operatorId, waId: "549121", profileName: "Nico", kind: "passenger", locale: "es-AR", step: "menu", draft: {} };
    const say = async (text: string) => { const r = await handleMessage(conv, { id: `w${Math.random()}`, from: conv.waId, timestamp: 0, rawType: "text", type: "text", text } as never, deps); conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale }; return r.replies.map(previewOf).join("\n"); };
    const out = await say("Che, ¿me podés reservar un taxi para mañana a las cuatro de la tarde? Sería desde el aeropuerto de Ezeiza hasta el Hotel Madero. Somos dos personas, con dos valijas grandes y tres bolsos de mano.");
    expect(conv.draft).toMatchObject({ direction: "from_airport", airport: "EZE", pickupTime: "16:00", passengers: 2, largeBags: 2, carryOn: 3 });
    expect(conv.draft.time).toBeUndefined();
    const flow = [out];
    for (let i = 0; i < 6 && conv.step !== "review"; i++) {
      if (conv.step === "time") flow.push(await say("aterriza a las 14:30"));
      else if (conv.step === "flight") flow.push(await say("AR1303"));
      else if (conv.step === "name") flow.push(await say("Nico"));
      else flow.push(await say("ninguno"));
    }
    expect(conv.draft.time).toBe("14:30");
    expect(conv.step).toBe("review");
    expect((conv.draft as any).pickupAt).toBe("2026-12-02T19:00:00.000Z");   // 16:00 Buenos Aires, as asked
  });
});

describe("a hotel name must be in the found place's name, not just its address (3 Dec 'hotel Córdoba')", () => {
  it("rejects a place that only shares the city name", () => {
    expect(matchesPlaceName("hotel Córdoba", "Hostel Alvear, Gral. Alvear 158, X5000 Córdoba")).toBe(false);
    expect(matchesPlaceName("hotel Córdoba", "Hotel Córdoba, Bv. San Juan 77, X5000 Córdoba")).toBe(true);
    expect(matchesPlaceName("Hotel Faena", "Faena Hotel Buenos Aires, Martha Salotti 445, CABA")).toBe(true);
    expect(matchesPlaceName("hotel bariloche", "NH Bariloche Edelweiss, Av. San Martín 202, Bariloche")).toBe(true);
    expect(matchesPlaceName("Sheraton", "Sheraton Buenos Aires Hotel, San Martín 1225, CABA")).toBe(true);
    expect(matchesPlaceName("Gorriti 3944", "Gorriti 3944, C1172ACL CABA")).toBe(true);
    expect(matchesPlaceName("Plaza Serrano", "Plaza Serrano, Jorge Luis Borges y Honduras, CABA")).toBe(true);
    expect(matchesPlaceName("Hotel Madero", "Rosario Vera Peñaloza 360, C1107 CABA")).toBe(true);
  });
});

import { googleGeocoder } from "@shared/geo/google.ts";
describe("Google Places: hotel by name in Córdoba", () => {
  const near = { city: "Córdoba", lat: -31.31, lng: -64.21 };
  const geo = (places: unknown[]) => googleGeocoder("k", (async (url: string | URL) => String(url).includes("places:searchText")
    ? new Response(JSON.stringify({ places })) : new Response(JSON.stringify({ status: "ZERO_RESULTS", results: [] }))) as typeof fetch);
  const hostel = { displayName: { text: "Hostel Alvear" }, formattedAddress: "Gral. Alvear 158, X5000 Córdoba, Argentina", location: { latitude: -31.41, longitude: -64.18 }, types: ["lodging"] };
  const hotel = { displayName: { text: "Hotel Córdoba" }, formattedAddress: "Bv. San Juan 77, X5000 Córdoba, Argentina", location: { latitude: -31.42, longitude: -64.19 }, types: ["lodging", "hotel"] };
  it("only another place found → not taken silently (differs, the passenger is asked)", async () => {
    expect(await geo([hostel]).find("hotel Córdoba", near)).toMatchObject({ label: "Hostel Alvear, Gral. Alvear 158, X5000 Córdoba", differs: true });
  });
  it("'hotel Córdoba' → NH Córdoba Urbano is only offered (the passenger chooses), not ticked", async () => {
    const nh = { displayName: { text: "NH Córdoba Urbano" }, formattedAddress: "Av. Marcelo T. de Alvear 363, X5000KGF Córdoba, Argentina", location: { latitude: -31.42, longitude: -64.19 }, types: ["lodging", "hotel"] };
    expect(await geo([nh]).find("hotel Córdoba", near)).toMatchObject({ label: "NH Córdoba Urbano, Av. Marcelo T. de Alvear 363, X5000KGF Córdoba", differs: true });
    expect((await geo([nh]).find("NH Córdoba Urbano", near))?.differs).toBeUndefined();
  });
  it("the named hotel among the results wins over Google's first pick", async () => {
    const hit = await geo([hostel, hotel]).find("hotel Córdoba", near);
    expect(hit?.label).toBe("Hotel Córdoba, Bv. San Juan 77, X5000 Córdoba");
    expect(hit?.differs).toBeUndefined();
  });
});

import { parseDate, parseTime } from "@shared/whatsapp/parse.ts";
import { onlyCityName, sameName } from "@shared/geo/google.ts";
describe("3 Dec Córdoba test: 12.30, a carried-over landing, a pickup the flight can't meet, a city-named hotel", () => {
  it("'12.30' is a time, not 30 December; real dates still parse", () => {
    expect(parseDate("12.30", "2026-12-03", "es-AR")).toBeNull();
    expect(parseTime("12.30")).toBe("12:30");
    expect(parseDate("9.15", "2026-12-03", "es-AR")).toBeNull();
    expect(parseDate("28.12", "2026-12-03", "es-AR")).toEqual({ date: "2026-12-28" });
    expect(parseDate("12/30", "2026-12-03", "es-AR")).toEqual({ date: "2026-12-30" });
    expect(parseDate("12.30.2026", "2026-12-03", "es-AR")).toEqual({ date: "2026-12-30" });
    expect(parseDate("5/12", "2026-12-03", "es-AR")).toEqual({ date: "2026-12-05" });
  });

  it("a hotel named only after the city is generic unless Google has exactly that name", () => {
    const cba = { city: "Córdoba", lat: -31.3, lng: -64.2 };
    expect(onlyCityName("hotel Córdoba", cba)).toBe(true);
    expect(onlyCityName("Hotel NH Córdoba Urbano", cba)).toBe(false);
    expect(onlyCityName("Hotel Madero", undefined)).toBe(false);
    expect(sameName("hotel Córdoba", "NH Córdoba Urbano, Av. Marcelo T. de Alvear 363, X5000KGF Córdoba")).toBe(false);
    expect(sameName("hotel Córdoba", "Córdoba Hotel, Bv. San Juan 77, X5000 Córdoba")).toBe(true);
  });

  const mk = (draft: Record<string, unknown>, step = "review") => {
    const g = { async find(q: string) { return strip(q).startsWith("hotel madero") ? { label: "Hotel Madero, Rosario Vera Peñaloza 360, C1107 CABA", lat: -34.6145, lng: -58.3640 } : null; } };
    const NOW = new Date("2026-12-01T13:00:00Z"); const cfg = demoOperatorConfig(); cfg.policy.config.lead_time_minutes = 0;
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [], geocoder: g as never };
    let conv: ConversationState = { id: "c9", operatorId: cfg.operatorId, waId: "549129", profileName: "Nico", kind: "passenger", locale: "es-AR", step: step as never, draft: draft as never };
    const say = async (text: string) => { const r = await handleMessage(conv, { id: `w${Math.random()}`, from: conv.waId, timestamp: 0, rawType: "text", type: "text", text } as never, deps); conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale }; return r.replies.map(previewOf).join("\n"); };
    return { say, get conv() { return conv; } };
  };

  it("the same 'taxi a las 16' said again drops the old 16:00 landing and asks for the landing", async () => {
    const t = mk({ direction: "from_airport", airport: "EZE", zoneCode: "puerto_madero", placeText: "Hotel Madero", date: "2026-12-02", time: "16:00", flightPending: true, passengers: 2, largeBags: 2, carryOn: 3, name: "Nico" });
    const out = await t.say("¿Me podés reservar un taxi para mañana a las cuatro de la tarde? Desde el aeropuerto de Ezeiza hasta el Hotel Madero. Somos dos, dos valijas grandes y tres bolsos de mano.");
    expect(t.conv.draft.pickupTime).toBe("16:00");
    expect(t.conv.draft.time).toBeUndefined();
    expect(out).toContain("aterriza");
  });

  it("a pickup asked > 6 h after the landing is not dropped silently", async () => {
    const t = mk({ direction: "from_airport", airport: "EZE", zoneCode: "puerto_madero", placeText: "Hotel Madero", date: "2026-12-02", time: "08:11", flight: "AR1303",
      pickupTime: "16:00", passengers: 2, largeBags: 2, carryOn: 3, name: "Nico", paymentMode: "prepaid" }, "passengers");
    const out = await t.say("2");
    expect(out).toContain("Pediste que te busquemos a las *16:00*");
    expect(out).toContain("08:11");
  });
});

describe("Buscar mi vuelo (3 Dec): Córdoba as origin, typed landing differs, demo flights not 'tracked live'", () => {
  it("runs the search", async () => {
    const NOW = new Date("2026-12-01T13:00:00Z"); const cfg = demoOperatorConfig(); cfg.policy.config.lead_time_minutes = 0;
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [] };
    let conv: ConversationState = { id: "c8", operatorId: cfg.operatorId, waId: "549128", profileName: "Max", kind: "passenger", locale: "es-AR", step: "flight",
      draft: { direction: "from_airport", airport: "EZE", zoneCode: "puerto_madero", placeText: "Hotel Madero", date: "2026-12-02", time: "12:30", passengers: 2, largeBags: 2, carryOn: 3 } as never };
    const send = async (m: Record<string, unknown>) => { const r = await handleMessage(conv, { id: `w${Math.random()}`, from: conv.waId, timestamp: 0, ...m } as never, deps); conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale }; return r.replies.map(previewOf).join("\n"); };
    await send({ rawType: "interactive", type: "reply", replyId: "fl:search", replyTitle: "🔎 Buscar mi vuelo" });
    expect(conv.step).toBe("fs_origin");
    expect(await send({ rawType: "text", type: "text", text: "buenos aires" })).toContain("aeropuerto donde aterrizás");
    const list = await send({ rawType: "text", type: "text", text: "cordoba" });
    expect(list).toContain("Córdoba");
    expect(conv.step).toBe("fs_pick");
    const picked = await send({ rawType: "interactive", type: "reply", replyId: "fs:pick:0", replyTitle: "x" });
    expect(picked).toContain("Nos habías dicho que aterriza a las *12:30*");
    expect(picked).not.toContain("Lo seguimos en vivo");
    expect(conv.draft.date).toBe("2026-12-02");
  });
});
