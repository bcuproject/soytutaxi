import { describe, expect, it } from "vitest";
import { MemoryStore } from "@shared/api/memoryStore.ts";
import { handleMessage, type ConversationState, type EngineDeps } from "@shared/whatsapp/engine.ts";
import { previewOf } from "@shared/whatsapp/meta.ts";
import { demoOperatorConfig } from "@shared/domain/fixtures.ts";
import { extractAll, parseCityTrip, strip } from "@shared/whatsapp/parse.ts";
import { cityFare, computeQuote } from "@shared/domain/quote.ts";
import { inCaba, quoteCity } from "@shared/geo/google.ts";

const PLACES: Record<string, { label: string; lat: number; lng: number }> = {
  "corrientes 1659": { label: "Av. Corrientes 1659, CABA", lat: -34.6045, lng: -58.3915 },
  "puerto madero": { label: "Puerto Madero, CABA", lat: -34.6118, lng: -58.3627 },
  "hotel madero": { label: "Hotel Madero, Rosario Vera Peñaloza 360, CABA", lat: -34.6118, lng: -58.3627 },
  "av. santa fe 3253": { label: "Av. Santa Fe 3253, CABA", lat: -34.5880, lng: -58.4110 },
  "retiro": { label: "Terminal de Ómnibus Retiro, CABA", lat: -34.5913, lng: -58.3740 },
};
const geocoder = {
  async find(text: string) { return PLACES[text.toLowerCase().replace(/, buenos aires$/, "").trim()] ?? null; },
  async route(): Promise<never> { throw new Error("road distance must not be called (haversine only)"); },
};

describe("city trips: reading the message", () => {
  const cases: [string, string, string][] = [
    ["Pasame a buscar por av santa fe 3253 y llebame a retiro, a la terminal de micros.", "Av. Santa Fe 3253", "Retiro"],
    ["Salgo de corrientes 1659 y voy a puerto madero. Somos 4.", "Corrientes 1659", "Puerto Madero"],
    ["¿me cotizás un taxi desde Plaza Italia hasta el Hospital Italiano para el lunes?", "Plaza Italia", "Hospital Italiano"],
    ["Tazi para aora de cabildo 2200 asta plaza serrano.", "Cabildo 2200", "Plaza Serrano"],
    ["desde Av. Córdoba 1200 hasta el Obelisco. Perdón, me equivoqué: buscame en Córdoba 1280 y llevame al Teatro Colón.", "Córdoba 1280", "Teatro Colón"],
    ["Salimos del Hotel Madero y vamos al restaurante Don Julio en Palermo.", "Hotel Madero", "Restaurante Don Julio en Palermo"],
  ];
  for (const [text, from, to] of cases) it(text.slice(0, 40), () => expect(parseCityTrip(text)).toEqual({ from, to }));
  it("an airport trip stays an airport trip", () => {
    expect(parseCityTrip("Retiro en el Hotel Alvear Palace y voy al Aeroparque")).toBeNull();
    expect(extractAll("voy del Hotel Alvear al Aeroparque mañana", demoOperatorConfig().zones, "2026-12-01", "es-AR").direction).toBe("to_airport");
  });
});

describe("city trips: price by distance", () => {
  it("flagfall + per km, never under the minimum", () => {
    expect(cityFare({ amountMinor: 500, perKmMinor: 100, minTotalMinor: 800, taxesMinor: 0 } as never, 10)).toBe(1500);
    expect(cityFare({ amountMinor: 500, perKmMinor: 100, minTotalMinor: 800, taxesMinor: 0 } as never, 1)).toBe(800);
  });
  it("prices a city trip, and sends it to staff when the distance is unknown", () => {
    const cfg = demoOperatorConfig(), now = new Date("2026-12-01T12:00:00Z");
    const base = { direction: "city" as const, airport: "", zoneCode: "", place: { text: "Corrientes 1659", lat: -34.6045, lng: -58.3915 },
      dropoff: { text: "Puerto Madero", lat: -34.6118, lng: -58.3627 }, date: "2026-12-02", time: "10:00", passengers: 2, largeBags: 0, carryOn: 0, vehicleClass: null, locale: "es-AR" };
    const r = computeQuote({ ...base, distanceKm: 4.2 } as never, cfg, { now });
    expect(r.kind).toBe("priced");
    const noPts = computeQuote({ ...base, place: { text: "x calle 1" }, dropoff: { text: "y calle 2" } } as never, cfg, { now });
    expect(noPts.kind).toBe("manual");
  });
  it("quoteCity uses the road distance from the map", async () => {
    const cfg = demoOperatorConfig(), now = new Date("2026-12-01T12:00:00Z");
    const p = await quoteCity({ direction: "city", airport: "", zoneCode: "", place: { text: "Corrientes 1659" }, dropoff: { text: "Puerto Madero" },
      date: "2026-12-02", time: "10:00", passengers: 2, largeBags: 0, carryOn: 0, vehicleClass: null, locale: "es-AR" } as never, cfg, { now }, geocoder as never, true);
    expect(p.result.kind).toBe("priced");
    expect(p.found?.label).toContain("Corrientes");
    expect(p.dropoffFound?.label).toContain("Puerto Madero");
  });
});

