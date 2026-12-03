import { describe, expect, it } from "vitest";
import { parseCount, parseFlight, parsePlace, saysNoFlightNumber, wordsToDigits } from "@shared/whatsapp/parse.ts";
import { MemoryStore } from "@shared/api/memoryStore.ts";
import type { Extractor } from "@shared/whatsapp/ai.ts";
import { handleMessage, type ConversationState, type EngineDeps } from "@shared/whatsapp/engine.ts";
import { previewOf } from "@shared/whatsapp/meta.ts";
import { demoOperatorConfig } from "@shared/domain/fixtures.ts";
it("flight numbers said aloud (voice notes): pairs, words, airline names; never cut short", () => {
  const cases: [string, string | null][] = [
    ["vuelo ar 1303", "AR1303"], ["LA-4521 llega", "LA4521"], ["AR 13 93", "AR1393"], ["AR 131 514", null],
    ["Mi vuelo es el Aerolíneas Argentinas 13 93", "AR1393"], ["el vuelo es A R mil trescientos noventa y tres", "AR1393"],
    ["aerolineas trece noventa y tres", "AR1393"], ["LATAM ocho cero cinco cero", "LA8050"],
    ["vuelo AR1393", "AR1393"], ["flight American nine nine seven", "AA997"], ["American Airlines 997", "AA997"],
    ["llego a las 6 con dos valijas", null], ["Somos dos personas y llevamos dos valijas grandes.", null],
    ["Hola, ¿qué tal? Mira, llego mañana a las seis y necesito que me lleven hasta el hotel familiar Gorriti.", null],
    ["Quiero reservar un taxi desde el aeropuerto de Ezeiza", null], ["es el a erre uno tres nueve tres", "AR1393"],
    ["vuelo de Iberia 6845", "IB6845"], ["Flybondi 5012", "FO5012"], ["thirteen ninety three AR", null],
  ];
  for (const [t, want] of cases) expect([t, parseFlight(t)]).toEqual([t, want]);
  // Answering "what's your flight number?": spelled letters count on their own.
  expect(parseFlight("A R trece noventa y tres", true)).toBe("AR1393");
  expect(parseFlight("a r uno tres nueve tres", true)).toBe("AR1393");
  // …but not inside ordinary sentences.
  expect(parseFlight("y a las 13 llego")).toBeNull();
  expect(parseFlight("somos 2 y a las 6 aterrizamos", true)).toBeNull();
  expect(wordsToDigits("cuarenta y cuatro cero dos".split(" "))).toBe("4402");
  expect(wordsToDigits("mil trescientos noventa y tres".split(" "))).toBe("1393");
});

it("voice notes while waiting for the flight: no false 'not valid', replies in Spanish, spoken flight taken (30/11 test chat)", async () => {
  const NOW = new Date("2026-11-30T19:50:00Z");
  const cfg = demoOperatorConfig();
  const ai: Extractor = { extract: async () => ({ direction: "from_airport", airport: "EZE", address: "hotel familiar Gorriti", language: "es" }) };
  const geocoder = { async find(q: string) { return /gorriti/i.test(q) ? { label: "Hotel Familiar Gorriti, Gorriti 3944, CABA", lat: -34.579, lng: -58.433 } : null; } };
  const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai, geocoder, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [] };
  let conv: ConversationState = { id: "c1", operatorId: cfg.operatorId, waId: "5491100000000", profileName: "Max", kind: "passenger", locale: "en", step: "flight",
    draft: { direction: "from_airport", airport: "EZE", zoneCode: "palermo", placeText: "Hotel Familiar Gorriti", date: "2026-12-01", time: "16:00" } };
  const say = async (text: string) => {
    const r = await handleMessage(conv, { id: `w${text.length}`, from: conv.waId, timestamp: 0, rawType: "audio", type: "text", text, voice: true } as never, deps);
    conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
    return r.replies.map(previewOf).join("\n");
  };
  const first = await say("Hola, buenas tardes. Quiero reservar un taxi desde el aeropuerto de Ezeiza hasta el hotel familiar Gorriti en Capital Federal.");
  expect(first).not.toMatch(/no parece válido|doesn't look right/);
  expect(first).not.toContain("¿En qué zona");                               // the hotel's zone comes from the map
  expect(conv.draft.zoneCode).toBe("palermo");
  expect(first).toContain("Tarifa fija");                                  // a fresh request: price first, the old date isn't assumed
  expect(first).toContain("elegí el día y la hora");
  expect(conv.draft.date).toBeUndefined();
  expect(conv.locale).toBe("es-AR");
  await say("Mi vuelo es el Aerolíneas Argentinas 13 93");
  expect(conv.draft.flight).toBe("AR1393");
  conv.step = "flight";
  expect(await say("AR 131 514")).toContain("no parece válido");          // 6 digits: asked again, never cut to AR131
});

