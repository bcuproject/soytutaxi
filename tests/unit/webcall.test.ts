// Website call button: token for the browser (agent dispatch + caller attributes) and booking-only web calls.
import { describe, expect, it } from "vitest";
import { demoOperatorConfig } from "@shared/domain/fixtures.ts";
import { MemoryStore } from "@shared/api/memoryStore.ts";
import { startWebCall, typedPhone } from "@shared/whatsapp/webCall.ts";
import { voiceTool, voiceToken, type VoiceCall } from "@shared/whatsapp/voice.ts";

const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());

describe("typed WhatsApp numbers", () => {
  it.each([
    ["11 2345-6789", "5491123456789"],
    ["011 15 2345 6789", "5491123456789"],
    ["+54 9 11 2345 6789", "5491123456789"],
    ["+54 11 2345 6789", "5491123456789"],
    ["+44 7700 900123", "447700900123"],
    ["no tengo", null],
    ["123", null],
    ["", null],
  ])("%s → %s", (t, want) => expect(typedPhone(t)).toBe(want));
});

describe("web call", () => {
  const deps = (started: string[] = [], limited = false) => ({
    operatorId: "op", livekit: { url: "wss://lk.example", apiKey: "k", apiSecret: "secret" }, voiceSecret: "vs",
    voiceToolUrl: "https://x/functions/v1/whatsapp/voice-tool", voiceAttrs: { stt_voice: "v1", stt_engine: "fish", stt_fish_agent: "a".repeat(32) },
    start: async (id: string, phone: string, room: string) => { started.push(`${id}|${phone}|${room}`); return limited ? null : "uuid"; },
  });

  it("returns a token that dispatches Sofía and carries the call's attributes", async () => {
    const started: string[] = [];
    const r = await startWebCall({ phone: "11 2345 6789" }, deps(started));
    if (!r.ok) throw new Error(r.code);
    const c = claims(r.token);
    const [callId, phone, room] = started[0].split("|");
    expect(callId).toMatch(/^web-[0-9a-f-]{36}$/);
    expect(phone).toBe("5491123456789");
    expect(c.video).toMatchObject({ room, roomJoin: true, canPublish: true, canPublishData: false });
    expect(c.roomConfig).toEqual({ agents: [{ agentName: "bcu-taxi" }] });
    expect(c.attributes).toMatchObject({ bcu_assistant: "soytutaxi", caller_phone: "+5491123456789", wa_call_id: callId, call_channel: "web",
      stt_token: await voiceToken("vs", callId), stt_voice: "v1", stt_engine: "fish" });
    expect(r.url).toBe("wss://lk.example");
  });

  it("refuses a bad number and a rate-limited visitor", async () => {
    expect(await startWebCall({ phone: "hola" }, deps())).toMatchObject({ ok: false, code: "invalid_phone" });
    expect(await startWebCall({ phone: "+447700900123" }, deps([], true))).toMatchObject({ ok: false, status: 429 });
  });

  it("a web call can't see, change or cancel the typed number's bookings", async () => {
    const NOW = new Date("2026-12-01T01:00:00Z");
    const seen: string[] = [];
    const call: VoiceCall = { operatorId: "op", providerCallId: "web-1", phone: "+5491100000002", waId: "5491100000002", name: null,
      status: "active", handledBy: "bot", endedAt: null, conversationId: null, botRoom: "stt-web-1", channel: "web" };
    const run = async (action: string, args: Record<string, unknown> = {}) => voiceTool({
      cfg: demoOperatorConfig(), store: new MemoryStore(() => NOW), now: NOW, secret: "s", statusTokenSecret: "s", publicAppUrl: "x",
      call: async () => call, note: async () => {}, sendWhatsApp: async () => true,
      bookingsForPhone: async (p) => { seen.push(p); return [{ reference: "STT-AB12CD", state: "confirmed", pickupAt: "2026-12-02T10:00:00Z",
        direction: "to_airport", airport: "EZE", zone: "Palermo", idempotencyKey: "k" }]; },
      cancel: async () => { throw new Error("must not cancel"); },
    }, { callId: "web-1", token: await voiceToken("s", "web-1"), action, args });
    expect((await run("config")).body).toMatchObject({ upcomingBookings: [] });
    expect((await run("bookings")).body).toMatchObject({ ok: false });
    expect((await run("cancel", { reference: "STT-AB12CD", confirm: true })).body).toMatchObject({ ok: false });
    expect((await run("change", { reference: "STT-AB12CD", quoteId: "6f1c2d3e-0000-4000-8000-000000000001" })).body).toMatchObject({ ok: false });
    expect(seen).toEqual([]);
  });
});
