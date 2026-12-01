import { describe, expect, it } from "vitest";
import { aiRoute, makeExtractor } from "@shared/whatsapp/ai.ts";

describe("AI key: provider picked from the key, so only AI_API_KEY is needed", () => {
  it("routes each kind of key to its own provider and model", () => {
    expect(aiRoute({ apiKey: "sk_lov_123" })).toMatchObject({ provider: "lovable", base: "https://ai.gateway.lovable.dev/v1", model: "google/gemini-3-flash-preview", headers: { "Lovable-API-Key": "sk_lov_123" } });
    expect(aiRoute({ apiKey: "sk-proj-abc" })).toMatchObject({ provider: "openai", base: "https://api.openai.com/v1", model: "gpt-4o-mini", headers: { Authorization: "Bearer sk-proj-abc" } });
    expect(aiRoute({ apiKey: "  AIzaSyXYZ " })).toMatchObject({ provider: "gemini", base: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.5-flash", headers: { Authorization: "Bearer AIzaSyXYZ" } });
    expect(aiRoute({ apiKey: "sk-or-v1-abc" })).toMatchObject({ provider: "openrouter", model: "openai/gpt-4o-mini" });
  });

  it("AI_BASE_URL / AI_MODEL still win", () => {
    expect(aiRoute({ apiKey: "sk-proj-abc", baseUrl: "https://api.groq.com/openai/v1/", model: "llama-3.3-70b" }))
      .toMatchObject({ provider: "api.groq.com", base: "https://api.groq.com/openai/v1", model: "llama-3.3-70b" });
    expect(aiRoute({ apiKey: "anything", baseUrl: "https://ai.gateway.lovable.dev/v1" })).toMatchObject({ provider: "lovable", model: "google/gemini-3-flash-preview" });
  });

  it("an OpenAI key really calls OpenAI with a Bearer header", async () => {
    const seen: { url: string; auth: string; model: string }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const h = init.headers as Record<string, string>;
      seen.push({ url: String(url), auth: h.Authorization, model: JSON.parse(String(init.body)).model });
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"time":"06:00","flight":"AR1393"}' } }] }));
    }) as typeof fetch;
    const out = await makeExtractor({ apiKey: "sk-proj-abc" }, fetchImpl).extract("llego a las seis en el AR1393", { today: "2026-11-30", weekday: "Monday", locale: "es-AR", zones: [], awaiting: "menu" });
    expect(out).toMatchObject({ time: "06:00", flight: "AR1393" });
    expect(seen[0]).toEqual({ url: "https://api.openai.com/v1/chat/completions", auth: "Bearer sk-proj-abc", model: "gpt-4o-mini" });
  });
});

import { toGraphPayload } from "@shared/whatsapp/meta.ts";
describe("booking summary card", () => {
  it("sends the banner as the message picture, with the footer and the buttons", () => {
    const p = toGraphPayload("5491100000000", { type: "buttons", text: "🚕 *SoyTuTaxi — Resumen de tu reserva*", footer: "SoyTuTaxi — Siempre a tu lado",
      headerImage: "https://raw.githubusercontent.com/bcuproject/soytutaxi/main/public/wa-header.png", buttons: [{ id: "review:confirm", title: "✅ Confirmar" }] }) as Record<string, any>;
    expect(p.interactive.header).toEqual({ type: "image", image: { link: "https://raw.githubusercontent.com/bcuproject/soytutaxi/main/public/wa-header.png" } });
    expect(p.interactive.footer).toEqual({ text: "SoyTuTaxi — Siempre a tu lado" });
    expect(p.interactive.action.buttons[0].reply.id).toBe("review:confirm");
    const plain = toGraphPayload("5491100000000", { type: "buttons", text: "x", buttons: [{ id: "a", title: "A" }] }) as Record<string, any>;
    expect(plain.interactive.header).toBeUndefined();
  });
});

