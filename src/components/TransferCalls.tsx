// Calls Sofía is passing to a person. "Atender" joins the call's LiveKit room from the browser; Sofía steps out
// as soon as the agent is in. If nobody answers within ~45 s, Sofía takes the call back and leaves a callback note.
// "Traducir" switch: the voice agent stays as an interpreter (voice-agent/soytutaxi_translate.py). The caller hears
// the person's English in Spanish and the person hears the caller in English; while it is on, this browser sends its
// microphone only to the interpreter and plays the caller's real voice quietly under the translation.
import { useEffect, useRef, useState } from "react";
import { ParticipantKind, Room, RoomEvent, Track, type RemoteParticipant, type RemoteTrack } from "livekit-client";
import { backend, CommandError, type WaCall } from "../lib/backend";
import { useRing } from "./CallPanel";
import { Button } from "./ui";

const ERR: Record<string, string> = {
  transfer_taken: "Otra persona ya tomó esta llamada (o el cliente cortó).", voice_not_configured: "Falta configurar LiveKit en el servidor.",
  live_only: "En el modo demo no hay audio real: en vivo acá hablarías con el cliente.", forbidden: "Tu usuario no puede atender llamadas.",
};
const PREF = "stt.translate";
export const SUB_TOPIC = "stt-subtitles";
const QUIET = 0.2;   // the caller's own voice under the translation

export interface Subtitle { who: "caller" | "desk"; text: string; tr: string }

function savedPref(): boolean {
  try { return localStorage.getItem(PREF) === "on"; } catch { return false; }
}
function savePref(on: boolean) {
  try { localStorage.setItem(PREF, on ? "on" : "off"); } catch { /* private mode: just this call */ }
}
export function isInterpreter(p: Pick<RemoteParticipant, "identity" | "kind">): boolean {
  return p.kind === ParticipantKind.AGENT || p.identity.startsWith("agent-");
}

/** Who hears this browser's microphone, and how loud each incoming voice plays. */
export function applyTranslate(room: Room, on: boolean, players: Map<string, { el: HTMLMediaElement; agent: boolean }>): boolean {
  const interp = [...room.remoteParticipants.values()].find(isInterpreter);
  if (on && !interp) return false;
  if (on) room.localParticipant.setTrackSubscriptionPermissions(false, [{ participantIdentity: interp!.identity, allowAll: true }]);
  else room.localParticipant.setTrackSubscriptionPermissions(true);
  for (const p of players.values()) p.el.volume = p.agent ? (on ? 1 : 0) : (on ? QUIET : 1);
  return true;
}

