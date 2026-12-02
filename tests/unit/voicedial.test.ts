import { describe, expect, it, vi } from "vitest";
import { liveKitVoiceBot } from "@shared/whatsapp/voice.ts";

function bot() {
  const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ whatsapp_call_id: "wacid.1" }), { status: 200 }));
  const b = liveKitVoiceBot({ url: "wss://x.livekit.cloud", apiKey: "k", apiSecret: "s", phoneNumberId: "123", waToken: "t" }, fetchImpl as unknown as typeof fetch);
  return { b, fetchImpl };
}

describe("ringing the on-call WhatsApp", () => {
  it("passes the Traducir setting to the phone's participant", async () => {
    const { b, fetchImpl } = bot();
    const id = await b.dial!({ room: "stt-call-1", to: "+44 7700 900123", identity: "desk-wa-447700900123", name: "Central", ringSeconds: 40,
      attributes: { stt_translate: "on" } });
    expect(id).toBe("wacid.1");
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://x.livekit.cloud/twirp/livekit.Connector/DialWhatsAppCall");
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ room_name: "stt-call-1", whatsapp_to_phone_number: "447700900123", participant_identity: "desk-wa-447700900123",
      participant_attributes: { stt_translate: "on" }, ringing_timeout: "40s" });
  });

  it("without the setting, no attributes are sent (as before)", async () => {
    const { b, fetchImpl } = bot();
    await b.dial!({ room: "r", to: "447700900123", identity: "desk-wa-447700900123", name: "Central", ringSeconds: 40 });
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1].body)).participant_attributes).toBeUndefined();
  });
});
