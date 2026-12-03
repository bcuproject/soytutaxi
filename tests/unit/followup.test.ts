import { describe, expect, it } from "vitest";
import { demoOperatorConfig } from "@shared/domain/fixtures.ts";
import { MemoryStore } from "@shared/api/memoryStore.ts";
import { callbackFollowUp, hangUpFollowUp, voiceTool, voiceToken, type VoiceCall } from "@shared/whatsapp/voice.ts";
import { KEYTERMS, mergeKeyterms } from "@shared/whatsapp/fishAgent.ts";

// The call of 1 Dec 01:59: a website caller booking Ezeiza → Caballito hung up just before Sofía finished.
const ESTEFANIA = [
  "Sofía: ¡Hola! Traslados al aeropuerto, soy Sofía. ¿En qué te ayudo? You can also speak English.",
  "Cliente: Hola, Sofía, quiero pedir, eh, reservar un taxi.",
  "Sofía: Perfecto, ¿desde dónde te gustaría que te pase a buscar el taxi?",
  "Cliente: Desde el aeropuerto.",
  "Sofía: ¿Llegás a Ezeiza o a Aeroparque?",
  "Cliente: A Ezeiza.",
  "Cliente: A Caballito.",
  "Cliente: General Martín de Gainza, 1053.",
  "Cliente: No, no tengo el número de vuelo.",
].join("\n");

const NOW = new Date("2026-12-01T02:02:40Z");
const base: VoiceCall = { operatorId: "op", providerCallId: "web-1", phone: "+5491161585109", waId: "5491161585109", name: null,
  status: "active", handledBy: "bot", endedAt: null, conversationId: "conv-1", botRoom: "stt-web-1", channel: "web" };

describe("hang-up follow-up", () => {
  it("offers to finish the booking on WhatsApp when a caller leaves mid-booking", () => {
    const t = hangUpFollowUp(base, ESTEFANIA, "es-AR");
    expect(t).toMatch(/Se cortó la llamada con Sofía antes de terminar tu reserva/);
    expect(hangUpFollowUp({ ...base, name: "Nicolas Poc" }, ESTEFANIA, "es-AR")).toMatch(/^¡Hola Nicolas!/);
    expect(hangUpFollowUp(base, ESTEFANIA, "en")).toMatch(/^Hi! Your call with Sofía ended/);
  });

  it("nothing when a booking was made, a callback or a person was arranged, or it wasn't a booking call", () => {
    expect(hangUpFollowUp({ ...base, bookingId: "b1" }, ESTEFANIA, "es-AR")).toBeNull();
    expect(hangUpFollowUp({ ...base, wantsCallback: true }, ESTEFANIA, "es-AR")).toBeNull();
    expect(hangUpFollowUp({ ...base, transferRequested: true }, ESTEFANIA, "es-AR")).toBeNull();
    expect(hangUpFollowUp(base, "Sofía: ¡Hola!\nCliente: Hola.\nCliente: Perdón, número equivocado.", "es-AR")).toBeNull();
    expect(hangUpFollowUp(base, "Sofía: Hola\nCliente: hola\nCliente: ¿hacen envíos?\nCliente: no, nada, chau", "es-AR")).toBeNull();
  });

  it("the transcript action saves it, then sends the follow-up (English when the caller spoke English)", async () => {
    const sent: string[] = [], saved: string[] = [];
    const run = (transcript: string, call: VoiceCall = base) => voiceTool({
      cfg: demoOperatorConfig(), store: new MemoryStore(() => NOW), now: NOW, secret: "s", statusTokenSecret: "s", publicAppUrl: "x",
      call: async () => call, note: async () => {}, sendWhatsApp: async () => true, bookingsForPhone: async () => [],
      saveTranscript: async (_id, t) => { saved.push(t); },
      followUp: async (_c, text) => { sent.push(text); return "template"; },
    }, { callId: "web-1", token: "", action: "transcript", args: { transcript } });
    const ok = async (transcript: string, call?: VoiceCall) => {
      const r = await voiceTool({
        cfg: demoOperatorConfig(), store: new MemoryStore(() => NOW), now: NOW, secret: "s", statusTokenSecret: "s", publicAppUrl: "x",
        call: async () => call ?? base, note: async () => {}, sendWhatsApp: async () => true, bookingsForPhone: async () => [],
        saveTranscript: async (_id, t) => { saved.push(t); },
        followUp: async (_c, text) => { sent.push(text); return "template"; },
      }, { callId: "web-1", token: await voiceToken("s", "web-1"), action: "transcript", args: { transcript } });
      return r;
    };
    expect((await run(ESTEFANIA)).status).toBe(401);          // still needs the call's token
    expect((await ok(ESTEFANIA)).body).toEqual({ ok: true, followUp: "template" });
    expect(saved[0]).toContain("Caballito");
    expect(sent[0]).toMatch(/^¡Hola!/);
    const english = "Sofía: Hi!\nCliente: Hi, I want to book a taxi from the airport please.\nCliente: To my hotel in Palermo.\nCliente: Thanks, I need to go.";
    expect((await ok(english)).body).toEqual({ ok: true, followUp: "template" });
    expect(sent[1]).toMatch(/^Hi! Your call/);
    expect((await ok(ESTEFANIA, { ...base, bookingId: "b1" })).body).toEqual({ ok: true });
    expect(sent).toHaveLength(2);
  });
});