it("voice notes without the AI: spoken time, hotel, people and bags; a fresh request replaces the old draft (30/11 20:06)", async () => {
  const NOW = new Date("2026-11-30T20:06:00Z");
  const cfg = demoOperatorConfig();
  const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [] };
  let conv: ConversationState = { id: "c1", operatorId: cfg.operatorId, waId: "5491100000000", profileName: "Max", kind: "passenger", locale: "es-AR", step: "flight",
    draft: { direction: "from_airport", airport: "EZE", zoneCode: "microcentro", placeText: "Retiro", date: "2026-12-01", time: "04:30", passengers: 2, largeBags: 2 } };
  const say = async (text: string) => {
    const r = await handleMessage(conv, { id: `w${text.length}`, from: conv.waId, timestamp: 0, rawType: "audio", type: "text", text, voice: true } as never, deps);
    conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
    return r.replies.map(previewOf).join("\n");
  };
  await say("Hola, ¿qué tal? Mira, llego mañana a las seis y necesito que me lleven hasta el hotel familiar Gorriti. Somos dos personas y llevamos dos valijas grandes.");
  expect(conv.draft).toMatchObject({ placeText: "Hotel Familiar Gorriti", time: "06:00", date: "2026-12-01", passengers: 2, largeBags: 2 });
  await say("Quiero reservar un taxi desde el aeropuerto de Ezeiza hasta el hotel Alvear Palace mañana a las tres de la tarde.");
  // "un taxi … a las tres de la tarde" is when the car is wanted (pickup), not the landing (changed 3 Dec).
  expect(conv.draft).toMatchObject({ direction: "from_airport", airport: "EZE", placeText: "Hotel Alvear Palace", pickupTime: "15:00" });
  expect(conv.draft.time).toBeUndefined();
  expect(conv.draft.passengers).toBeUndefined();                              // the old trip's details are gone
});

it("addresses as Argentines say them in voice notes (30/11 20:42)", () => {
  expect(parsePlace("Buenas, necesito un traslado desde Ezeiza hasta la calle Gorriti al 4300 en Palermo.")).toBe("Gorriti 4300");
  expect(parsePlace("a la avenida santa fe al 3200")).toBe("Av. Santa Fe 3200");
  expect(parsePlace("hasta Honduras 5600 en Palermo")).toBe("Honduras 5600");
  expect(parsePlace("hasta el hotel familiar Gorriti. Somos dos")).toBe("Hotel Familiar Gorriti");
  for (const t of ["llego a las 6 en Ezeiza", "somos 2 en el vuelo AR 1393", "desde Ezeiza a Palermo", "a las 16 horas", "Llego a Ezeiza mañana 10:30 en el AR1303", "llego a Ezeiza 10:30", "a Aeroparque 18 hs"]) expect([t, parsePlace(t)]).toEqual([t, null]);
});

it("small talk isn't a question; a voice note with trip details is booking data (30/11 21:16)", async () => {
  const { looksLikeQuestion } = await import("@shared/whatsapp/engine.ts");
  const { mentionsDay } = await import("@shared/whatsapp/parse.ts");
  expect(looksLikeQuestion("Hola, ¿qué tal? Mira, llego mañana a las seis y necesito que me lleven hasta el hotel Familiar Gorriti.")).toBe(false);
  expect(looksLikeQuestion("¿Dónde me espera el chofer?")).toBe(true);
  expect(looksLikeQuestion("Hola, ¿tienen sillas para bebé?")).toBe(true);
  expect(mentionsDay("Buenas, necesito un traslado desde Ezeiza hasta la calle Gorriti al 4300 en Palermo.")).toBe(false);
  expect(mentionsDay("llego mañana a las seis")).toBe(true);
  expect(mentionsDay("el 3 de diciembre")).toBe(true);
  expect(mentionsDay("vuelvo el viernes")).toBe(true);
  expect(mentionsDay("28/11 14:30")).toBe(true);

  const NOW = new Date("2026-11-30T21:16:00Z");
  const cfg = demoOperatorConfig();
  let asked = 0;
  // An AI that, like the real one tonight, fills in today's date although no day was said.
  const ai: Extractor = { extract: async () => ({ direction: "from_airport", airport: "EZE", address: "calle Gorriti al 4300", date: "2026-11-30", language: "es" }) };
  const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [],
    assistant: { async reply() { asked++; return { action: "answer", reply: "Necesito que me confirmes la hora de llegada…", language: "es" }; } } };
  let conv: ConversationState = { id: "c1", operatorId: cfg.operatorId, waId: "5491100000000", profileName: "Max", kind: "passenger", locale: "es-AR", step: "time",
    draft: { direction: "from_airport", airport: "EZE", zoneCode: "palermo", placeText: "Gorriti 4300" } };
  const say = async (text: string) => {
    const r = await handleMessage(conv, { id: `w${text.length}`, from: conv.waId, timestamp: 0, rawType: "audio", type: "text", text, voice: true } as never, deps);
    conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
    return r.replies.map(previewOf).join("\n");
  };
  await say("Hola, ¿qué tal? Mira, llego mañana a las seis y necesito que me lleven hasta el hotel Familiar Gorriti. Somos dos personas y llevamos dos valijas grandes.");
  expect(asked).toBe(0);                                                       // not sent to the assistant
  expect(conv.draft).toMatchObject({ date: "2026-12-01", time: "06:00", passengers: 2, largeBags: 2 });
  expect(conv.draft.placeText).toMatch(/Gorriti/);

  conv = { ...conv, step: "date", draft: {} };
  const r = await say("Buenas, necesito un traslado desde Ezeiza hasta la calle Gorriti al 4300 en Palermo.");
  expect(conv.draft.date).toBeUndefined();                                     // the AI's "today" isn't taken
  expect(r).toContain("elegí el día y la hora");                                // price card, then the day
});

