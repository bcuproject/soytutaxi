import { describe, expect, it } from "vitest";
import { MemoryStore } from "@shared/api/memoryStore.ts";
import { handleMessage, type ConversationState, type EngineDeps } from "@shared/whatsapp/engine.ts";
import { previewOf } from "@shared/whatsapp/meta.ts";
import { demoOperatorConfig } from "@shared/domain/fixtures.ts";
import { extractAll, parseCityTrip } from "@shared/whatsapp/parse.ts";
import { cityFare, computeQuote } from "@shared/domain/quote.ts";
import { quoteCity } from "@shared/geo/google.ts";

const PLACES: Record<string, { label: string; lat: number; lng: number }> = {
  "corrientes 1659": { label: "Av. Corrientes 1659, CABA", lat: -34.6045, lng: -58.3915 },
  "puerto madero": { label: "Puerto Madero, CABA", lat: -34.6118, lng: -58.3627 },
  "av. santa fe 3253": { label: "Av. Santa Fe 3253, CABA", lat: -34.5880, lng: -58.4110 },
  "retiro": { label: "Terminal de Ómnibus Retiro, CABA", lat: -34.5913, lng: -58.3740 },
};
const geocoder = {
  async find(text: string) { return PLACES[text.toLowerCase().replace(/, buenos aires$/, "").trim()] ?? null; },
  async route() { return { km: 4.2, min: 14 }; },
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

    await say("Hola, me mandas un auto para mañana a las 21 hs? Salgo de corrientes 1659 y voy a puerto madero. Somos 4.");
    expect(conv.draft).toMatchObject({ direction: "city", placeText: "Corrientes 1659", dropoffText: "Puerto Madero", date: "2026-12-02", time: "21:00", passengers: 4 });
    expect(conv.draft.airport).toBeUndefined();
    let out = await tap("bags:0");
    if (conv.step === "carry") out = await tap("carry:0");
    expect(conv.step).toBe("review");
    expect(out).toContain("Av. Corrientes 1659");
    expect(out).toContain("Puerto Madero");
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
        args: { direction: "city", address: "Corrientes 1659", dropoffAddress: "Puerto Madero", date: "2026-12-02", time: "10:00", passengers: 2, largeBags: 0, carryOn: 0, addressConfirmed: true } });
    const body = r.body as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, distanceKm: 4.2 });
    expect(String(body.dropoffAddress)).toContain("Puerto Madero");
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
    const { out } = await t.say("Mañana a las 10 salgo de corrientes 1659 y voy a puerto madero. Somos 2 con 1 valija y 1 bolso de mano. Mi mamá usa silla de ruedas plegable y puede pasar al asiento, y llevo un bebé ¿tienen sillita?");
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
  const trip = { direction: "city", address: "Corrientes 1659", dropoffAddress: "Puerto Madero", date: "2026-12-02", time: "10:00", passengers: 2, largeBags: 0, carryOn: 0 };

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