describe("city trips in the WhatsApp chat", () => {
  it("one message with both places → asks the rest → summary shows pickup → drop-off → booked", async () => {
    const NOW = new Date("2026-12-01T12:00:00Z"); const cfg = demoOperatorConfig();
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test",
      bookingsForPhone: async () => [], geocoder: geocoder as never };
    let conv: ConversationState = { id: "c1", operatorId: cfg.operatorId, waId: "549110", profileName: "Max", kind: "passenger", locale: "es-AR", step: "menu", draft: {} };
    const send = async (m: Record<string, unknown>) => {
      const r = await handleMessage(conv, { id: `w${Math.random()}`, from: conv.waId, timestamp: 0, ...m } as never, deps);
      conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
      return r.replies.map(previewOf).join("\n");
    };
    const say = (text: string) => send({ rawType: "text", type: "text", text });
    const tap = (id: string) => send({ rawType: "interactive", type: "reply", replyId: id, replyTitle: id });

    await say("Hola, me mandas un auto para mañana a las 21 hs? Salgo de corrientes 1659 y voy al hotel madero. Somos 4.");
    expect(conv.draft).toMatchObject({ direction: "city", placeText: "Corrientes 1659", dropoffText: "Hotel Madero", date: "2026-12-02", time: "21:00", passengers: 4 });
    expect(conv.draft.airport).toBeUndefined();
    let out = await tap("bags:0");
    if (conv.step === "carry") out = await tap("carry:0");
    expect(conv.step).toBe("review");
    expect(out).toContain("Av. Corrientes 1659");
    expect(out).toContain("Hotel Madero");
    expect(out).not.toContain("(CIU)");
  });

  it("the direction question offers city trips, then asks pickup and drop-off", async () => {
    const NOW = new Date("2026-12-01T12:00:00Z"); const cfg = demoOperatorConfig();
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test",
      bookingsForPhone: async () => [], geocoder: geocoder as never };
    let conv: ConversationState = { id: "c2", operatorId: cfg.operatorId, waId: "549111", profileName: "Ana", kind: "passenger", locale: "es-AR", step: "direction", draft: {} };
    const send = async (m: Record<string, unknown>) => {
      const r = await handleMessage(conv, { id: `w${Math.random()}`, from: conv.waId, timestamp: 0, ...m } as never, deps);
      conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
      return r.replies.map(previewOf).join("\n");
    };
    expect(await send({ rawType: "interactive", type: "reply", replyId: "dir:city", replyTitle: "x" })).toContain("¿Dónde te buscamos?");
    expect(await send({ rawType: "text", type: "text", text: "Av. Santa Fe 3253" })).toContain("¿A dónde vas?");
    await send({ rawType: "text", type: "text", text: "Retiro" });
    expect(conv.draft).toMatchObject({ direction: "city", placeText: "Av. Santa Fe 3253", dropoffText: "Retiro" });
  });

  it("a shared 📍 location answers where-to, and is priced without the map", async () => {
    const NOW = new Date("2026-12-01T12:00:00Z"); const cfg = demoOperatorConfig();
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test",
      bookingsForPhone: async () => [], geocoder: geocoder as never };
    let conv: ConversationState = { id: "c3", operatorId: cfg.operatorId, waId: "549112", profileName: "Leo", kind: "passenger", locale: "es-AR", step: "dropoff",
      draft: { direction: "city", placeText: "Corrientes 1659", date: "2026-12-02", time: "10:00", passengers: 1, largeBags: 0, carryOn: 0 } };
    const r = await handleMessage(conv, { id: "w1", from: conv.waId, timestamp: 0, rawType: "location", type: "location",
      location: { lat: -34.6118, lng: -58.3627, name: "Puerto Madero" } } as never, deps);
    conv = { ...conv, step: r.step, draft: r.draft };
    expect(conv.draft).toMatchObject({ dropoffText: "Puerto Madero", dropLat: -34.6118 });
    expect(conv.step).toBe("review");
  });
});

describe("Sofía quotes city trips", () => {
  it("get_quote with direction city and a drop-off address gives a price and the distance", async () => {
    const { voiceTool, voiceToken } = await import("@shared/whatsapp/voice.ts");
    const NOW = new Date("2026-12-01T12:00:00Z");
    const r = await voiceTool({ cfg: demoOperatorConfig(), store: new MemoryStore(() => NOW), now: NOW, secret: "s", statusTokenSecret: "s", publicAppUrl: "x",
      geocoder: geocoder as never,
      call: async () => ({ operatorId: "op", providerCallId: "wacid.C9", phone: "+5491100000009", waId: "5491100000009", name: null, status: "active",
        handledBy: "bot", endedAt: null, conversationId: null, botRoom: "r" }),
      bookingsForPhone: async () => [], note: async () => {}, sendWhatsApp: async () => true } as never,
      { callId: "wacid.C9", token: await voiceToken("s", "wacid.C9"), action: "quote",
        args: { direction: "city", address: "Corrientes 1659", dropoffAddress: "Hotel Madero", date: "2026-12-02", time: "10:00", passengers: 2, largeBags: 0, carryOn: 0, addressConfirmed: true } });
    const body = r.body as Record<string, unknown>;
    // Straight line Corrientes 1659 → Puerto Madero ≈ 2.8 km, x 1.35 ≈ 3.7 km.
    expect(body.ok).toBe(true);
    expect(body.distanceKm).toBeCloseTo(3.7, 1);
    expect(String(body.dropoffAddress)).toContain("Hotel Madero");
  });
});