export function TransferCalls({ calls, reload, onNewBooking, onHistory }: { calls: WaCall[]; reload: () => void; onNewBooking: (c: WaCall) => void; onHistory?: (c: WaCall) => void }) {
  const waiting = calls.filter((c) => c.handledBy === "bot" && c.transferRequestedAt && !c.transferTakenAt && !c.transferFailedAt
    && !["ended", "missed", "rejected", "failed"].includes(c.status) && Date.now() - new Date(c.transferRequestedAt).getTime() < 60_000);
  const [live, setLive] = useState<{ call: WaCall; room: Room } | null>(null);
  const [muted, setMuted] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [translate, setTranslate] = useState(savedPref);
  const [subs, setSubs] = useState<Subtitle[]>([]);
  const audio = useRef<HTMLDivElement>(null);
  const players = useRef(new Map<string, { el: HTMLMediaElement; agent: boolean }>());
  const on = useRef(translate);
  useRing(waiting.length > 0 && !live);
  useEffect(() => () => { live?.room.disconnect(); }, [live]);

  async function take(c: WaCall) {
    setErr(null);
    setSubs([]);
    players.current.clear();
    try {
      const { url, token } = await backend.joinTransfer(c.id, on.current);
      const room = new Room({ audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      room.on(RoomEvent.TrackSubscribed, (t: RemoteTrack, _pub, p: RemoteParticipant) => {
        if (t.kind !== Track.Kind.Audio) return;
        const el = t.attach();
        const agent = isInterpreter(p);
        el.volume = agent ? (on.current ? 1 : 0) : (on.current ? QUIET : 1);
        players.current.set(t.sid ?? `${p.identity}-${players.current.size}`, { el, agent });
        audio.current?.appendChild(el);
      });
      room.on(RoomEvent.DataReceived, (payload: Uint8Array, _p, _k, topic?: string) => {
        if (topic !== SUB_TOPIC) return;
        try {
          const s = JSON.parse(new TextDecoder().decode(payload)) as Subtitle;
          if (s?.text) setSubs((prev) => [...prev, s].slice(-8));
        } catch { /* not ours */ }
      });
      room.on(RoomEvent.ParticipantDisconnected, () => { if (room.remoteParticipants.size === 0) hang(room); });
      room.on(RoomEvent.Disconnected, () => { setLive(null); reload(); });
      await room.connect(url, token);
      // Before the microphone goes live: with the switch on, the caller must never hear the untranslated English.
      if (on.current && !applyTranslate(room, true, players.current)) {
        await room.localParticipant.setAttributes({ stt_translate: "off" }).catch(() => undefined);
        on.current = false;
        setTranslate(false);
        setErr("No hay traductor en esta llamada: hablás directo con el cliente.");
      }
      await room.localParticipant.setMicrophoneEnabled(true);
      setLive({ call: c, room });
    } catch (e) {
      const code = e instanceof CommandError ? e.code : "";
      setErr(ERR[code] ?? (e as Error).message);
      reload();
    }
  }
  function hang(room: Room) { room.disconnect(); setLive(null); reload(); }

  async function flip(next: boolean) {
    setErr(null);
    if (live) {
      // Mic permissions first when turning on (nothing untranslated slips through), last when turning off.
      if (next && !applyTranslate(live.room, true, players.current)) { setErr("No hay traductor en esta llamada."); return; }
      try {
        await live.room.localParticipant.setAttributes({ stt_translate: next ? "on" : "off" });
      } catch {
        applyTranslate(live.room, on.current, players.current);
        setErr("No se pudo cambiar la traducción. Probá de nuevo.");
        return;
      }
      if (!next) applyTranslate(live.room, false, players.current);
    }
    on.current = next;
    setTranslate(next);
    savePref(next);
  }

  const toggle = (
    <label className="flex cursor-pointer select-none items-center gap-2 text-sm text-white" data-testid="translate-switch">
      <button type="button" role="switch" aria-checked={translate} onClick={() => flip(!translate)}
        className={`relative h-6 w-11 rounded-full transition ${translate ? "bg-emerald-500" : "bg-white/20"}`}>
        <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition ${translate ? "left-5" : "left-0.5"}`} />
      </button>
      🌐 Traducir inglés ↔ español
    </label>
  );

  if (!waiting.length && !live && !err) return null;
  return (
    <div className="space-y-2" data-testid="transfer-calls">
      <div ref={audio} hidden />
      {live && (
        <div className="space-y-3 rounded-2xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <div><div className="font-semibold text-white">En llamada (transferida por Sofía) · {live.call.name || live.call.phone}</div>
              <div className="text-xs text-emerald-200/80">{live.call.phone}{live.call.transferReason && ` · ${live.call.transferReason}`}</div></div>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {toggle}
              {onHistory && <Button variant="outline" className="py-1.5 text-sm" onClick={() => onHistory(live.call)}>📋 Historial</Button>}
              <Button className="py-1.5 text-sm" onClick={() => onNewBooking(live.call)}>+ Reserva para este cliente</Button>
              <Button variant="outline" className="py-1.5 text-sm" onClick={async () => { await live.room.localParticipant.setMicrophoneEnabled(muted); setMuted(!muted); }}>{muted ? "🎙️ Activar mic" : "🔇 Silenciar"}</Button>
              <button onClick={() => hang(live.room)} className="rounded-xl bg-red-600 px-4 py-1.5 text-sm font-semibold text-white hover:bg-red-500">Colgar</button>
            </div>
          </div>
          {translate && (
            <div className="rounded-xl bg-black/30 px-3 py-2 text-sm" data-testid="subtitles" aria-live="polite">
              {!subs.length && <p className="text-emerald-200/70">Hablá en inglés y esperá un segundo después de cada frase: el cliente lo escucha en español.</p>}
              {subs.map((s, i) => (
                <p key={i} className="py-0.5">
                  <span className="font-semibold text-white">{s.who === "caller" ? "Cliente" : "Vos"}:</span>{" "}
                  <span className="text-white">{s.who === "caller" ? s.tr : s.text}</span>{" "}
                  <span className="text-emerald-200/60">({s.who === "caller" ? s.text : s.tr})</span>
                </p>
              ))}
            </div>
          )}
        </div>
      )}
      {!live && waiting.map((c) => (
        <div key={c.id} className="flex flex-wrap items-center gap-3 rounded-2xl border border-cab-500/50 bg-cab-500/10 px-4 py-3" data-testid="transfer-card">
          <span className="text-2xl" aria-hidden>🤖→👤</span>
          <div><div className="font-semibold text-white">Sofía te pasa una llamada · {c.name || c.phone}</div>
            <div className="text-xs text-cab-200/80">{c.transferReason ?? "Pidió hablar con una persona"} · el cliente espera en línea</div></div>
          <div className="ml-auto flex flex-wrap items-center gap-3">
            {toggle}
            {onHistory && <Button variant="ghost" className="py-1.5" onClick={() => onHistory(c)}>📋 Historial</Button>}
            <Button className="py-1.5" onClick={() => take(c)}>Atender</Button>
          </div>
        </div>
      ))}
      {err && <p className="rounded-xl bg-red-500/10 px-4 py-2 text-sm text-red-200" role="alert">{err}</p>}
    </div>
  );
}
