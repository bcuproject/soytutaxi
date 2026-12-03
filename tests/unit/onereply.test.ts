import { describe, expect, it } from "vitest";
import { MemoryStore } from "@shared/api/memoryStore.ts";
import { handleMessage, type ConversationState, type EngineDeps } from "@shared/whatsapp/engine.ts";
import { previewOf } from "@shared/whatsapp/meta.ts";
import { demoOperatorConfig } from "@shared/domain/fixtures.ts";
import type { AssistantReply } from "@shared/whatsapp/ai.ts";

// 3 Dec review: one message got several replies (AI text + our hand-off line + the welcome menu), and a "book"
// lead-in from the AI asked its own question 2 s before the flow's flight question.
function chat(reply: AssistantReply, step: string, draft: Record<string, unknown>, locale: "en" | "es-AR" = "en") {
  const NOW = new Date("2026-12-01T13:00:00Z"); const cfg = demoOperatorConfig(); cfg.policy.config.lead_time_minutes = 0;
  const deps: EngineDeps = { cfg, now: NOW, store: new MemoryStore(() => NOW), ai: null, statusTokenSecret: "s", publicAppUrl: "https://x.test",
    bookingsForPhone: async () => [], assistant: { async reply() { return reply; } } };
  let conv: ConversationState = { id: "c1", operatorId: cfg.operatorId, waId: "447000000001", profileName: "Max", kind: "passenger", locale, step: step as never, draft: draft as never };
  return async (text: string) => {
    const r = await handleMessage(conv, { id: `w${Math.random()}`, from: conv.waId, timestamp: 0, rawType: "text", type: "text", text } as never, deps);
    conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
    return { replies: r.replies.map(previewOf), step: r.step, needsStaff: r.needsStaff };
  };
}

describe("one message, one coherent reply", () => {
  it("mid-booking hand-off: only our hand-off line, no AI text and no welcome menu", async () => {
    const say = chat({ action: "staff", reply: "Parece que necesitas ayuda. Te voy a conectar con un miembro del equipo.", language: "es" },
      "passengers", { direction: "from_airport", airport: "EZE", zoneCode: "palermo", date: "2026-12-02", time: "10:00", flight: "AR1303" });
    const out = await say("can you tell me who I can talk to about this?");
    expect(out.replies).toHaveLength(1);
    expect(out.replies[0]).toContain("someone from the team");
    expect(out.step).toBe("handoff");
  });

  it("menu hand-off: one line too", async () => {
    const say = chat({ action: "staff", reply: "Te paso con alguien.", language: "en" }, "menu", {});
    const out = await say("I need to speak with somebody about a complaint");
    expect(out.replies).toHaveLength(1);
    expect(out.step).toBe("handoff");
  });

  it("'book' lead-in that asks a question is dropped: the flow asks its own question only", async () => {
    const say = chat({ action: "book", reply: "¡Hola! Para confirmar, sería desde el Aeropuerto de Ezeiza mañana a las 16:00, ¿correcto?", language: "es" }, "menu", {}, "es-AR");
    const out = await say("Hola, ¿me podés reservar un taxi para mañana desde Ezeiza a Palermo? Somos dos con dos valijas");
    expect(out.replies.join("\n")).not.toContain("¿correcto?");
  });

  it("a short 'book' lead-in with no question is kept", async () => {
    const say = chat({ action: "book", reply: "¡Dale, te ayudo con eso!", language: "es" }, "menu", {}, "es-AR");
    const out = await say("Hola, ¿me podés reservar un taxi para mañana desde Ezeiza a Palermo? Somos dos con dos valijas");
    expect(out.replies[0]).toContain("te ayudo");
  });
});