import { parseSpecial } from "@shared/whatsapp/parse.ts";
import type { Extractor } from "@shared/whatsapp/ai.ts";
describe("special requests and 'para ahora'", () => {
  it("reads them from the message", () => {
    expect(parseSpecial("Viajo con mi mamá, que usa silla de ruedas plegable y puede pasar al asiento.")).toEqual({ wheelchair: { folding: true, transfer: true } });
    expect(parseSpecial("Somos dos con una valija grande y un bebe. ¿Tienen sillita?")).toEqual({ childSeat: true });
    expect(parseSpecial("Necesito dos taxis el jueves. Somos siete, cuatro en un auto y tres en el otro.")).toEqual({ vehicles: 2, split: [4, 3] });
    expect(parseSpecial("Tazi para aora de cabildo 2200 asta plaza serrano")).toEqual({ asap: true });
    expect(parseSpecial("ahora te paso la dirección")).toEqual({});
  });

  const setup = (step: ConversationState["step"], draft: ConversationState["draft"], ai: Extractor | null = null) => {
    const NOW = new Date("2026-12-01T12:00:00Z"); const cfg = demoOperatorConfig();
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai, statusTokenSecret: "s", publicAppUrl: "https://x.test",
      bookingsForPhone: async () => [], geocoder: geocoder as never };
    let conv: ConversationState = { id: "c9", operatorId: cfg.operatorId, waId: "549119", profileName: "Max", kind: "passenger", locale: "es-AR", step, draft };
    const say = async (text: string) => {
      const r = await handleMessage(conv, { id: `w${Math.random()}`, from: conv.waId, timestamp: 0, rawType: "text", type: "text", text } as never, deps);
      conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
      return { out: r.replies.map(previewOf).join("\n"), staff: r.needsStaff };
    };
    return { say, get conv() { return conv; }, cfg };
  };

  it("'para ahora' fills the earliest time and says it (3 h notice in the demo policy)", async () => {
    const t = setup("menu", {});
    const { out } = await t.say("Tazi para aora de corrientes 1659 asta puerto madero. Somos 2 sin valijas");
    expect(t.conv.draft).toMatchObject({ direction: "city", date: "2026-12-01", time: "12:00" });   // 09:00 local + 3 h
    expect(out).toContain("Lo antes posible que podemos reservar es a las *12:00*");
  });

  it("a wheelchair and child seat show on the summary", async () => {
    const t = setup("menu", {});
    const { out } = await t.say("Mañana a las 10 salgo de corrientes 1659 y voy al hotel madero. Somos 2 con 1 valija y 1 bolso de mano. Mi mamá usa silla de ruedas plegable y puede pasar al asiento, y llevo un bebé ¿tienen sillita?");
    expect(t.conv.step).toBe("review");
    expect(out).toContain("Pedidos especiales:* ♿ Silla de ruedas, plegable, puede pasar al asiento · 👶 Sillita para bebé");
  });

  it("two cars go to a person, with the split", async () => {
    const t = setup("menu", {});
    const r = await t.say("Necesito dos taxis el jueves a las 19:30. Salimos del Hotel Madero y vamos al restaurante Don Julio en Palermo. Somos siete, cuatro en un auto y tres en el otro.");
    expect(r.out).toContain("Para 2 autos (4 + 3)");
    expect(r.staff).toBe(true);
  });

  it("an address the AI made up is ignored", async () => {
    const ai: Extractor = { extract: async () => ({ direction: "to_airport", airport: "EZE", address: "Hotel Fierro, Soler 5862", address_quote: "hotel fierro", passengers: 2 }) };
    const t = setup("menu", {}, ai);
    await t.say("necesito ir a ezeiza mañana desde el hotel fierro somos dos");
    expect(t.conv.draft.placeText ?? "").not.toContain("5862");
  });
});

describe("no luggage", () => {
  it("'sin valijas ni bolsos' is zero and zero", () => {
    expect(extractAll("Somos 2 sin valijas ni bolsos", demoOperatorConfig().zones, "2026-12-01", "es-AR")).toMatchObject({ passengers: 2, largeBags: 0, carryOn: 0 });
    expect(extractAll("voy sin equipaje", demoOperatorConfig().zones, "2026-12-01", "es-AR")).toMatchObject({ largeBags: 0, carryOn: 0 });
  });
});

describe("Sofía (calls): now, special requests, two cars", () => {
  const run = async (action: string, args: Record<string, unknown>, store = new MemoryStore(() => new Date("2026-12-01T12:00:00Z"))) => {
    const { voiceTool, voiceToken } = await import("@shared/whatsapp/voice.ts");
    const NOW = new Date("2026-12-01T12:00:00Z");
    return (await voiceTool({ cfg: demoOperatorConfig(), store, now: NOW, secret: "s", statusTokenSecret: "s", publicAppUrl: "https://x.test",
      geocoder: geocoder as never,
      call: async () => ({ operatorId: "op", providerCallId: "wacid.S1", phone: "+5491100000009", waId: "5491100000009", name: null, status: "active",
        handledBy: "bot", endedAt: null, conversationId: null, botRoom: "r" }),
      bookingsForPhone: async () => [], note: async () => {}, sendWhatsApp: async () => true } as never,
      { callId: "wacid.S1", token: await voiceToken("s", "wacid.S1"), action, args })).body as Record<string, any>;
  };
  const trip = { direction: "city", address: "Corrientes 1659", dropoffAddress: "Hotel Madero", date: "2026-12-02", time: "10:00", passengers: 2, largeBags: 0, carryOn: 0 };

  it("asap uses the earliest time and says why", async () => {
    const r = await run("quote", { ...trip, date: "", time: "", asap: true });
    expect(r.ok).toBe(true);
    expect(r.pickup).toMatch(/12:00/);
    expect(r.asapNote).toContain("3 h");
  });
  it("two cars and a non-folding wheelchair go to a person", async () => {
    expect(await run("quote", { ...trip, vehicles: 2 })).toMatchObject({ ok: false, staff: true });
    expect(await run("quote", { ...trip, wheelchair: "not_folding" })).toMatchObject({ ok: false, staff: true });
  });
  it("wheelchair and child seat are read back and written for the driver in Spanish", async () => {
    const store = new MemoryStore(() => new Date("2026-12-01T12:00:00Z"));
    const q = await run("quote", { ...trip, wheelchair: "folding", wheelchairTransfer: "yes", childSeat: true }, store);
    expect(q.specialRequests).toBe("♿ Silla de ruedas, plegable, puede pasar al asiento · 👶 Sillita para bebé");
    const b = await run("book", { quoteId: q.quoteId, name: "Ana", paymentMode: demoOperatorConfig().policy.config.allowed_payment_modes[0],
      wheelchair: "folding", wheelchairTransfer: "yes", childSeat: true, notes: "Timbre 3B" }, store);
    expect(b.ok).toBe(true);
    const row = [...(store as any).bookings.values()].at(-1);
    expect(JSON.stringify(row)).toContain("Silla de ruedas, plegable, puede pasar al asiento · 👶 Sillita para bebé · Timbre 3B");
  });
  it("Fish's string arguments map to the new fields", async () => {
    const { fishArgs } = await import("@shared/whatsapp/fishAgent.ts");
    expect(fishArgs("quote", { direction: "city", asap: "true", vehicles: "2", wheelchair: "folding", wheelchair_transfer: "yes", child_seat: "true" }))
      .toMatchObject({ asap: true, vehicles: 2, wheelchair: "folding", wheelchairTransfer: "yes", childSeat: true });
    expect(fishArgs("book", { quote_id: "q", child_seat: "false" })).toMatchObject({ childSeat: false });
  });
});