describe("Sofía's hearing words", () => {
  it("our airports first, then what was tuned on the agent, then the neighbourhoods; no duplicates, at most 50", () => {
    const m = mergeKeyterms(["Gainza", "caballito", "bad, word", "Av. Corrientes"]);
    expect(m.slice(0, 16)).toEqual(KEYTERMS.slice(0, 16));
    expect(m.slice(16, 18)).toEqual(["Gainza", "Av. Corrientes"]);       // "caballito" is ours: kept once, in our place
    expect(m).toContain("Villa Crespo");
    expect(m.filter((x) => x.toLowerCase() === "caballito")).toHaveLength(1);
    expect(mergeKeyterms(Array.from({ length: 60 }, (_, i) => `Calle ${i}`))).toHaveLength(50);
    expect(KEYTERMS.length).toBeLessThanOrEqual(50);
    expect(KEYTERMS.every((k) => !/[,;]/.test(k))).toBe(true);
  });
});

describe("callback follow-up (2 Dec: Sofía promised a WhatsApp, nothing arrived)", () => {
  const nico: VoiceCall = { ...base, providerCallId: "wa-9", channel: "whatsapp", name: "Nicolas Poc", wantsCallback: true,
    note: "Reserva desde el aeropuerto de Córdoba al Hotel Córdoba mañana a las 6 AM, 2 personas, 4 valijas grandes y 3 de mano. Falta el número de vuelo, lo enviarán por WhatsApp." };
  const CALL = "Sofía: ¡Hola de nuevo, Nicolas!\nCliente: Quiero hacer otra reserva.\nCliente: En el aeropuerto de Córdoba.\nCliente: Al Hotel Córdoba.\nCliente: No, no tengo el número de vuelo.\nCliente: Sí, está bien.";

  it("tells the caller what was noted and that the team writes there", () => {
    const t = callbackFollowUp(nico, "es-AR")!;
    expect(t).toMatch(/^¡Hola Nicolas! Recibimos tu pedido/);
    expect(t).toContain("Hotel Córdoba");
    expect(t).toContain("número de vuelo), mandalo en este chat");
    expect(callbackFollowUp(nico, "en")).toMatch(/^Hi Nicolas! We got your request/);
    expect(callbackFollowUp({ ...nico, note: null }, "es-AR")).toContain("llamada con Sofía.\n");
    expect(callbackFollowUp({ ...nico, wantsCallback: false }, "es-AR")).toBeNull();
    expect(callbackFollowUp({ ...nico, bookingId: "b1" }, "es-AR")).toBeNull();
    expect(callbackFollowUp({ ...nico, transferRequested: true }, "es-AR")).toBeNull();
  });

  it("is sent when the call's transcript arrives", async () => {
    const sent: string[] = [];
    const r = await voiceTool({
      cfg: demoOperatorConfig(), store: new MemoryStore(() => NOW), now: NOW, secret: "s", statusTokenSecret: "s", publicAppUrl: "x",
      call: async () => nico, note: async () => {}, sendWhatsApp: async () => true, bookingsForPhone: async () => [],
      saveTranscript: async () => {}, followUp: async (_c, text) => { sent.push(text); return "sent"; },
    }, { callId: "wa-9", token: await voiceToken("s", "wa-9"), action: "transcript", args: { transcript: CALL } });
    expect(r.body).toEqual({ ok: true, followUp: "sent" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Recibimos tu pedido");
  });
});

// Call review (2 Dec): two calls that ended with a goodbye got "Se cortó la llamada…", and Sofía promised the team
// would write (15:45 Mendoza, no flight number) without saving a note, so nobody was alerted.
const CANCEL_CALL = [
  "Sofía: ¡Hola de nuevo, Nicolás! Soy Sofía. ¿En qué te ayudo?",
  "Cliente: Quiero cancelar todas mis reservas.",
  "Sofía: La primera reserva es para mañana miércoles a las 17. ¿Confirmás que querés cancelarla?",
  "Cliente: Confirmo.",
  "Sofía: No puedo cancelar la de hoy a las 18 porque el viaje ya empezó. ¿Querés que te pase con una persona?",
  "Cliente: No, está bien así.",
  "Sofía: Listo. Si después necesitás hablar con alguien, avisame nomás. ¡Buena noche, Nicolás!",
].join("\n");
const MENDOZA = [
  "Sofía: ¡Hola de nuevo, Nicolás! Soy Sofía. ¿En qué te ayudo?",
  "Cliente: Quiero un traslado desde el aeropuerto de Mendoza.",
  "Cliente: Al Hotel Mendoza.",
  "Cliente: Es una sola persona con 2 valijas grandes y 3 bolsos de mano.",
  "Cliente: El día de mañana a las 6 AM, no tengo el número de vuelo.",
  "Sofía: No hay problema. Te anotamos el traslado, y nuestro equipo te contacta para terminarla.",
  "Cliente: Okey, muchas gracias.",
  "Sofía: ¡De nada, Nicolás! Te lo anotamos y pronto te escriben por WhatsApp. Que tengas buena tarde.",
].join("\n");

describe("call review fixes (2 Dec)", () => {
  it("no 'se cortó' message after a call that ended with a goodbye", () => {
    expect(hangUpFollowUp(base, CANCEL_CALL, "es-AR")).toBeNull();
    expect(hangUpFollowUp(base, MENDOZA, "es-AR")).toBeNull();
    expect(hangUpFollowUp(base, ESTEFANIA, "es-AR")).not.toBeNull();   // a real drop still gets it
  });

  it("a promise without a note becomes a callback: note saved (team alerted) and the callback message sent", async () => {
    const notes: [string, boolean][] = [], sent: string[] = [];
    const r = await voiceTool({
      cfg: demoOperatorConfig(), store: new MemoryStore(() => NOW), now: NOW, secret: "s", statusTokenSecret: "s", publicAppUrl: "x",
      call: async () => ({ ...base, channel: "whatsapp", name: "Nicolas" }), note: async (_id, n, cb) => { notes.push([n, cb]); },
      sendWhatsApp: async () => true, bookingsForPhone: async () => [], saveTranscript: async () => {},
      followUp: async (_c, text) => { sent.push(text); return "sent"; },
    }, { callId: "web-1", token: await voiceToken("s", "web-1"), action: "transcript", args: { transcript: MENDOZA } });
    expect(r.body).toEqual({ ok: true, followUp: "sent" });
    expect(notes).toHaveLength(1);
    expect(notes[0][1]).toBe(true);
    expect(notes[0][0]).toMatch(/Mendoza/);
    expect(sent[0]).toMatch(/Recibimos tu pedido de la llamada con Sofía/);
  });

  it("no extra note when Sofía did save one, or nothing was promised", async () => {
    const notes: string[] = [];
    const deps = (call: VoiceCall) => ({
      cfg: demoOperatorConfig(), store: new MemoryStore(() => NOW), now: NOW, secret: "s", statusTokenSecret: "s", publicAppUrl: "x",
      call: async () => call, note: async (_id: string, n: string) => { notes.push(n); },
      sendWhatsApp: async () => true, bookingsForPhone: async () => [], saveTranscript: async () => {},
      followUp: async () => "sent" as const,
    });
    const token = await voiceToken("s", "web-1");
    await voiceTool(deps({ ...base, wantsCallback: true, note: "Mendoza mañana 6 AM" }), { callId: "web-1", token, action: "transcript", args: { transcript: MENDOZA } });
    await voiceTool(deps(base), { callId: "web-1", token, action: "transcript", args: { transcript: CANCEL_CALL } });
    expect(notes).toEqual([]);
  });

  it("transfer_answered records who picked up", async () => {
    const answered: [string, string][] = [];
    const r = await voiceTool({
      cfg: demoOperatorConfig(), store: new MemoryStore(() => NOW), now: NOW, secret: "s", statusTokenSecret: "s", publicAppUrl: "x",
      call: async () => base, note: async () => {}, sendWhatsApp: async () => true, bookingsForPhone: async () => [],
      transferAnswered: async (id, by) => { answered.push([id, by]); },
    }, { callId: "web-1", token: await voiceToken("s", "web-1"), action: "transfer_answered", args: { by: "desk-wa-5491124073544" } });
    expect(r.body).toEqual({ ok: true });
    expect(answered).toEqual([["web-1", "desk-wa-5491124073544"]]);
  });
});