it("no flight number yet: the booking carries on with the landing time, never 'not valid' (1/12 and 2/12 Nicolás)", async () => {
  const { noFlight } = await import("@shared/whatsapp/parse.ts");
  for (const t of ["No lo tengo", "no tengo el número", "No sé", "después te lo paso", "todavía no", "ni idea", "no", "I don't have it", "I'll send it later"])
    expect([t, noFlight(t)]).toEqual([t, true]);
  for (const t of ["AR1303", "Ar1303", "16:00", "somos dos", "el vuelo es AR 1393"]) expect([t, noFlight(t)]).toEqual([t, false]);
  const NOW = new Date("2026-12-01T17:53:00Z");
  const cfg = demoOperatorConfig();
  const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [] };
  let conv: ConversationState = { id: "c1", operatorId: cfg.operatorId, waId: "5491124073544", profileName: "Nicolás", kind: "passenger", locale: "es-AR", step: "flight",
    draft: { direction: "from_airport", airport: "EZE", zoneCode: "palermo", placeText: "Hotel Familiar Gorriti", date: "2026-12-02", time: "16:00", passengers: 2, largeBags: 3, carryOn: 4 } };
  let n = 0;
  const say = async (text: string) => {
    const r = await handleMessage(conv, { id: `w${n++}`, from: conv.waId, timestamp: 0, type: "text", text } as never, deps);
    conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
    return { text: r.replies.map(previewOf).join("\n"), staff: r.needsStaff };
  };
  const first = await say("No lo tengo");
  expect(first.text).not.toContain("no parece válido");
  expect(first.text).toContain("Seguimos con la hora de aterrizaje que nos diste (16:00)");
  expect(first.staff).toBeFalsy();
  expect(conv.step).not.toBe("flight");                                    // not asked again
  expect(conv.draft.flightPending).toBe(true);
  // It goes all the way to the summary, which says the flight is to follow.
  let guard = 0, text = first.text;
  while (!text.includes("Resumen de tu reserva") && guard++ < 6) text = (await say(conv.step === "review" ? "sí" : "1")).text;
  expect(text).toContain("*Vuelo:* pendiente");
  // Found it after all: they can still send it, and it's used.
  conv = { ...conv, step: "flight", draft: { ...conv.draft, flightPending: undefined } };
  const found = await say("Ar1303");
  expect(conv.draft.flight).toBe("AR1303");
  expect(found.text).not.toContain("no parece válido");
  // A real mistyped number is still "not valid".
  conv = { ...conv, step: "flight", draft: { ...conv.draft, flight: undefined } };
  expect((await say("AR 131 514")).text).toContain("no parece válido");
});

describe("said in a whole message (2 Dec tests)", () => {
  it("recognises 'no flight number' anywhere, but not other no's", () => {
    for (const t of ["somos 3 con 3 valijas, no tengo el número de vuelo", "No sé el nro de vuelo todavía", "sin número de vuelo",
      "I don't have the flight number yet", "we don't know our flight", "no flight number, sorry"]) expect(saysNoFlightNumber(t), t).toBe(true);
    for (const t of ["no tengo valijas", "no sé la dirección", "mi vuelo es el AR1303", "no, gracias", "más tarde te confirmo la hora"])
      expect(saysNoFlightNumber(t), t).toBe(false);
  });
  it("'2 large bags' / '3 big suitcases' count as suitcases", () => {
    expect(parseCount("2 people, 2 large bags and 1 carry-on", "large")).toBe(2);
    expect(parseCount("3 big suitcases", "large")).toBe(3);
    expect(parseCount("2 valijas grandes", "large")).toBe(2);
    expect(parseCount("2 people, 2 large bags and 1 carry-on", "carry")).toBe(1);
  });
});
