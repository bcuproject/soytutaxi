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