describe("a new route while another quote is open (1 Dec, Hospital Italiano → Teatro Colón)", () => {
  const PLACES2: Record<string, { label: string; lat: number; lng: number }> = {
    ...PLACES, "plaza italia": { label: "Plaza Italia, Palermo", lat: -34.5810, lng: -58.4210 },
    "hospital italiano": { label: "Hospital Italiano, Tte. Gral. Juan Domingo Perón 4190", lat: -34.6063, lng: -58.4250 },
    "teatro colon": { label: "Teatro Colón, Cerrito 628", lat: -34.6012, lng: -58.3833 },
    "av. corrientes 1659": PLACES["corrientes 1659"],
  };
  const geo2 = { async find(t: string) { return PLACES2[strip(t).replace(/, buenos aires$/, "")] ?? null; } };
  const open = async () => {
    const NOW = new Date("2026-12-01T12:00:00Z"); const cfg = demoOperatorConfig();
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test",
      bookingsForPhone: async () => [], geocoder: geo2 as never };
    let conv: ConversationState = { id: "c7", operatorId: cfg.operatorId, waId: "549117", profileName: "Max", kind: "passenger", locale: "es-AR", step: "menu", draft: {} };
    const send = async (m: Record<string, unknown>) => {
      const r = await handleMessage(conv, { id: `w${Math.random()}`, from: conv.waId, timestamp: 0, ...m } as never, deps);
      conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
      return r.replies.map(previewOf).join("\n");
    };
    const say = (text: string) => send({ rawType: "text", type: "text", text });
    const tap = (id: string) => send({ rawType: "interactive", type: "reply", replyId: id, replyTitle: id });
    // The hospital quote, left open on the summary.
    await say("¿me cotizás un taxi desde Plaza Italia hasta el Hospital Italiano para el lunes a las 7:45? Somos 2 con 1 valija y 1 bolso de mano");
    expect(conv.step).toBe("review");
    expect(conv.draft).toMatchObject({ date: "2026-12-07", time: "07:45", passengers: 2 });
    return { say, tap, get conv() { return conv; } };
  };

  it("a new pickup and drop-off start a new trip: old day, time and people are dropped, the day is asked", async () => {
    const t = await open();
    const out = await t.say("desde Av. Corrientes 1659 hasta el Teatro Colón");
    expect(t.conv.draft).toMatchObject({ direction: "city", placeText: "Av. Corrientes 1659", dropoffText: "Teatro Colón", name: undefined });
    expect(t.conv.draft.date).toBeUndefined();
    expect(t.conv.draft.time).toBeUndefined();
    expect(t.conv.draft.passengers).toBeUndefined();
    expect(t.conv.draft.quoteId).toBeUndefined();
    expect(out).not.toContain("Confirmar");
    expect(t.conv.step).toBe("date");
  });

  it("'cambiá el viaje…' with a whole new route asks: new trip or change the previous one", async () => {
    const t = await open();
    const q = await t.say("cambiá el viaje: desde Av. Corrientes 1659 hasta el Teatro Colón");
    expect(q).toContain("¿Es un viaje nuevo o querés cambiar el anterior?");
    await t.tap("trip:edit");                                   // a change: keeps the day, time and people
    expect(t.conv.draft).toMatchObject({ placeText: "Av. Corrientes 1659", dropoffText: "Teatro Colón", date: "2026-12-07", time: "07:45", passengers: 2 });
    expect(t.conv.step).toBe("review");
  });

  it("…and 🆕 Viaje nuevo starts from the new route only", async () => {
    const t = await open();
    await t.say("en vez de eso, desde Av. Corrientes 1659 hasta el Teatro Colón");
    await t.tap("trip:new");
    expect(t.conv.draft).toMatchObject({ placeText: "Av. Corrientes 1659", dropoffText: "Teatro Colón" });
    expect(t.conv.draft.date).toBeUndefined();
    expect(t.conv.step).toBe("date");
  });

  it("the same route with a new time just updates the open trip", async () => {
    const t = await open();
    await t.say("desde Plaza Italia hasta el Hospital Italiano, mejor a las 8:30");
    expect(t.conv.draft).toMatchObject({ date: "2026-12-07", time: "08:30", passengers: 2 });
  });
});

describe("one passenger said in words", () => {
  it("'voy solo', 'viajo sola', 'solo yo', 'just me' are 1; 'solo dos valijas' isn't", () => {
    for (const t of ["Voy solo.", "viajo sola con una valija", "solo yo", "it's just me"]) expect(extractAll(t, demoOperatorConfig().zones, "2026-12-01", "es-AR").passengers).toBe(1);
    expect(extractAll("solo dos valijas", demoOperatorConfig().zones, "2026-12-01", "es-AR").passengers).toBeUndefined();
  });
  it("the owner's test message (1 Dec 10:05) reads completely", () => {
    const e = extractAll("Reservame para mañana a las 14 desde Av. Córdoba 1200 hasta el Obelisco. Perdón, me equivoqué: buscame en Córdoba 1280 y llevame al Teatro Colón. Voy solo.", demoOperatorConfig().zones, "2026-12-01", "es-AR");
    expect(e).toMatchObject({ direction: "city", placeText: "Córdoba 1280", dropoffText: "Teatro Colón", date: "2026-12-02", time: "14:00", passengers: 1 });
  });
});

