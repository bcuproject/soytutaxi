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
  it("the named hotel among the results wins over Google's first pick", async () => {
    const hit = await geo([hostel, hotel]).find("hotel Córdoba", near);
    expect(hit?.label).toBe("Hotel Córdoba, Bv. San Juan 77, X5000 Córdoba");
    expect(hit?.differs).toBeUndefined();
  });
});
