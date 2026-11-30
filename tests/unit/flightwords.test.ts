import { expect, it } from "vitest";
import { parseFlight, wordsToDigits } from "@shared/whatsapp/parse.ts";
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
  const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [] };
  let conv: ConversationState = { id: "c1", operatorId: cfg.operatorId, waId: "5491100000000", profileName: "Max", kind: "passenger", locale: "en", step: "flight",
    draft: { direction: "from_airport", airport: "EZE", zoneCode: "palermo", placeText: "Hotel Familiar Gorriti", date: "2026-12-01", time: "16:00" } };
  const say = async (text: string) => {
    const r = await handleMessage(conv, { id: `w${text.length}`, from: conv.waId, timestamp: 0, rawType: "audio", type: "text", text, voice: true } as never, deps);
    conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
    return r.replies.map(previewOf).join("\n");
  };
  const first = await say("Hola, buenas tardes. Quiero reservar un taxi desde el aeropuerto de Ezeiza hasta el hotel familiar Gorriti en Capital Federal.");
  expect(first).not.toMatch(/no parece válido|doesn't look right/);
  expect(first).toContain("número de vuelo");
  expect(conv.locale).toBe("es-AR");
  await say("Mi vuelo es el Aerolíneas Argentinas 13 93");
  expect(conv.draft.flight).toBe("AR1393");
  conv.step = "flight";
  expect(await say("AR 131 514")).toContain("no parece válido");          // 6 digits: asked again, never cut to AR131
});
