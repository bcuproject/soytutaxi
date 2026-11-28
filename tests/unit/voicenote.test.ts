import { describe, expect, it } from "vitest";
import { parseWebhook, type InboundMessage } from "@shared/whatsapp/meta.ts";
import { heard } from "@shared/whatsapp/service.ts";
import { voiceNoteTranscriber } from "@shared/whatsapp/voiceNote.ts";
import { handleDriverLine } from "@shared/whatsapp/driverLine.ts";

const hook = (m: Record<string, unknown>) => ({
  entry: [{ changes: [{ value: { metadata: { phone_number_id: "111" }, contacts: [{ wa_id: "5491155550123", profile: { name: "Lucía" } }],
    messages: [{ id: "wamid.1", from: "5491155550123", timestamp: "1", ...m }] } }] }],
});

describe("voice notes", () => {
  it("an audio message is parsed with its media id", () => {
    const p = parseWebhook(hook({ type: "audio", audio: { id: "9876543210", mime_type: "audio/ogg; codecs=opus", voice: true } }));
    expect(p.messages[0]).toMatchObject({ type: "audio", audio: { id: "9876543210", mime: "audio/ogg; codecs=opus" }, rawType: "audio" });
  });

  it("downloads the media with the WhatsApp token and sends it to Fish Audio speech-to-text", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/9876543210")) return new Response(JSON.stringify({ url: "https://lookaside.test/m", mime_type: "audio/ogg", file_size: 4 }));
      if (url === "https://lookaside.test/m") return new Response(new Uint8Array([1, 2, 3, 4]));
      return new Response(JSON.stringify({ text: " Necesito un taxi a Ezeiza  mañana a las 8 ", duration: 3.1, segments: [] }));
    }) as typeof fetch;
    const t = await voiceNoteTranscriber({ waToken: "wa-tok", fishKey: "fish-key", fetchImpl })("9876543210");
    expect(t).toBe("Necesito un taxi a Ezeiza mañana a las 8");
    expect(calls[0].url).toContain("graph.facebook.com/");
    expect((calls[0].init?.headers as Record<string, string>).authorization).toBe("Bearer wa-tok");
    expect((calls[1].init?.headers as Record<string, string>).authorization).toBe("Bearer wa-tok");
    expect(calls[2].url).toBe("https://api.fish.audio/v1/asr");
    expect((calls[2].init?.headers as Record<string, string>)).toMatchObject({ authorization: "Bearer fish-key", model: "transcribe-1-pro" });
    expect((calls[2].init?.body as FormData).get("audio")).toBeInstanceOf(Blob);
  });

  it("rejects odd media ids and over-size files", async () => {
    const big = (async (url: string) => url.includes("graph")
      ? new Response(JSON.stringify({ url: "https://x.test", file_size: 99 * 1024 * 1024 })) : new Response("")) as typeof fetch;
    expect(await voiceNoteTranscriber({ waToken: "a", fishKey: "b", fetchImpl: big })("../etc")).toBeNull();
    await expect(voiceNoteTranscriber({ waToken: "a", fishKey: "b", fetchImpl: big })("123456789")).rejects.toThrow("media_too_big");
  });

  it("a transcribed voice note becomes a text message marked as voice; failures stay audio", async () => {
    const m: InboundMessage = { id: "w", from: "549", timestamp: 0, rawType: "audio", type: "audio", audio: { id: "123456789" } };
    expect(await heard(m, "main", { transcribe: async () => "  hola, somos 3  " })).toMatchObject({ type: "text", text: "hola, somos 3", voice: true });
    expect((await heard(m, "main", { transcribe: async () => { throw new Error("asr_500"); }, log: () => {} })).type).toBe("audio");
    expect((await heard(m, "main", { transcribe: async () => "" })).type).toBe("audio");
    expect((await heard(m, "main", {})).type).toBe("audio");
    const text: InboundMessage = { ...m, type: "text", text: "hola", audio: undefined };
    expect(await heard(text, "main", { transcribe: async () => "x" })).toBe(text);
  });

  it("a driver can say END in a voice note", async () => {
    const m = await heard({ id: "w", from: "549", timestamp: 0, rawType: "audio", type: "audio", audio: { id: "123456789" } }, "driver",
      { transcribe: async () => "Fin." });
    let ev = "";
    const r = await handleDriverLine(m, { appUrl: "https://x", respond: async () => ({ outcome: "x" }),
      event: async (_w, e) => { ev = e; return { known: true, allowed: true, driverId: "d", name: "Ana", wasOnShift: true, onShift: false }; } });
    expect(ev).toBe("end");
    expect(r.length).toBeGreaterThan(0);
  });
});