import { MemoryStore } from "@shared/api/memoryStore.ts";
import { handleMessage, type ConversationState, type EngineDeps } from "@shared/whatsapp/engine.ts";
import { previewOf } from "@shared/whatsapp/meta.ts";
import { demoOperatorConfig } from "@shared/domain/fixtures.ts";
describe("📅 Fecha y hora on the summary", () => {
  it("shows the button, and tapping it asks for the date again keeping everything else", async () => {
    const NOW = new Date("2026-11-27T12:00:00Z"); const cfg = demoOperatorConfig();
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [] };
    let conv: ConversationState = { id: "c1", operatorId: cfg.operatorId, waId: "549110", profileName: "Max", kind: "passenger", locale: "es-AR", step: "carry",
      draft: { direction: "from_airport", airport: "EZE", zoneCode: "palermo", placeText: "Honduras 5600", date: "2026-11-28", time: "06:00", flight: "AR1393", passengers: 2, largeBags: 2 } };
    const tap = async (id: string) => {
      const r = await handleMessage(conv, { id: `w${id}`, from: "549110", timestamp: 0, rawType: "interactive", type: "reply", replyId: id, replyTitle: id } as never, deps);
      conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
      return r.replies;
    };
    const review = await tap("carry:1");
    const card = review.at(-1)!;
    expect(card.type === "buttons" && card.buttons.map((b) => b.title)).toEqual(["✅ Confirmar", "📅 Fecha y hora", "✏️ Cambiar"]);
    expect(previewOf(card)).toContain("Escribí *staff*");
    const next = (await tap("change:when")).map(previewOf).join("\n");
    expect(next).toContain("¿Qué día llegás?");
    expect(conv.draft.date).toBeUndefined();
    expect(conv.draft).toMatchObject({ placeText: "Honduras 5600", flight: "AR1393", passengers: 2 });
  });
});

describe("price first, like the BCU chat (30/11 21:34)", () => {
  it("'desde Ezeiza hasta la calle Gorriti al 4300 en Palermo' → price card with 📅; then the day, then the flight", async () => {
    const NOW = new Date("2026-11-30T21:34:00Z"); const cfg = demoOperatorConfig();
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [],
      reviewImage: "https://example.test/banner.png",
      geocoder: { async find() { return { label: "Gorriti 4300, C1414BJB CABA", lat: -34.585, lng: -58.43 }; } } };
    let conv: ConversationState = { id: "c1", operatorId: cfg.operatorId, waId: "447424993772", profileName: "Max", kind: "passenger", locale: "es-AR", step: "menu", draft: {} };
    const say = async (text: string) => {
      const r = await handleMessage(conv, { id: `w${text.length}`, from: conv.waId, timestamp: 0, rawType: "text", type: "text", text } as never, deps);
      conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
      return r.replies;
    };
    const card = (await say("Buenas, necesito un traslado desde Ezeiza hasta la calle Gorriti al 4300 en Palermo.")).at(-1)!;
    expect(card.type).toBe("buttons");
    if (card.type !== "buttons") throw new Error();
    expect(card.headerImage).toBe("https://example.test/banner.png");
    expect(card.text).toContain("*Destino:* Gorriti 4300, C1414BJB CABA (Palermo) ✅");
    expect(card.text).toMatch(/Tarifa fija: USD\s*30,00/);
    expect(card.buttons.map((b) => b.title)).toEqual(["📅 Fecha y hora", "✏️ Cambiar", "👤 Staff"]);
    expect(conv.draft.date).toBeUndefined();
    expect(conv.draft.quoteId).toBeUndefined();                    // nothing booked or held: it's only the price
    const next = (await say("mañana 06:00")).map(previewOf).join("\n");
    expect(conv.draft).toMatchObject({ date: "2026-12-01", time: "06:00" });
    expect(next).toContain("número de vuelo");
  });
});

describe("going TO the airport in a voice note (30/11 22:01)", () => {
  it("'desde el hotel familiar Gorriti hasta Ezeiza … el vuelo sale a las diez' while the bot waited for another address", async () => {
    const { parseDirection, parsePlace } = await import("@shared/whatsapp/parse.ts");
    const said = "Hola, necesito reservar un traslado para mañana a las seis y media de la mañana, desde el hotel familiar Gorriti hasta Ezeiza. Somos tres pasajeros, tenemos dos valijas y el vuelo sale a las diez.";
    expect(parseDirection(said)).toBe("to_airport");
    expect(parsePlace(said)).toBe("Hotel Familiar Gorriti");
    expect(parseDirection("desde Ezeiza hasta la calle Gorriti al 4300")).toBe("from_airport");
    expect(parseDirection("llego a Ezeiza mañana, voy hasta Palermo")).toBe("from_airport");

    const NOW = new Date("2026-11-30T22:01:00Z"); const cfg = demoOperatorConfig();
    const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test", bookingsForPhone: async () => [],
      geocoder: { async find() { return { label: "Hotel Familiar Gorriti, Gorriti 3944, CABA", lat: -34.585, lng: -58.43 }; } } };
    let conv: ConversationState = { id: "c1", operatorId: cfg.operatorId, waId: "447424993772", profileName: "Max", kind: "passenger", locale: "es-AR", step: "address",
      draft: { direction: "from_airport", airport: "EZE", zoneCode: "microcentro" } };
    const r = await handleMessage(conv, { id: "w1", from: conv.waId, timestamp: 0, rawType: "audio", type: "text", text: said, voice: true } as never, deps);
    conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
    expect(conv.draft).toMatchObject({ direction: "to_airport", airport: "EZE", placeText: "Hotel Familiar Gorriti", date: "2026-12-01", time: "06:30", passengers: 3, largeBags: 2 });
    expect(conv.draft.zoneCode).toBe("palermo");                       // from the map, not the old Microcentro
    expect(r.replies.map(previewOf).join("\n")).not.toContain("¿Tu viaje es *desde*");
  });
});

