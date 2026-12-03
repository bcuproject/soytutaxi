// WhatsApp voice notes → text: download the media from Meta, then Fish Audio speech-to-text.
// Backup: when Fish fails (e.g. 402 = no API credit) or has no key, the AI key (AI_API_KEY) transcribes instead.
import { GRAPH_VERSION } from "./meta.ts";
import { aiRoute, type AiConfig } from "./ai.ts";

const MAX_BYTES = 16 * 1024 * 1024;     // WhatsApp audio limit

interface Media { bytes: Uint8Array<ArrayBuffer>; mime: string; ext: string }

const PROMPT = "Transcribe this WhatsApp voice note word for word, in the language it is spoken (usually Rioplatense Spanish or English). " +
  "Return only the transcript text: no quotes, no labels, no translation, no comments. If there is no speech, return nothing.";

const clean = (s: string | null | undefined) => (s ?? "").replace(/<\|[^|]*\|>/g, " ").replace(/\s+/g, " ").trim() || null;

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function fishAsr(f: typeof fetch, key: string, m: Media, language?: string): Promise<string | null> {
  const form = new FormData();
  form.append("audio", new Blob([m.bytes], { type: m.mime }), `voice.${m.ext}`);
  form.append("ignore_timestamps", "true");
  form.append("tag_audio_events", "false");
  form.append("diarize", "false");
  if (language) form.append("language", language);
  const asr = await f("https://api.fish.audio/v1/asr", {
    method: "POST", headers: { authorization: `Bearer ${key}`, model: "transcribe-1-pro" }, body: form,
  });
  if (!asr.ok) throw new Error(`asr_${asr.status}`);
  const out = await asr.json() as { text?: string };
  return clean(out.text);
}

/** Backup speech-to-text through the AI key, by provider: OpenAI → /audio/transcriptions; Google key → Gemini
 *  generateContent with the audio inline; Lovable gateway / OpenRouter / others → chat completions with input_audio. */
export async function aiAsr(f: typeof fetch, cfg: AiConfig, m: Media): Promise<string | null> {
  const r = aiRoute(cfg);
  const key = cfg.apiKey.trim();
  let res: Response;
  if (r.provider === "openai") {
    const form = new FormData();
    form.append("file", new Blob([m.bytes], { type: m.mime }), `voice.${m.ext}`);
    form.append("model", "gpt-4o-mini-transcribe");
    res = await f(`${r.base}/audio/transcriptions`, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
    if (!res.ok) throw new Error(`ai_asr_${res.status}`);
    return clean((await res.json() as { text?: string }).text);
  }
  if (r.provider === "gemini") {
    res = await f("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent", {
      method: "POST", headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: PROMPT }, { inline_data: { mime_type: m.mime.split(";")[0].trim(), data: base64(m.bytes) } }] }],
        generationConfig: { temperature: 0 } }),
    });
    if (!res.ok) throw new Error(`ai_asr_${res.status}`);
    const out = await res.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    return clean(out.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join(" "));
  }
  const model = r.provider === "lovable" || r.provider === "openrouter" ? "google/gemini-2.5-flash" : r.model;
  res = await f(`${r.base}/chat/completions`, {
    method: "POST", headers: r.headers,
    body: JSON.stringify({ model, temperature: 0, messages: [{ role: "user", content: [
      { type: "text", text: PROMPT },
      { type: "input_audio", input_audio: { data: base64(m.bytes), format: m.ext } },
    ] }] }),
  });
  if (!res.ok) throw new Error(`ai_asr_${res.status}`);
  const out = await res.json() as { choices?: { message?: { content?: string | { text?: string }[] } }[] };
  const c = out.choices?.[0]?.message?.content;
  return clean(typeof c === "string" ? c : c?.map((p) => p.text ?? "").join(" "));
}

export function voiceNoteTranscriber(o: {
  waToken: string; fishKey?: string; ai?: AiConfig | null; fetchImpl?: typeof fetch; language?: string;
  log?: (e: Record<string, unknown>) => void;
}) {
  const f = o.fetchImpl ?? fetch;
  return async function transcribe(mediaId: string): Promise<string | null> {
    if (!/^\d{5,30}$/.test(mediaId)) return null;
    const meta = await f(`https://graph.facebook.com/${GRAPH_VERSION}/${mediaId}`, { headers: { authorization: `Bearer ${o.waToken}` } });
    if (!meta.ok) throw new Error(`media_meta_${meta.status}`);
    const info = await meta.json() as { url?: string; mime_type?: string; file_size?: number };
    if (!info.url) throw new Error("media_no_url");
    if ((info.file_size ?? 0) > MAX_BYTES) throw new Error("media_too_big");
    const media = await f(info.url, { headers: { authorization: `Bearer ${o.waToken}` } });
    if (!media.ok) throw new Error(`media_get_${media.status}`);
    const bytes = new Uint8Array(await media.arrayBuffer()) as Uint8Array<ArrayBuffer>;
    if (bytes.length > MAX_BYTES) throw new Error("media_too_big");
    const mime = info.mime_type ?? "audio/ogg";
    const m: Media = { bytes, mime, ext: mime.includes("mpeg") ? "mp3" : mime.includes("mp4") ? "m4a" : "ogg" };

    let fishError: Error | null = null;
    if (o.fishKey) {
      try { return await fishAsr(f, o.fishKey, m, o.language); }
      catch (e) { fishError = e as Error; }
    }
    if (!o.ai?.apiKey) { if (fishError) throw fishError; return null; }
    try {
      const text = await aiAsr(f, o.ai, m);
      o.log?.({ level: "info", where: "voice-note-backup", msg: mediaId, provider: aiRoute(o.ai).provider, fish: fishError?.message ?? "no_key", ok: !!text });
      return text;
    } catch (e) {
      throw new Error(`${fishError?.message ?? "fish_no_key"}+${(e as Error)?.message ?? e}`);
    }
  };
}
