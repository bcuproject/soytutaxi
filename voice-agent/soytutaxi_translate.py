"""Live interpreter for calls the Central took over from Sofía (caller in Spanish ↔ staff in English).

The switch is the desk participant's attribute `stt_translate` ("on"/"off"): set by the Central's call card (at
"Atender" and any time during the call), or, for the on-call person's WhatsApp (desk-wa-…), by the Central's setting
"Traducir las llamadas que me pasan al WhatsApp" when SoyTuTaxi rings that phone. While it is on:
  caller (Spanish) → transcribed → translated → spoken in English on the track "translate-en", which only the desk
  may hear; desk (English) → transcribed → translated → spoken in Spanish on "translate-es", which only the caller
  may hear. The Central's browser stops sending its own microphone to the caller and plays the caller's real voice
  quietly under the translation; a WhatsApp phone can't do that itself, so the server stops the caller and the
  phone hearing each other directly. Both lines also go to the desk as subtitles (data topic "stt-subtitles").
While it is off, the desk and the caller simply talk to each other, as before.

Nothing here touches bookings: it only listens, translates and speaks. Every step is best effort: if translating
fails, the line is skipped (the subtitle says so) and the call carries on.
"""
import asyncio
import json
import logging
import os

import aiohttp

log = logging.getLogger("bcu-livekit.soytutaxi.translate")

ATTR = "stt_translate"
SUB_TOPIC = "stt-subtitles"
TRACK_TO_CALLER, TRACK_TO_DESK = "translate-es", "translate-en"
MODEL = os.environ.get("SOYTUTAXI_TRANSLATE_MODEL", "gpt-4.1-mini")
STT_MODEL = os.environ.get("SOYTUTAXI_STT_MODEL", "gpt-4o-transcribe")
FISH_MODEL = os.environ.get("SOYTUTAXI_FISH_MODEL", "s2.1-pro")
EN_VOICE = os.environ.get("SOYTUTAXI_TRANSLATE_EN_VOICE", "")   # empty: the same voice as Sofía
RATE = 24000
STEP_LIMIT_S = 10
OPENAI_URL = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/") + "/chat/completions"

HELLO_DESK = "Translation is on. Speak English and pause after each sentence; I'll tell you what the caller says."
HELLO_CALLER = ("Te paso con una persona del equipo que habla en inglés. Yo te voy a ir traduciendo: "
                "hablá normalmente y esperá un segundito después de cada frase.")
TERMS = ("Ezeiza, Aeroparque, Jorge Newbery, Aerolíneas Argentinas, LATAM, Flybondi, JetSMART, Palermo, Recoleta, "
         "Microcentro, Puerto Madero, Belgrano, San Telmo, Caballito, valijas, equipaje de mano, minivan")
STT_PROMPTS = {
    "es": "Phone call with an airport transfer company in Buenos Aires. Spanish (Argentina). Terms: " + TERMS,
    "en": "Phone call at an airport transfer company in Buenos Aires. The speaker is staff, in English. Terms: " + TERMS,
}
LANG_NAMES = {"es": "Rioplatense Spanish (Argentina, use \"vos\")", "en": "English"}


def wanted(participant) -> bool:
    return (getattr(participant, "attributes", None) or {}).get(ATTR) == "on"


def translate_prompt(dst: str) -> str:
    return ("You are the interpreter on a live phone call between a member of staff of an airport transfer company "
            "in Buenos Aires (speaks English) and a customer (speaks Spanish). Translate the message you get into "
            f"{LANG_NAMES[dst]}, as natural spoken language for a phone call, short and polite. Keep names, street "
            "names and numbers, flight numbers, booking references (e.g. STT-AB12CD), prices and times exactly. "
            "Output only the translation, nothing else. If it is already in that language, return it unchanged. "
            "If it is only a filler or noise (\"mm\", \"eh\", a cough), return an empty line.")


