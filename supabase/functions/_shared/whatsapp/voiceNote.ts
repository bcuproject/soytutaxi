// WhatsApp voice notes → text: download the media from Meta, then Fish Audio speech-to-text.
import { GRAPH_VERSION } from "./meta.ts";

const MAX_BYTES = 16 * 1024 * 1024;     // WhatsApp audio limit

export function voiceNoteTranscriber(o: { waToken: string; fishKey: string; fetchImpl?: typeof fetch; language?: string }) {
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
    const bytes = new Uint8Array(await media.arrayBuffer());
    if (bytes.length > MAX_BYTES) throw new Error("media_too_big");
    const ext = (info.mime_type ?? "audio/ogg").includes("mpeg") ? "mp3" : (info.mime_type ?? "").includes("mp4") ? "m4a" : "ogg";
    const form = new FormData();
    form.append("audio", new Blob([bytes], { type: info.mime_type ?? "audio/ogg" }), `voice.${ext}`);
    form.append("ignore_timestamps", "true");
    form.append("tag_audio_events", "false");
    form.append("diarize", "false");
    if (o.language) form.append("language", o.language);
    const asr = await f("https://api.fish.audio/v1/asr", {
      method: "POST", headers: { authorization: `Bearer ${o.fishKey}`, model: "transcribe-1-pro" }, body: form,
    });
    if (!asr.ok) throw new Error(`asr_${asr.status}`);
    const out = await asr.json() as { text?: string };
    return (out.text ?? "").replace(/<\|[^|]*\|>/g, " ").replace(/\s+/g, " ").trim() || null;
  };
}