describe("city addresses are searched in CABA first (1 Dec 10:08: Córdoba 1280 went to Sarandí)", () => {
  // What Google does: "…, Buenos Aires" can land in the Province; "…, Ciudad Autónoma de Buenos Aires" is the city.
  const asked: string[] = [];
  const google = { async find(q: string) {
    asked.push(q);
    const t = strip(q);
    // As Google answered live: only "Avenida Córdoba 1280, CABA" is the city one; "Córdoba 1280, CABA" is Sarandí.
    if (t.startsWith("avenida cordoba 1280, ciudad autonoma")) return { label: "Av. Córdoba 1280, C1055AAP Cdad. Autónoma de Buenos Aires", lat: -34.5990, lng: -58.3858 };
    if (t.startsWith("cordoba 1280")) return { label: "Córdoba 1280, B1872BPQ Sarandí, Provincia de Buenos Aires", lat: -34.6800, lng: -58.3400 };
    if (t.startsWith("teatro colon")) return { label: "Teatro Colón, Cerrito 628, C1010 CABA", lat: -34.6012, lng: -58.3833 };
    if (t.startsWith("mitre 500, avellaneda")) return { label: "Av. Mitre 500, Avellaneda", lat: -34.6620, lng: -58.3650 };
    return null;
  } };
  const trip = (from: string, to: string) => quoteCity({ direction: "city", airport: "", zoneCode: "", place: { text: from }, dropoff: { text: to },
    date: "2026-12-02", time: "14:00", passengers: 1, largeBags: 0, carryOn: 1, vehicleClass: null, locale: "es-AR" } as never,
    demoOperatorConfig(), { now: new Date("2026-12-01T13:00:00Z") }, google as never, true);

  it("'Córdoba 1280' is Av. Córdoba 1280 in CABA, priced at the minimum", async () => {
    const p = await trip("Córdoba 1280", "Teatro Colón");
    expect(p.found?.label).toContain("Autónoma");
    expect(p.result.kind).toBe("priced");
    expect((p.result as any).fare.totalMinor).toBe(800);
  });
  it("a town the passenger names is searched as written", async () => {
    asked.length = 0;
    const p = await trip("Mitre 500, Avellaneda", "Teatro Colón");
    expect(p.found?.label).toContain("Avellaneda");
    expect(asked).toContain("Mitre 500, Avellaneda");
  });
});

describe("inCaba", () => {
  it("tells the city's postcodes from the Province's", () => {
    expect(inCaba({ label: "Av. Córdoba 1280, C1055AAP Cdad. Autónoma de Buenos Aires", lat: 0, lng: 0 })).toBe(true);
    expect(inCaba({ label: "Córdoba 1280, B1872BPQ Sarandí, Provincia de Buenos Aires", lat: 0, lng: 0 })).toBe(false);
    expect(inCaba(null)).toBe(false);
  });
});

describe("the same route sent again is priced again (1 Dec 10:20)", () => {
  it("a stale quote on the summary is replaced by a fresh map lookup", async () => {
    let sarandi = true;   // the map's answer changes between the two messages (the fix went live)
    const g = { async find(q: string) {
      const t = strip(q);
      if (t.startsWith("teatro colon")) return { label: "Teatro Colón, Cerrito 628, C1010 CABA", lat: -34.6012, lng: -58.3833 };
      if (t.startsWith("cordoba 1280")) return sarandi ? { label: "Córdoba 1280, B1872BPQ Sarandí", lat: -34.68, lng: -58.34 }
        : { label: "Av. Córdoba 1280, C1055AAP Cdad. Autónoma de Buenos Aires", lat: -34.5990, lng: -58.3858 };
      return null;
    } };
    const NOW = new Date("2026-12-01T13:00:00Z"); const cfg = demoOperatorConfig(); cfg.policy.config.lead_time_minutes = 0;
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [], geocoder: g as never };
    let conv: ConversationState = { id: "c8", operatorId: cfg.operatorId, waId: "549118", profileName: "Max", kind: "passenger", locale: "es-AR", step: "menu", draft: {} };
    const say = async (text: string) => { const r = await handleMessage(conv, { id: `w${Math.random()}`, from: conv.waId, timestamp: 0, rawType: "text", type: "text", text } as never, deps); conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale }; return r.replies.map(previewOf).join("\n"); };
    const msg = "mañana a las 14 desde Córdoba 1280 hasta el Teatro Colón, voy solo sin valijas ni bolsos";
    expect(await say(msg)).toContain("Sarandí");
    const first = conv.draft.quoteId;
    sarandi = false;
    const again = await say(msg);
    expect(again).toContain("Av. Córdoba 1280");
    expect(again).not.toContain("Sarandí");
    expect(conv.draft.quoteId).not.toBe(first);
  });
});

describe("Ezeiza arrival after an unfinished city trip (1 Dec 10:37)", () => {
  it("starts fresh: Hotel Madero is the destination, no old carry-on, pickup at the 8:15 asked for", async () => {
    const g = { async find(q: string) {
      const t = strip(q);
      if (t.startsWith("santa fe 3200")) return { label: "Av. Sta. Fe 3200, C1425BGT CABA", lat: -34.5880, lng: -58.4110 };
      if (t.startsWith("hotel madero")) return { label: "Hotel Madero, Rosario Vera Peñaloza 360, C1107 CABA", lat: -34.6145, lng: -58.3640 };
      return null;
    } };
    const NOW = new Date("2026-12-01T13:00:00Z"); const cfg = demoOperatorConfig(); cfg.policy.config.lead_time_minutes = 0;
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [], geocoder: g as never };
    let conv: ConversationState = { id: "c10", operatorId: cfg.operatorId, waId: "549120", profileName: "Max", kind: "passenger", locale: "es-AR", step: "menu", draft: {} };
    const say = async (text: string) => { const r = await handleMessage(conv, { id: `w${Math.random()}`, from: conv.waId, timestamp: 0, rawType: "text", type: "text", text } as never, deps); conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale }; return r.replies.map(previewOf).join("\n"); };
    // The unfinished city trip: destination not on the map, the bot is asking "¿A dónde vas?".
    await say("Buenas, nesesito un taxi para mañana a las 18:30. Buscame en Santa Fe al 3200, en Capital, y llebame a Plazita Inexistente. Voy sola con una mochila, sin valijas.");
    expect(conv.step).toBe("dropoff");
    const out = await say("Llego a Ezeiza el 12 de diciembre con AR1303 a las 7:10. Quiero ir al Hotel Madero. Somos dos con dos valijas grandes. Pasanos a buscar a las 8:15.");
    expect(conv.draft).toMatchObject({ direction: "from_airport", airport: "EZE", placeText: "Hotel Madero", date: "2026-12-12", time: "07:10", flight: "AR1303",
      passengers: 2, largeBags: 2, pickupTime: "08:15" });
    expect(conv.draft.dropoffText).toBeUndefined();
    expect(out).not.toContain("Santa Fe");
    if (conv.step === "carry") await say("0");
    if (conv.step !== "review") await say("ninguno");
    expect(conv.step).toBe("review");
    expect((conv.draft as any).pickupAt).toBe("2026-12-12T11:15:00.000Z");   // 08:15 Buenos Aires
  });
  it("without a pickup time the usual wait after landing still applies; an asked time before landing is ignored", () => {
    const cfg = demoOperatorConfig();
    const base = { direction: "from_airport", airport: "EZE", zoneCode: "palermo", place: { text: "Honduras 5600", lat: null, lng: null },
      date: "2026-12-12", time: "07:10", flightDesignator: "AR1303", passengers: 2, largeBags: 2, carryOn: 0, vehicleClass: null, locale: "es-AR" };
    const at = (x: object) => (computeQuote({ ...base, ...x } as never, cfg, { now: new Date("2026-12-01T13:00:00Z") }) as any).journey.pickupAt;
    const usual = at({});
    expect(at({ pickupTime: "06:30" })).toBe(usual);
    expect(at({ pickupTime: "08:15" })).toBe("2026-12-12T11:15:00.000Z");
  });
});

