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

describe("voice note backup transcriber (AI key)", () => {
  const ogg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3]);
  const wa = (url: string) => url.endsWith("/9876543210")
    ? new Response(JSON.stringify({ url: "https://lookaside.test/m", mime_type: "audio/ogg; codecs=opus", file_size: 7 }))
    : url === "https://lookaside.test/m" ? new Response(ogg) : null;

  it("Fish 402 → falls back to the AI key (Lovable gateway, Gemini with input_audio ogg)", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const logs: Record<string, unknown>[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const w = wa(url); if (w) return w;
      if (url === "https://api.fish.audio/v1/asr") return new Response("{}", { status: 402 });
      return new Response(JSON.stringify({ choices: [{ message: { content: "  Hola maestro, ¿todo bien?\n" } }] }));
    }) as typeof fetch;
    const t = await voiceNoteTranscriber({ waToken: "wa", fishKey: "fish", ai: { apiKey: "sk_lovable" }, fetchImpl, log: (e) => logs.push(e) })("9876543210");
    expect(t).toBe("Hola maestro, ¿todo bien?");
    const last = calls[calls.length - 1];
    expect(last.url).toBe("https://ai.gateway.lovable.dev/v1/chat/completions");
    const body = JSON.parse(String(last.init?.body));
    expect(body.model).toBe("google/gemini-2.5-flash");
    expect(body.messages[0].content[1]).toEqual({ type: "input_audio", input_audio: { data: btoa("OggS\x01\x02\x03"), format: "ogg" } });
    expect(logs[0]).toMatchObject({ where: "voice-note-backup", provider: "lovable", fish: "asr_402", ok: true });
  });

  it("OpenAI key → /audio/transcriptions; Google key → generateContent with inline audio/ogg", async () => {
    const seen: string[] = [];
    const mk = (reply: unknown) => (async (url: string, init?: RequestInit) => {
      const w = wa(url); if (w) return w;
      if (url.includes("fish.audio")) return new Response("{}", { status: 402 });
      seen.push(url);
      if (url.includes("generateContent")) {
        const b = JSON.parse(String(init?.body));
        expect(b.contents[0].parts[1].inline_data.mime_type).toBe("audio/ogg");
        expect((init?.headers as Record<string, string>)["x-goog-api-key"]).toBe("AIzaKEY");
      }
      return new Response(JSON.stringify(reply));
    }) as typeof fetch;
    expect(await voiceNoteTranscriber({ waToken: "wa", fishKey: "f", ai: { apiKey: "sk-openai" }, fetchImpl: mk({ text: "a Ezeiza" }) })("9876543210")).toBe("a Ezeiza");
    expect(await voiceNoteTranscriber({ waToken: "wa", fishKey: "f", ai: { apiKey: "AIzaKEY" }, fetchImpl: mk({ candidates: [{ content: { parts: [{ text: "a Aeroparque" }] } }] }) })("9876543210")).toBe("a Aeroparque");
    expect(seen).toEqual(["https://api.openai.com/v1/audio/transcriptions", "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"]);
  });

  it("Fish working → AI key never called; both failing → error names both", async () => {
    let aiCalled = false;
    const ok = (async (url: string) => wa(url) ?? (url.includes("fish.audio") ? new Response(JSON.stringify({ text: "hola" })) : (aiCalled = true, new Response("{}")))) as typeof fetch;
    expect(await voiceNoteTranscriber({ waToken: "wa", fishKey: "f", ai: { apiKey: "sk_x" }, fetchImpl: ok })("9876543210")).toBe("hola");
    expect(aiCalled).toBe(false);
    const bad = (async (url: string) => wa(url) ?? new Response("{}", { status: url.includes("fish") ? 402 : 400 })) as typeof fetch;
    await expect(voiceNoteTranscriber({ waToken: "wa", fishKey: "f", ai: { apiKey: "sk_x" }, fetchImpl: bad })("9876543210")).rejects.toThrow("asr_402+ai_asr_400");
  });

  it("the real 22 s WhatsApp .ogg is base64'd whole (55,233 bytes, OggS)", async () => {
    const { readFileSync, existsSync } = await import("node:fs");
    if (!existsSync("/tmp/sample.ogg")) return;
    const file = new Uint8Array(readFileSync("/tmp/sample.ogg"));
    let sent = "";
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/9876543210")) return new Response(JSON.stringify({ url: "https://lookaside.test/m", mime_type: "audio/ogg; codecs=opus", file_size: file.length }));
      if (url === "https://lookaside.test/m") return new Response(file);
      if (url.includes("fish")) return new Response("{}", { status: 402 });
      sent = JSON.parse(String(init?.body)).messages[0].content[1].input_audio.data;
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    }) as typeof fetch;
    await voiceNoteTranscriber({ waToken: "wa", fishKey: "f", ai: { apiKey: "sk_x" }, fetchImpl })("9876543210");
    const back = Buffer.from(sent, "base64");
    expect(back.length).toBe(file.length);
    expect(back.subarray(0, 4).toString("ascii")).toBe("OggS");
  });
});