async def translate_text(http, text: str, dst: str) -> str:
    """One line into `dst` ("es"/"en"); "" when it can't (the caller of this decides what to do)."""
    key = os.environ.get("OPENAI_API_KEY", "")
    if not key or not text.strip():
        return ""
    body = {"model": MODEL, "temperature": 0, "max_tokens": 300,
            "messages": [{"role": "system", "content": translate_prompt(dst)}, {"role": "user", "content": text}]}
    try:
        async with http.post(OPENAI_URL, json=body, headers={"Authorization": f"Bearer {key}"},
                             timeout=aiohttp.ClientTimeout(total=STEP_LIMIT_S)) as r:
            data = await r.json(content_type=None)
            if r.status != 200:
                log.warning("translate %s -> %s", dst, r.status)
                return ""
            out = ((data.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
            return out.strip().strip('"').strip()
    except Exception as exc:  # noqa: BLE001
        log.warning("translate failed (%s)", type(exc).__name__)
        return ""


def default_stt(language: str):
    """Live transcription in one language (the other side's words come through translated anyway)."""
    from livekit.plugins import openai, silero
    base = dict(model=STT_MODEL, language=language, prompt=STT_PROMPTS[language])
    try:
        stt = openai.STT(**base, use_realtime=True)
    except TypeError:
        stt = openai.STT(**base)
    if not getattr(getattr(stt, "capabilities", None), "streaming", False):
        from livekit.agents.stt import StreamAdapter
        stt = StreamAdapter(stt=stt, vad=silero.VAD.load())
    return stt


def default_tts(http, voice: str):
    from livekit.plugins import fishaudio
    args = dict(api_key=os.environ.get("FISH_AUDIO_API_KEY"), model=FISH_MODEL, output_format="pcm",
                sample_rate=RATE, latency_mode="balanced", http_session=http)
    if voice:
        args["voice_id"] = voice
    return fishaudio.TTS(**args)


class Interpreter:
    """Translates between the caller and one desk participant while the desk's switch is on."""

    def __init__(self, room, caller_identity, desk_identity, http, voice="", *, stt_factory=None, tts_factory=None,
                 translate=None, api=None):
        from livekit import rtc
        self.rtc = rtc
        self.room, self.caller, self.desk, self.http = room, caller_identity, desk_identity, http
        self.voice = voice
        self.stt_factory = stt_factory or default_stt
        self.tts_factory = tts_factory or default_tts
        self.translate = translate or (lambda text, dst: translate_text(http, text, dst))
        self.api = api                                   # LiveKit server API (ctx.api), for a WhatsApp phone desk
        self.phone = str(desk_identity).startswith("desk-wa-")
        self.on = False
        self.greeted = False
        self.pipes: list[asyncio.Task] = []
        self.speakers: dict[str, asyncio.Queue] = {}
        self.sources: dict[str, object] = {}
        self.tasks: list[asyncio.Task] = []
        self.lines = []          # (who, original, translation) for the call's memory

    # ---- audio out ----
    async def publish(self):
        rtc = self.rtc
        sids = {}
        for name in (TRACK_TO_CALLER, TRACK_TO_DESK):
            src = rtc.AudioSource(RATE, 1)
            track = rtc.LocalAudioTrack.create_audio_track(name, src)
            pub = await self.room.local_participant.publish_track(
                track, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE))
            self.sources[name] = src
            sids[name] = pub.sid
        # Each side hears only its own language from the interpreter (and nothing else of ours after the hand-over).
        self.room.local_participant.set_track_subscription_permissions(allow_all_participants=False, participant_permissions=[
            rtc.ParticipantTrackPermission(participant_identity=self.caller, allow_all=False, allowed_track_sids=[sids[TRACK_TO_CALLER]]),
            rtc.ParticipantTrackPermission(participant_identity=self.desk, allow_all=False, allowed_track_sids=[sids[TRACK_TO_DESK]]),
        ])
        tts_es, tts_en = self.tts_factory(self.http, self.voice), self.tts_factory(self.http, EN_VOICE or self.voice)
        for name, tts in ((TRACK_TO_CALLER, tts_es), (TRACK_TO_DESK, tts_en)):
            q = asyncio.Queue()
            self.speakers[name] = q
            self.tasks.append(asyncio.create_task(self.speak_loop(tts, self.sources[name], q)))

    async def speak_loop(self, tts, source, queue):
        while True:
            text = await queue.get()
            try:
                stream = tts.synthesize(text)
                async for ev in stream:
                    await source.capture_frame(ev.frame)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.warning("interpreter voice failed (%s)", type(exc).__name__)

    def say(self, track_name, text):
        q = self.speakers.get(track_name)
        if q is not None and text:
            q.put_nowait(text)

    async def subtitle(self, who, text, translation):
        if self.phone:           # a WhatsApp phone has no screen for them
            return
        msg = json.dumps({"who": who, "text": text, "tr": translation}, ensure_ascii=False)
        try:
            await self.room.local_participant.publish_data(msg, reliable=True, destination_identities=[self.desk], topic=SUB_TOPIC)
        except Exception as exc:  # noqa: BLE001
            log.warning("interpreter subtitle not sent (%s)", type(exc).__name__)

    # ---- audio in ----
    def audio_track(self, identity):
        p = self.room.remote_participants.get(identity)
        if not p:
            return None
        for pub in p.track_publications.values():
            if pub.track is not None and pub.kind == self.rtc.TrackKind.KIND_AUDIO:
                return pub.track
        return None

    async def pipe(self, identity, src_lang, dst_lang, out_track, who):
        """Listen to one side, and say each finished sentence to the other side in their language."""
        track = None
        while track is None:
            track = self.audio_track(identity)
            if track is None:
                await asyncio.sleep(0.1)
        stt = self.stt_factory(src_lang)
        stream = stt.stream()

        async def feed():
            async for ev in self.rtc.AudioStream(track, sample_rate=16000, num_channels=1):
                stream.push_frame(ev.frame)

        feeder = asyncio.create_task(feed())
        try:
            async for ev in stream:
                if str(getattr(ev.type, "value", ev.type)) != "final_transcript" or not ev.alternatives:
                    continue
                text = (ev.alternatives[0].text or "").strip()
                if len(text) < 2:
                    continue
                translation = await self.translate(text, dst_lang)
                if not self.on:
                    break
                if translation:
                    self.say(out_track, translation)
                self.lines.append((who, text, translation))
                await self.subtitle(who, text, translation or "(no se pudo traducir)")
        finally:
            feeder.cancel()
            try:
                await stream.aclose()
            except Exception:  # noqa: BLE001
                pass

    # ---- switch ----
    def switch(self, on: bool):
        if on == self.on:
            return
        self.on = on
        log.info("interpreter %s", "on" if on else "off")
        for t in self.pipes:
            t.cancel()
        self.pipes = []
        if on:
            if not self.greeted:
                self.greeted = True
                self.say(TRACK_TO_CALLER, HELLO_CALLER)
                self.say(TRACK_TO_DESK, HELLO_DESK)
            self.pipes = [asyncio.create_task(self.pipe(self.caller, "es", "en", TRACK_TO_DESK, "caller")),
                          asyncio.create_task(self.pipe(self.desk, "en", "es", TRACK_TO_CALLER, "desk"))]
        if self.phone:
            self.tasks.append(asyncio.create_task(self.direct(not on)))

    async def direct(self, connected: bool):
        """WhatsApp phone desk: stop (or restore) the caller and the phone hearing each other's untranslated voice.
        The browser does this itself; a phone can't, so the server changes who is subscribed to whom."""
        if self.api is None:
            log.warning("interpreter: no server API, the phone also hears the caller directly")
            return
        from livekit import api as lkapi
        for listener, speaker in ((self.caller, self.desk), (self.desk, self.caller)):
            for _ in range(50):                      # the phone's audio can take a moment to appear
                track = self.audio_track(speaker)
                if track is not None:
                    break
                await asyncio.sleep(0.1)
            sids = [pub.sid for pub in self.room.remote_participants[speaker].track_publications.values()
                    if pub.kind == self.rtc.TrackKind.KIND_AUDIO] if speaker in self.room.remote_participants else []
            if not sids:
                continue
            try:
                await self.api.room.update_subscriptions(lkapi.UpdateSubscriptionsRequest(
                    room=self.room.name, identity=listener, track_sids=sids, subscribe=connected))
            except Exception as exc:  # noqa: BLE001
                log.warning("interpreter: couldn't %s %s (%s)", "reconnect" if connected else "separate", listener[:12], type(exc).__name__)

    def on_attributes(self, changed, participant):
        if getattr(participant, "identity", None) == self.desk and ATTR in (changed or {}):
            self.switch(changed[ATTR] == "on")

    async def run(self, stop: asyncio.Event):
        """Until `stop` is set (the caller or the desk left)."""
        await self.publish()
        self.room.on("participant_attributes_changed", self.on_attributes)
        desk = self.room.remote_participants.get(self.desk)
        if desk is not None and wanted(desk):
            self.switch(True)
        try:
            await stop.wait()
        finally:
            for t in self.pipes + self.tasks:
                t.cancel()
            await asyncio.gather(*self.pipes, *self.tasks, return_exceptions=True)

    def transcript(self) -> str:
        who = {"caller": "Cliente", "desk": "Central"}
        return "\n".join(f"{who[w]}: {t}" + (f" [{tr}]" if tr else "") for w, t, tr in self.lines)[-8000:]


async def stay_with_desk(room, caller_identity, desk_identity, http, voice, stop: asyncio.Event, api=None):
    """After a hand-over (Central browser or on-call WhatsApp): interpret whenever the desk's switch is on, until
    `stop`. Never raises: a problem here must not end a call the person is already on.
    """
    if not desk_identity:
        await stop.wait()
        return
    interp = None
    try:
        interp = Interpreter(room, caller_identity, desk_identity, http, voice, api=api)
        await interp.run(stop)
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001
        log.warning("interpreter stopped (%s: %s)", type(exc).__name__, exc)
        await stop.wait()
    finally:
        if getattr(interp, "lines", None):
            log.info("interpreter: %s lines translated", len(interp.lines))