describe("'¿Es alguno de estos?': Google's options when it can't confirm an address", () => {
  const setup = () => {
    const g = {
      async find(q: string) {
        const t = strip(q);
        if (t.startsWith("santa fe 3200")) return { label: "Av. Sta. Fe 3200, C1425BGT CABA", lat: -34.5880, lng: -58.4110 };
        if (t.startsWith("honduras 4800")) return { label: "Honduras 4800, C1414 CABA", lat: -34.5890, lng: -58.4290 };
        return null;   // "la plaza de los bares" isn't a place Google confirms
      },
      async candidates(q: string) {
        return strip(q).includes("plaza de los bares") ? [
          { label: "Plaza Serrano, Honduras & Jorge Luis Borges, C1414 CABA", lat: -34.58848, lng: -58.43053 },
          { label: "Plaza Armenia, Armenia 1500, C1414 CABA", lat: -34.5878, lng: -58.4270 },
        ] : [];
      },
    };
    const NOW = new Date("2026-12-01T13:00:00Z"); const cfg = demoOperatorConfig(); cfg.policy.config.lead_time_minutes = 0;
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [], geocoder: g as never };
    let conv: ConversationState = { id: "c11", operatorId: cfg.operatorId, waId: "549121", profileName: "Max", kind: "passenger", locale: "es-AR", step: "menu", draft: {} };
    const send = async (m: Record<string, unknown>) => { const r = await handleMessage(conv, { id: `w${Math.random()}`, from: conv.waId, timestamp: 0, ...m } as never, deps); conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale }; return r.replies.map(previewOf).join("\n"); };
    return { say: (text: string) => send({ rawType: "text", type: "text", text }), tap: (id: string) => send({ rawType: "interactive", type: "reply", replyId: id, replyTitle: id }), get conv() { return conv; } };
  };
  const msg = "mañana a las 18:30 desde Santa Fe 3200 hasta la plaza de los bares, voy sola sin valijas ni bolsos";

  it("lists the options; picking one prices the trip to that exact point", async () => {
    const t = setup();
    const out = await t.say(msg);
    expect(t.conv.step).toBe("pick");
    expect(out).toContain("¿Es alguno de estos?");
    expect(out).toContain("Plaza Serrano");
    expect(out).toContain("Otra dirección");
    const review = await t.tap("pick:0");
    expect(t.conv.step).toBe("review");
    expect(review).toContain("Plaza Serrano, Honduras & Jorge Luis Borges");
    expect(t.conv.draft).toMatchObject({ dropLat: -34.58848, dropLng: -58.43053 });
  });

  it("✏️ Otra dirección asks for the destination again", async () => {
    const t = setup();
    await t.say(msg);
    expect(await t.tap("pick:other")).toContain("¿A dónde vas?");
    await t.say("Honduras 4800");
    expect(t.conv.step).toBe("review");
    expect(t.conv.draft.dropoffText).toBe("Honduras 4800");
  });

  it("typing an address instead of choosing works too", async () => {
    const t = setup();
    await t.say(msg);
    await t.say("Honduras 4800");
    expect(t.conv.step).toBe("review");
    expect(t.conv.draft).toMatchObject({ dropoffText: "Honduras 4800" });
  });
});

describe("Google's answer must be about the place named", () => {
  it("another street or a town not named is only offered, never used silently", async () => {
    const { matchesTyped } = await import("@shared/geo/google.ts");
    expect(matchesTyped("Santa Fe 3200", "Av. Sta. Fe 3200, C1425BGT CABA")).toBe(true);
    expect(matchesTyped("corrientez 1659", "Av. Corrientes 1659, CABA")).toBe(true);
    expect(matchesTyped("Gral. Paz 5000", "Av. General Paz 5000")).toBe(true);
    expect(matchesTyped("Mitre 500, Avellaneda", "Av. Mitre 500, Ramos Mejía")).toBe(false);
    expect(matchesTyped("rechtsstraat 81", "Recht Boomssloot 81")).toBe(false);
    expect(matchesTyped("Hotel Madero", "Hotel Faena, Martha Salotti 445")).toBe(false);
  });
});

