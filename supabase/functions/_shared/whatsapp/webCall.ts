// Website call button: the visitor's browser joins a LiveKit room as the caller and the voice agent (Sofía,
// the same one that answers WhatsApp calls) is dispatched to it. The visitor types their WhatsApp number first.

import { mintLiveKitToken } from "../domain/livekit.ts";
import { VOICE_AGENT_NAME, VOICE_ASSISTANT, voiceToken } from "./voice.ts";

/** Typed WhatsApp number → digits with country code, or null. A local Argentine mobile (11 2345 6789, 011 15…) gets 549. */
export function typedPhone(text: string): string | null {
  const raw = String(text ?? "").trim();
  if (!raw || /[a-z]/i.test(raw.replace(/whats?app|wsp|tel|cel/gi, ""))) return null;
  let d = raw.replace(/\D/g, "");
  const intl = raw.startsWith("+") || raw.startsWith("00");
  if (raw.startsWith("00")) d = d.slice(2);
  if (!intl) {
    d = d.replace(/^0/, "");
    const m = /^(\d{2,4})15(\d{6,8})$/.exec(d);           // 11 15 2345 6789 → 11 2345 6789
    if (m && (m[1] + m[2]).length === 10) d = m[1] + m[2];
    if (d.length === 10) d = `549${d}`;
  }
  if (d.startsWith("54") && !d.startsWith("549") && d.length === 12) d = `549${d.slice(2)}`;
  return d.length >= 10 && d.length <= 15 ? d : null;
}

export interface WebCallDeps {
  operatorId: string;
  livekit: { url: string; apiKey: string; apiSecret: string };
  voiceSecret: string;
  voiceToolUrl: string;
  /** Voice and engine attributes, as for a WhatsApp call (voice id, Fish agent). */
  voiceAttrs: Record<string, string>;
  /** Records the call; null when a rate limit is hit. */
  start(callId: string, phone: string, room: string): Promise<string | null>;
}

export type WebCallResult =
  | { ok: true; url: string; token: string; room: string }
  | { ok: false; status: number; code: string };

export async function startWebCall(input: { phone?: unknown }, deps: WebCallDeps): Promise<WebCallResult> {
  const phone = typedPhone(String(input.phone ?? ""));
  if (!phone) return { ok: false, status: 400, code: "invalid_phone" };
  const callId = `web-${crypto.randomUUID()}`;
  const room = `stt-web-${Date.now().toString(36)}-${callId.slice(4, 12)}`;
  const id = await deps.start(callId, phone, room);
  if (!id) return { ok: false, status: 429, code: "rate_limited" };
  const token = await mintLiveKitToken({
    apiKey: deps.livekit.apiKey, apiSecret: deps.livekit.apiSecret,
    identity: `caller-web-${phone}`, name: "Web", room, canPublish: true, ttlSeconds: 1800,
    agents: [VOICE_AGENT_NAME],
    attributes: {
      bcu_assistant: VOICE_ASSISTANT, caller_phone: `+${phone}`, caller_name: "", wa_call_id: callId, call_channel: "web",
      stt_token: await voiceToken(deps.voiceSecret, callId), stt_api: deps.voiceToolUrl, ...deps.voiceAttrs,
    },
  });
  return { ok: true, url: deps.livekit.url, token, room };
}