describe("transfer rings the on-call WhatsApp (Jack, 01/12)", () => {
  it("the answer to a business-initiated call is read from the webhook; the allow-calls request has WhatsApp's shape", async () => {
    const { parseWebhook } = await import("@shared/whatsapp/meta.ts");
    const p = parseWebhook({ entry: [{ changes: [{ field: "calls", value: { metadata: { phone_number_id: "1" },
      calls: [{ id: "wacid.OUT1", from: "5491100000001", to: "5491124073544", event: "connect", direction: "BUSINESS_INITIATED",
        session: { sdp_type: "answer", sdp: "v=0 answer" } }] } }] }] });
    expect(p.calls[0]).toMatchObject({ id: "wacid.OUT1", event: "connect", answerSdp: "v=0 answer" });
    expect(p.calls[0].sdp).toBeUndefined();                                       // not mistaken for a customer calling in
    expect(toGraphPayload("5491124073544", { type: "call_permission", text: "Permití las llamadas" })).toMatchObject({
      to: "5491124073544", type: "interactive",
      interactive: { type: "call_permission_request", body: { text: "Permití las llamadas" }, action: { name: "call_permission_request" } } });
  });

  it("the webhook hands the answer to LiveKit and records no incoming call", async () => {
    const { processWebhook } = await import("@shared/whatsapp/service.ts");
    const { parseWebhook } = await import("@shared/whatsapp/meta.ts");
    const connected: string[] = [];
    let incoming = 0;
    const deps = { config: async () => demoOperatorConfig(), log: () => {},
      voiceBot: { accept: async () => {}, disconnect: async () => {}, connect: async (id: string, sdp: string) => { connected.push(`${id}|${sdp}`); } },
      db: { callIncoming: async () => { incoming++; }, callRoute: async () => ({ mode: "desk" }) } } as never;
    await processWebhook(parseWebhook({ entry: [{ changes: [{ field: "calls", value: { metadata: { phone_number_id: "1" },
      calls: [{ id: "wacid.OUT2", from: "5491100000001", event: "connect", session: { sdp_type: "answer", sdp: "v=0 a2" } }] } }] }] }), deps);
    expect(connected).toEqual(["wacid.OUT2|v=0 a2"]);
    expect(incoming).toBe(0);
  });

  it("the transfer tool rings the on-call WhatsApp once the Central request is recorded", async () => {
    const { voiceTool, voiceToken } = await import("@shared/whatsapp/voice.ts");
    const NOW = new Date("2026-12-01T00:30:00Z");
    const rang: string[] = [];
    const r = await voiceTool({ cfg: demoOperatorConfig(), store: new MemoryStore(() => NOW), now: NOW, secret: "s", statusTokenSecret: "s", publicAppUrl: "x",
      call: async () => ({ operatorId: "op", providerCallId: "wacid.C1", phone: "+5491100000002", waId: "5491100000002", name: null, status: "active",
        handledBy: "bot", endedAt: null, conversationId: null, botRoom: "stt-call-1" }),
      bookingsForPhone: async () => [], note: async () => {}, sendWhatsApp: async () => true,
      transfer: async () => ({ ok: true }), ringStaff: async (c, reason) => { rang.push(`${c.botRoom}|${reason}`); return { ok: true }; } },
      { callId: "wacid.C1", token: await voiceToken("s", "wacid.C1"), action: "transfer", args: { reason: "Quiere modificar su reserva" } });
    expect(r.body).toMatchObject({ ok: true });
    expect(rang).toEqual(["stt-call-1|Quiere modificar su reserva"]);
  });
});