import { typedName, withKnownPlaces } from "@shared/geo/known.ts";
describe("places learned from completed trips", () => {
  it("are used before Google for names; addresses with numbers always go to Google", async () => {
    const google: string[] = [];
    const geo = withKnownPlaces({ async find(q: string) { google.push(q); return { label: "from Google", lat: 1, lng: 1 }; } },
      async (t) => (strip(t) === "plaza serrano" ? { label: "Plaza Serrano (aprendido)", lat: -34.58848, lng: -58.43053 } : null));
    expect((await geo.find("Plaza Serrano, Ciudad Autónoma de Buenos Aires"))?.label).toBe("Plaza Serrano (aprendido)");
    expect((await geo.find("Avenida Plaza Serrano, Ciudad Autónoma de Buenos Aires"))?.label).toBe("Plaza Serrano (aprendido)");
    expect(google).toEqual([]);
    expect((await geo.find("Serrano 1500"))?.label).toBe("from Google");
    expect((await geo.find("Teatro Colón"))?.label).toBe("from Google");
    expect(typedName("Córdoba 1280, Buenos Aires")).toBe("Córdoba 1280");
  });

  it("a place picked from the list keeps the passenger's own words on the booking", async () => {
    const g = {
      async find(q: string) { return strip(q).startsWith("santa fe 3200") ? { label: "Av. Sta. Fe 3200, C1425BGT CABA", lat: -34.5880, lng: -58.4110 } : null; },
      async candidates() { return [{ label: "Plaza Serrano, Honduras & Jorge Luis Borges, C1414 CABA", lat: -34.58848, lng: -58.43053 }]; },
    };
    const NOW = new Date("2026-12-01T13:00:00Z"); const cfg = demoOperatorConfig(); cfg.policy.config.lead_time_minutes = 0;
    const store = new MemoryStore(() => NOW);
    const deps: EngineDeps = { cfg, now: NOW, store, ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [], geocoder: g as never };
    let conv: ConversationState = { id: "c12", operatorId: cfg.operatorId, waId: "549122", profileName: "Max", kind: "passenger", locale: "es-AR", step: "menu", draft: {} };
    const send = async (m: Record<string, unknown>) => { const r = await handleMessage(conv, { id: `w${Math.random()}`, from: conv.waId, timestamp: 0, ...m } as never, deps); conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale }; };
    await send({ rawType: "text", type: "text", text: "mañana a las 18:30 desde Santa Fe 3200 hasta la plaza de los bares, voy sola sin valijas ni bolsos" });
    await send({ rawType: "interactive", type: "reply", replyId: "pick:0", replyTitle: "x" });
    const quote = [...(store as any).quotes.values()].at(-1);
    expect(quote.journey.dropoff.originalText).toBe("Plaza de los Bares");
    expect(quote.journey.dropoff.label).toContain("Plaza Serrano");
  });
});

describe("the owner's five WhatsApp tests (1 Dec 11:45), in one chat, each with the previous trip still open", () => {
  it("all pass", async () => {
    const P: [string, { label: string; lat: number; lng: number }][] = [
      ["avenida santa fe 3200", { label: "Av. Sta. Fe 3200, C1425BGT CABA", lat: -34.5880, lng: -58.4110 }],
      ["santa fe 3200", { label: "Av. Sta. Fe 3200, C1425BGT CABA", lat: -34.5880, lng: -58.4110 }],
      ["plaza serrano", { label: "Plaza Serrano, Honduras & Jorge Luis Borges, C1414 CABA", lat: -34.58848, lng: -58.43053 }],
      ["gorriti 4300", { label: "Gorriti 4300, C1414BJB CABA", lat: -34.5850, lng: -58.4300 }],
      ["junin 1760", { label: "Junín 1760, C1113 Recoleta, CABA", lat: -34.5875, lng: -58.3930 }],
      ["hotel madero", { label: "Hotel Madero, Rosario Vera Peñaloza 360, C1107CLA CABA", lat: -34.6145, lng: -58.3640 }],
      ["plaza italia", { label: "Plaza Italia, CABA", lat: -34.5810, lng: -58.4210 }],
      ["teatro colon", { label: "Teatro Colón, Cerrito 628, CABA", lat: -34.6012, lng: -58.3833 }],
    ];
    const g = { async find(t: string) { const s = strip(t); return P.find(([k]) => s.startsWith(k))?.[1] ?? null; }, async candidates() { return []; } };
    const NOW = new Date("2026-12-01T14:45:00Z"); const cfg = demoOperatorConfig(); cfg.policy.config.lead_time_minutes = 0;
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [], geocoder: g as never };
    let conv: ConversationState = { id: "c13", operatorId: cfg.operatorId, waId: "549123", profileName: "Max", kind: "passenger", locale: "es-AR", step: "menu", draft: {} };
    const say = async (text: string) => { const r = await handleMessage(conv, { id: `w${Math.random()}`, from: conv.waId, timestamp: 0, rawType: "text", type: "text", text } as never, deps); conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale }; return r.replies.map(previewOf).join("\n"); };
    const d = () => conv.draft as Record<string, unknown>;

    let out = await say("Buenas, nesesito un taxi para mañana a las 18:30. Buscame en Santa Fe al 3200, en Capital, y llebame a Plaza Serrano. Voy sola con una mochila.");
    expect(conv.step).toBe("review");
    expect(out).toContain("Av. Sta. Fe 3200"); expect(out).toContain("Plaza Serrano");
    expect(d()).toMatchObject({ date: "2026-12-02", time: "18:30", passengers: 1, largeBags: 0, carryOn: 1 });

    // A drop-off neighbourhood is enough (owner, 1 Dec 13:42): priced to Recoleta's centre, no question.
    out = await say("Vamos de Gorriti 4300 a Recoleta el viernes a las 20. Somos 3 y no llevamos equipaje.");
    expect(conv.step).toBe("review");
    expect(out).toContain("Recoleta (barrio)");
    expect(d()).toMatchObject({ placeText: "Gorriti 4300", date: "2026-12-04", time: "20:00", passengers: 3, largeBags: 0, carryOn: 0 });
    // A pickup that is only a neighbourhood still asks for the door.
    out = await say("Otro viaje: de Palermo a Junín 1760 el viernes a las 22, voy solo sin valijas ni bolsos.");
    expect(out).toContain("¿En qué dirección de *Palermo* te buscamos?");
    out = await say("Gorriti 4300");
    expect(conv.step).toBe("review");
    expect(out).toContain("Gorriti 4300");

    out = await say("Llego a Ezeiza el 12 de diciembre con AR1303 a las 7:10. Quiero ir al Hotel Madero. Somos dos con dos valijas grandes. Pasanos a buscar a las 8:15.");
    expect(conv.step).toBe("review");
    expect(d()).toMatchObject({ direction: "from_airport", airport: "EZE", placeText: "Hotel Madero", date: "2026-12-12", time: "07:10", flight: "AR1303",
      pickupTime: "08:15", passengers: 2, largeBags: 2, carryOn: 0, pickupAt: "2026-12-12T11:15:00.000Z" });

    out = await say("Otro viaje para mañana a las 10:30: desde Plaza Italia hasta el Teatro Colón. Somos cuatro y no llevamos valijas ni bolsos.");
    expect(conv.step).toBe("review");
    expect(d()).toMatchObject({ direction: "city", placeText: "Plaza Italia", dropoffText: "Teatro Colón", date: "2026-12-02", time: "10:30", passengers: 4, largeBags: 0, carryOn: 0 });
    expect(d().flight).toBeUndefined(); expect(d().pickupTime).toBeUndefined();

    out = await say("Perdón, para ese mismo viaje mejor a las once y cuarto. Ah, al final somos tres.");
    expect(conv.step).toBe("review");
    expect(d()).toMatchObject({ placeText: "Plaza Italia", dropoffText: "Teatro Colón", date: "2026-12-02", time: "11:15", passengers: 3, largeBags: 0, carryOn: 0 });
  });
});

describe("Sofía (calls): a neighbourhood alone, and a pickup time on arrivals", () => {
  const call = async (args: Record<string, unknown>) => {
    const { voiceTool, voiceToken } = await import("@shared/whatsapp/voice.ts");
    const NOW = new Date("2026-12-01T13:00:00Z");
    const hm = { async find(q: string) { return strip(q).startsWith("hotel madero") ? { label: "Hotel Madero, Rosario Vera Peñaloza 360, C1107 CABA", lat: -34.6145, lng: -58.3640 } : (PLACES[strip(q).replace(/, buenos aires$/, "")] ?? null); } };
    return (await voiceTool({ cfg: demoOperatorConfig(), store: new MemoryStore(() => NOW), now: NOW, secret: "s", statusTokenSecret: "s", publicAppUrl: "x", geocoder: hm as never,
      call: async () => ({ operatorId: "op", providerCallId: "wacid.N1", phone: "+5491100000009", waId: "5491100000009", name: null, status: "active", handledBy: "bot", endedAt: null, conversationId: null, botRoom: "r" }),
      bookingsForPhone: async () => [], note: async () => {}, sendWhatsApp: async () => true } as never,
      { callId: "wacid.N1", token: await voiceToken("s", "wacid.N1"), action: "quote", args })).body as Record<string, any>;
  };
  it("a drop-off of only 'Recoleta' is priced; a pickup of only 'Palermo' asks for the street and number", async () => {
    const to = await call({ direction: "city", address: "Corrientes 1659", dropoffAddress: "Recoleta", date: "2026-12-04", time: "20:00", passengers: 3, largeBags: 0, carryOn: 0 });
    expect(to.ok).toBe(true);
    expect(String(to.dropoffAddress)).toContain("Recoleta (barrio)");
    const from = await call({ direction: "city", address: "Palermo", dropoffAddress: "Hotel Madero", date: "2026-12-04", time: "20:00", passengers: 3, largeBags: 0, carryOn: 0 });
    expect(from).toMatchObject({ ok: false, askExactAddress: { which: "pickup", area: "Palermo" } });
    expect(String(from.say)).toContain("calle y altura");
  });
  it("an arrival with pickup_time 08:15 is picked up at 08:15, not landing + the usual wait", async () => {
    const base = { direction: "from_airport", airport: "EZE", zone: "puerto_madero", address: "Hotel Madero", date: "2026-12-12", time: "07:10", flight: "AR1303", passengers: 2, largeBags: 2, carryOn: 0 };
    const asked = await call({ ...base, pickupTime: "08:15" });
    const usual = await call(base);
    expect(asked.ok).toBe(true);
    expect(String(asked.pickup)).toMatch(/8:15|08:15/);
    expect(String(usual.pickup)).not.toMatch(/8:15|08:15/);
  });
  it("Fish's pickup_time text reaches the tool", async () => {
    const { fishArgs } = await import("@shared/whatsapp/fishAgent.ts");
    expect(fishArgs("quote", { direction: "from_airport", pickup_time: "08:15" })).toMatchObject({ pickupTime: "08:15" });
  });
});

describe("Sofía (calls): an arrival without a flight number (2 Dec tests)", () => {
  it("quotes and books it with the flight empty, as Fish sends it; the booking is flight pending", async () => {
    const { voiceTool, voiceToken } = await import("@shared/whatsapp/voice.ts");
    const { fishArgs } = await import("@shared/whatsapp/fishAgent.ts");
    const NOW = new Date("2026-12-01T12:00:00Z");
    const store = new MemoryStore(() => NOW);
    const sentWa: string[] = [];
    const deps = { cfg: demoOperatorConfig(), store, now: NOW, secret: "s", statusTokenSecret: "s", publicAppUrl: "https://x.test",
      call: async () => ({ operatorId: "op", providerCallId: "wacid.NF", phone: "+5491124073544", waId: "5491124073544", name: "Nicolás",
        status: "active", handledBy: "bot", endedAt: null, conversationId: null, botRoom: "r" }),
      bookingsForPhone: async () => [], note: async () => {}, sendWhatsApp: async (_c: unknown, m: { text?: string }) => { sentWa.push(m.text ?? JSON.stringify(m)); return true; } };
    const run = async (action: string, args: Record<string, unknown>) => (await voiceTool(deps as never,
      { callId: "wacid.NF", token: await voiceToken("s", "wacid.NF"), action, args })).body as Record<string, any>;
    const q = await run("quote", fishArgs("quote", { direction: "from_airport", airport: "MDZ", zone: "godoy_cruz", address: "Hotel Huentala",
      date: "2026-12-03", time: "06:00", passengers: "1", large_bags: "2", carry_on: "3", flight: "", address_confirmed: "true" }));
    expect(q.ok, JSON.stringify(q)).toBe(true);
    expect(q.pickup).toMatch(/06:30/);                       // landing + Mendoza's 30 min
    const b = await run("book", fishArgs("book", { quote_id: q.quoteId, name: "Nicolás", payment_mode: "pay_on_pickup_cash", notes: "" }));
    expect(b.ok, JSON.stringify(b)).toBe(true);
    const row = [...(store as any).bookings.values()].at(-1);
    expect(row.flightDesignator ?? null).toBeNull();
    expect(JSON.stringify(row)).toContain("flight_pending");
    expect(JSON.stringify(b)).toMatch(/WhatsApp/i);          // she asks for the number on WhatsApp later
  });
});
