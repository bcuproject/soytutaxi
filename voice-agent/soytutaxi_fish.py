"""SoyTuTaxi Sofía on a Fish Audio hosted agent (voice and call settings copied from BCU's BA agent, "Clara").

Used by soytutaxi_voice_agent.run_call() when the SoyTuTaxi webhook marks the call stt_engine=fish and names the
agent (stt_fish_agent). Like BCU's Camila bridge: the caller's WhatsApp room <-> the Fish agent's room, with the same
playout pacing, -6 dB headroom and hiss gate. The agent's tools are webhooks to SoyTuTaxi (/whatsapp/fish-tool)
carrying this call's token, so prices and bookings come from SoyTuTaxi's own fare engine.

If Fish can't start the session (no key, error, room not reachable) FishUnavailable is raised before any audio
flows, and the caller gets the LiveKit Sofía instead. Once connected, this module owns the call until it ends.
"""
import asyncio
import json
import logging
import os
import re
import time

import aiohttp

log = logging.getLogger("bcu-livekit.soytutaxi.fish")
try:
    import soytutaxi_translate as translate   # optional: without it, a handed-over call is just the two people
except Exception as _exc:  # noqa: BLE001
    translate = None
    log.warning("soytutaxi translate module unavailable (%s)", type(_exc).__name__)
FISH_API = "https://api.fish.audio"
OUT_RATE, MIC_RATE = 48000, 16000
HEADROOM = 0.5          # same -6 dB peak protection as BA
CALL_LIMIT_S = 900      # 15 minutes
DEAD_LINE_S = 30        # no caller audio at all for 30 s: the line is dead
STEP_LIMIT_S = 5
TRANSFER_WAIT_S = 45    # caller holds this long for the Central; then Sofía says nobody could answer
HOLD_NUDGE_S = 20       # still ringing after this long: Sofía tells the caller to stay on the line
# The on-call WhatsApp's audio track appears while the phone is still RINGING (WhatsApp opens the media before the
# person picks up). It only counts as answered once a voice is heard on it: this loud (int16 RMS) for this long.
ANSWER_RMS = 700
ANSWER_MS = 400
STILL_RINGING = (
    "(Mensaje del sistema, no del cliente.) Todavía estamos llamando a la persona del equipo. Decile al cliente en una "
    "frase corta que siga en línea, que ya lo atienden. No llames a ninguna herramienta. Respondé en el idioma del cliente.")
# Fish agent protocol (@fishaudio/agent-protocol): agent→client events and client→agent messages on these data topics.
AGENT_EVENT_TOPIC, CLIENT_EVENT_TOPIC = "agent-event", "client-event"
NOBODY_ANSWERED = (
    "(Mensaje del sistema, no del cliente.) Nadie de la Central pudo atender ahora. Pedile disculpas al cliente, "
    "decile que una persona del equipo le va a escribir por WhatsApp a la brevedad y preguntale si lo podés ayudar con "
    "algo más. Si no, despedite y llamá a _end_call. Respondé en el idioma del cliente.")

# LiveKit Sofía's tool names -> the Fish agent's (stt_* so they never clash in the Fish workspace).
TOOL_NAMES = {
    "get_quote": "stt_get_quote", "book_trip": "stt_book_trip", "my_bookings": "stt_my_bookings",
    "cancel_booking": "stt_cancel_booking", "change_booking": "stt_change_booking", "leave_note": "stt_leave_note",
    "transfer_to_person": "stt_transfer_to_person", "end_call": "_end_call",
}

FISH_RULES = """
TOOLS ON THIS LINE: pass every tool argument as text (numbers as digits, e.g. "2"; yes/no as "true"/"false").
stt_get_quote returns "address" (the exact place found on the map): read it back so the caller confirms it.
If it returns addressNotFound, ask for the street and number (or the hotel's name) and the area; if the caller
insists on what they said, call stt_get_quote again with address_confirmed="true". If it returns didYouMean, ask
"¿Quisiste decir …?" with that address; only use it if the caller says yes. Never change a house number yourself.
HOUSE NUMBERS: Argentines often say numbers in pairs ("treinta y nueve cuarenta y cuatro" = 3944, "cuarenta y
cuatro cero dos" = 4402). Before quoting, read the number back DIGIT BY DIGIT ("tres, nueve, cuatro, cuatro") and
wait for a yes. If the caller's past addresses (memory) have the same street with a similar number, ask whether it
is that one. If the number you heard has fewer digits than usual for that street, or sounds unsure, ask again.
FLIGHT NUMBERS: airline code + 1 to 4 digits (AR1314, LA8050, AA997). Callers say them in pairs too ("trece
catorce" = 1314). Read it back letter by letter and digit by digit ("A, R, uno, tres, uno, cuatro") and wait for a
yes. If what you heard has more than 4 digits, ask again: it was probably said in pairs. NEVER invent, shorten,
guess or "use a similar" flight number, even if the caller tells you to: the driver tracks that exact flight. If
the caller doesn't have it or can't give a valid number, DON'T ask again: leave flight empty and quote and book
with the scheduled landing time (stt_get_quote and stt_book_trip work without it); say they can send the number on
WhatsApp later. Never refuse a booking for a missing flight number.
LANGUAGE: once the caller speaks English, answer every sentence in English (transfer, hold and goodbye too), even
if a tool output or system message is in Spanish.
PROMISES: never say "te anotamos", "quedó registrado" or "el equipo te escribe" unless stt_leave_note (with
callback="true") or stt_book_trip returned ok in this call; call stt_leave_note first, then say it.
ECHO: if the caller's first words repeat your own greeting, it is your voice echoing on the line: ignore it and wait.
If it returns zoneNote, tell
the caller the price is for that area. For an arriving flight you may call stt_flight_status; say only what it
returns and still book with the SCHEDULED landing time. After stt_transfer_to_person, say you're putting them
through and then stay silent: never say goodbye or call _end_call while the transfer is ringing; speak again only
when a system message tells you to (still ringing, or nobody could answer), and do what it says. After your
goodbye, call _end_call."""


class FishUnavailable(Exception):
    """Fish couldn't take this call; the caller gets the LiveKit Sofía instead."""


def selected(attributes) -> bool:
    a = attributes or {}
    return a.get("stt_engine") == "fish" and bool(re.fullmatch(r"[A-Za-z0-9]{16,64}", str(a.get("stt_fish_agent", ""))))


def fish_prompt(prompt: str) -> str:
    for old, new in TOOL_NAMES.items():
        prompt = re.sub(rf"\b{old}\b", new, prompt)
    return prompt + "\n" + FISH_RULES.strip() + "\n"


def session_body(attributes, prompt: str, greeting: str) -> dict:
    """Per-call session: the token travels as dynamic variables (used only inside SoyTuTaxi's tool webhooks)."""
    return {
        "agent_id": attributes["stt_fish_agent"],
        "dynamic_variables": {"call_id": attributes["wa_call_id"], "stt_token": attributes["stt_token"]},
        "overrides": {"system_prompt": fish_prompt(prompt), "first_message": greeting},
    }


def transcript_lines(session: dict) -> str:
    lines = []
    for it in (session or {}).get("items") or []:
        if it.get("type") != "message" or it.get("role") not in ("user", "assistant"):
            continue
        text = str(it.get("content") or "").strip()
        if text:
            lines.append(("Cliente" if it["role"] == "user" else "Sofía") + ": " + text)
    return "\n".join(lines)[-8000:]


def _median(xs):
    xs = sorted(xs)
    n = len(xs)
    return (xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2) if n else None


def turn_timing(session: dict) -> str:
    """Fish's own per-turn delays (GET session ?include=turns): where Sofía's response time goes. One log line:
    v2v = caller stops talking -> Sofía's first audio; eou = end-of-turn wait; llm = first token; tts = first audio."""
    turns = [t.get("latency_summary") or {} for t in (session or {}).get("turns") or []]
    parts = []
    for key, name in (("voice_to_voice_ms", "v2v"), ("eou_ms", "eou"), ("llm_ms", "llm"), ("tts_ms", "tts")):
        xs = [t[key] for t in turns if isinstance(t.get(key), (int, float))]
        if xs:
            parts.append(f"{name} median={_median(xs):.0f}ms max={max(xs):.0f}ms")
    tools = [it.get("latency_ms") for it in (session or {}).get("items") or []
             if isinstance(it, dict) and isinstance(it.get("latency_ms"), (int, float))]
    if tools:
        parts.append(f"tools median={_median(tools):.0f}ms max={max(tools):.0f}ms n={len(tools)}")
    return f"turns={len(turns)} " + " · ".join(parts) if parts else ""


def rms(pcm: bytes) -> float:
    import array
    a = array.array("h", pcm[: len(pcm) // 2 * 2])
    return (sum(x * x for x in a) / len(a)) ** 0.5 if a else 0.0


def with_headroom(pcm: bytes, gain=HEADROOM) -> bytes:
    from fish_gates import scale  # C fast path: a Python loop per 48 kHz frame caused audio stalls
    return scale(pcm, gain)


async def settle(aw, seconds, what):
    task = asyncio.ensure_future(aw)
    done, _ = await asyncio.wait({task}, timeout=seconds)
    if not done:
        task.cancel()
        log.warning("soytutaxi fish clean-up: %s didn't finish in %ss", what, seconds)
        return None
    if task.exception() is not None:
        log.warning("soytutaxi fish clean-up: %s failed (%s)", what, type(task.exception()).__name__)
        return None
    return task.result()


async def run_call(ctx, caller, http: aiohttp.ClientSession, tools, prompt: str, greeting: str):
    from livekit import rtc
    from fish_playout import CushionPlayer
    from fish_gates import BargeGate, HissGate

    key = os.environ.get("FISH_AUDIO_API_KEY")
    if not key:
        raise FishUnavailable("fish_key_missing")
    attrs = dict(caller.attributes)
    auth = {"Authorization": f"Bearer {key}"}

    # 1. Session for this call (prompt with the operator's facts and this caller's memory).
    t0 = time.monotonic()
    body = session_body(attrs, prompt, greeting)
    try:
        async with http.post(f"{FISH_API}/v1/agent/sessions", headers=auth, json=body,
                             timeout=aiohttp.ClientTimeout(total=10)) as r:
            data = await r.json(content_type=None)
            if r.status >= 300 or not data.get("token") or not data.get("livekit_url"):
                raise FishUnavailable(f"fish_session_{r.status}")
    except FishUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001
        raise FishUnavailable(f"fish_session_{type(exc).__name__}") from exc
    session_id = data.get("session_id")
    t_session = time.monotonic()

    async def end_session():
        if session_id:
            async with http.post(f"{FISH_API}/v1/agent/sessions/{session_id}/end", headers=auth,
                                 timeout=aiohttp.ClientTimeout(total=STEP_LIMIT_S)) as r:
                log.info("soytutaxi fish session %s end -> %s", session_id, r.status)

    fish = rtc.Room()
    try:
        await asyncio.wait_for(fish.connect(data["livekit_url"], data["token"]), 10)
    except Exception as exc:  # noqa: BLE001
        await settle(end_session(), STEP_LIMIT_S, "Fish session end")
        raise FishUnavailable(f"fish_connect_{type(exc).__name__}") from exc
    log.info("soytutaxi fish call started agent=%s session=%s", attrs["stt_fish_agent"][:6], session_id)
    # Start-up delay before Sofía's greeting, and the prompt the LLM reads on every turn (≈3.5 characters a token).
    sp = body["overrides"]["system_prompt"]
    log.info("soytutaxi timing start session=%dms connect=%dms prompt=%d chars (~%d tokens)",
             (t_session - t0) * 1000, (time.monotonic() - t_session) * 1000, len(sp), len(sp) / 3.5)

    # 2. From here on this module owns the call.
    room = ctx.room
    started = time.monotonic()
    stats = {"why": "", "to_caller": 0, "from_caller": 0, "last_caller": started}
    left, handed = asyncio.Event(), asyncio.Event()
    desk = {"identity": None}
    tasks = []

    def end(why):
        if not left.is_set():
            stats["why"] = why
            left.set()

    def joined(p):
        # A person at the Central took the call (Sofía's transfer): Sofía steps out, the call goes on.
        # desk-wa-…: the on-call person's WhatsApp, rung by SoyTuTaxi; it counts once their audio arrives (answered).
        if str(p.identity).startswith("desk-") and not str(p.identity).startswith("desk-wa-") and not handed.is_set():
            desk["identity"] = p.identity
            handed.set()
            end("handed to the Central")

    # The on-call WhatsApp's track appears while the phone is still ringing (2/12 11:42, 12:38, 12:41: Sofía stepped
    # out at once and the caller heard silence, with no "nobody could answer"). Sofía stays until a voice is heard.
    staff_watch = {}

    def answered(track, pub, p):
        if (str(p.identity).startswith("desk-wa-") and not handed.is_set()
                and getattr(track, "kind", None) == rtc.TrackKind.KIND_AUDIO and p.identity not in staff_watch):
            log.info("soytutaxi fish transfer: on-call WhatsApp ringing (audio open), waiting for a voice")
            staff_watch[p.identity] = asyncio.create_task(staff_voice(track, p.identity))
            tasks.append(staff_watch[p.identity])

    async def staff_voice(track, identity):
        loud_ms, peak = 0, 0.0
        async for ev in rtc.AudioStream(track, sample_rate=MIC_RATE, num_channels=1, frame_size_ms=20):
            if handed.is_set() or left.is_set():
                return
            level = rms(bytes(ev.frame.data))
            loud_ms = loud_ms + 20 if level >= ANSWER_RMS else max(0, loud_ms - 10)
            peak = max(peak, level)
            if loud_ms >= ANSWER_MS:
                log.info("soytutaxi fish transfer: on-call WhatsApp answered (voice heard, rms %.0f)", peak)
                desk["identity"] = identity
                handed.set()
                end("handed to the on-call WhatsApp")
                return

    def staff_left(p):
        # The on-call phone declined, timed out or the dial failed before anyone spoke: Sofía takes the caller back now.
        if (str(p.identity).startswith("desk-wa-") and not handed.is_set() and not left.is_set()
                and transfer["task"] is not None and not transfer.get("gave_up")):
            log.info("soytutaxi fish transfer: on-call WhatsApp left before answering")
            transfer["task"].cancel()
            transfer["task"] = asyncio.ensure_future(nobody_answered(0))
            tasks.append(transfer["task"])

    async def hang_up_staff():
        # 2/12 12:41: the on-call phone stayed connected after the caller left, so the next transfer was refused
        # ("Call already ongoing with this receiver"). Remove whoever is still on the on-call WhatsApp leg.
        api = getattr(ctx, "api", None)
        if api is None:
            return
        from livekit import api as lkapi
        for ident in [i for i in list(room.remote_participants) if str(i).startswith("desk-wa-")]:
            try:
                await api.room.remove_participant(lkapi.RoomParticipantIdentity(room=room.name, identity=ident))
                log.info("soytutaxi fish transfer: hung up the on-call WhatsApp leg")
            except Exception as exc:  # noqa: BLE001
                log.warning("soytutaxi fish transfer: couldn't hang up the on-call leg (%s)", type(exc).__name__)

    async def hang_up_caller():
        api = getattr(ctx, "api", None)
        if api is None or caller.identity not in room.remote_participants:
            return
        from livekit import api as lkapi
        try:
            await api.room.remove_participant(lkapi.RoomParticipantIdentity(room=room.name, identity=caller.identity))
            log.info("soytutaxi fish: the Central hung up, ended the caller's line")
        except Exception as exc:  # noqa: BLE001
            log.warning("soytutaxi fish: couldn't end the caller's line (%s)", type(exc).__name__)

    room.on("participant_connected", joined)
    room.on("track_subscribed", answered)
    room.on("participant_disconnected", lambda p: p.identity == caller.identity and end("caller hung up"))
    room.on("participant_disconnected", staff_left)
    fish.on("disconnected", lambda *_: end("Sofía ended the call"))

    # Transfer to the Central: Fish reports the stt_transfer_to_person tool on the agent-event topic. If no desk agent
    # joins within TRANSFER_WAIT_S, the call is marked for a WhatsApp callback and Sofía is told to say so (before
    # this, the caller heard silence until they hung up — 30/11 23:40).
    transfer = {"task": None}

    async def tell_sofia(text):
        msg = json.dumps({"type": "user.message", "text": text}).encode()
        try:
            await fish.local_participant.publish_data(msg, reliable=True, topic=CLIENT_EVENT_TOPIC)
        except Exception as exc:  # noqa: BLE001
            log.warning("soytutaxi fish transfer: couldn't tell Sofía (%s)", type(exc).__name__)

    async def nobody_answered(wait=TRANSFER_WAIT_S):
        if wait > HOLD_NUDGE_S:
            await asyncio.sleep(HOLD_NUDGE_S)
            if handed.is_set() or left.is_set():
                return
            await tell_sofia(STILL_RINGING)
            wait -= HOLD_NUDGE_S
        await asyncio.sleep(wait)
        if handed.is_set() or left.is_set():
            return
        transfer["gave_up"] = True
        log.info("soytutaxi fish transfer: nobody answered; Sofía takes the caller back")
        await settle(hang_up_staff(), STEP_LIMIT_S, "on-call hang-up")
        await tools.post("transfer_failed", {})
        await tell_sofia(NOBODY_ANSWERED)

    def agent_event(packet):
        if getattr(packet, "topic", "") != AGENT_EVENT_TOPIC:
            return
        try:
            ev = json.loads(bytes(packet.data).decode("utf-8"))
        except Exception:  # noqa: BLE001
            return
        if (ev.get("type") == "tool.completed" and ev.get("toolName") == TOOL_NAMES["transfer_to_person"]
                and any(k in str(ev.get("output", "")).replace(" ", "") for k in ('"ok":true', '"waitSeconds"'))
                and transfer["task"] is None):
            log.info("soytutaxi fish transfer requested; waiting up to %s s for the Central", TRANSFER_WAIT_S)
            transfer["task"] = asyncio.ensure_future(nobody_answered())
            tasks.append(transfer["task"])

    fish.on("data_received", agent_event)

    source = rtc.AudioSource(OUT_RATE, 1)
    out = rtc.LocalAudioTrack.create_audio_track("sofia", source)
    await room.local_participant.publish_track(out, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE))
    player = CushionPlayer(OUT_RATE)
    player.reply_cushion_ms = 0
    hiss = HissGate()
    hiss.hold_frames = 6
    barge = BargeGate(player.talking, MIC_RATE)
    voice = {"track": None}

    async def agent_audio(track):
        async for ev in rtc.AudioStream(track, sample_rate=OUT_RATE, num_channels=1, frame_size_ms=20, capacity=100):
            stats["to_caller"] += 1
            await player.push(hiss(with_headroom(bytes(ev.frame.data))))

    def on_track(track, pub, participant):
        if track.kind != rtc.TrackKind.KIND_AUDIO:
            return
        name = (getattr(pub, "name", "") or "").lower()
        if any(w in name for w in ("background", "ambient", "bgm", "music")) or voice["track"] is not None:
            return
        voice["track"] = track
        tasks.append(asyncio.create_task(agent_audio(track)))

    fish.on("track_subscribed", on_track)
    for p in fish.remote_participants.values():     # tracks that arrived before we listened
        for pub in p.track_publications.values():
            if pub.track is not None:
                on_track(pub.track, pub, p)

    mic = rtc.AudioSource(MIC_RATE, 1, queue_size_ms=120)
    opts = rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE, dtx=False, red=True)
    opts.audio_encoding.max_bitrate = 24000
    await fish.local_participant.publish_track(rtc.LocalAudioTrack.create_audio_track("caller", mic), opts)

    async def caller_audio():
        while True:
            pub = next((p for p in caller.track_publications.values() if p.track and p.kind == rtc.TrackKind.KIND_AUDIO), None)
            if pub:
                break
            await asyncio.sleep(0.05)
        loop = asyncio.get_running_loop()
        async for ev in rtc.AudioStream(pub.track, sample_rate=MIC_RATE, num_channels=1):
            pcm = barge(bytes(ev.frame.data), loop.time())
            # On hold for a transfer, Sofía doesn't hear the caller (2/12 13:14: "Ah. Really done." made her say
            # goodbye in Spanish and hang up while the on-call phone was ringing). She speaks again on the system
            # messages (still ringing / nobody answered); once the transfer gave up she hears the caller again.
            if transfer["task"] is not None and not transfer.get("gave_up") and not handed.is_set():
                pcm = bytes(len(pcm))
            stats["from_caller"] += 1
            stats["last_caller"] = time.monotonic()
            await mic.capture_frame(rtc.AudioFrame(pcm, MIC_RATE, 1, len(pcm) // 2))

    async def watchdog():
        while not left.is_set():
            await asyncio.sleep(3)
            now = time.monotonic()
            if now - stats["last_caller"] > DEAD_LINE_S:
                end(f"no caller audio for {DEAD_LINE_S} s")
            elif now - started > CALL_LIMIT_S:
                end(f"{CALL_LIMIT_S // 60}-minute limit")

    tasks += [asyncio.create_task(player.play(source, lambda pcm: rtc.AudioFrame(pcm, OUT_RATE, 1, player.samples))),
              asyncio.create_task(caller_audio()), asyncio.create_task(watchdog())]
    try:
        await left.wait()
        if not handed.is_set() and stats["why"] == "Sofía ended the call":
            for _ in range(30):                       # let the goodbye finish playing
                if not player.talking(asyncio.get_running_loop().time()):
                    break
                await asyncio.sleep(0.1)
    finally:
        for t in tasks:
            t.cancel()
        await settle(asyncio.gather(*tasks, return_exceptions=True), STEP_LIMIT_S, "audio loops")
        source.clear_queue()
        await settle(mic.aclose(), STEP_LIMIT_S, "microphone")
        await settle(fish.disconnect(), STEP_LIMIT_S, "Fish room")
        await settle(end_session(), STEP_LIMIT_S, "Fish session end")
        log.info("soytutaxi fish call finished after %.0f s (%s; to caller %s frames, from caller %s frames, underruns %s)",
                 time.monotonic() - started, stats["why"] or "error", stats["to_caller"], stats["from_caller"], player.underruns)

    # After a hand-over the person at the Central and the caller keep talking in this room until either leaves.
    # The Central's "Traducir" switch: an interpreter between the caller and the desk when they speak different
    # languages. The caller's language comes from their talk with Sofía (the transcript, read first, quickly; 2/12 an
    # English caller to Nicolás, who speaks Spanish, was translated the wrong way round).
    gone = asyncio.Event()
    if handed.is_set():
        log.info("soytutaxi fish call handed to the Central")
        room.on("participant_disconnected", lambda p: p.identity in (caller.identity, desk["identity"]) and gone.set())
        # The call log shows the transfer was taken (2/12 review: transfer_taken_at stayed empty for the on-call
        # WhatsApp). The Central's own claim already set it; the server keeps the first time.
        try:
            await asyncio.wait_for(tools.post("transfer_answered", {"by": str(desk["identity"] or "")}), STEP_LIMIT_S)
        except Exception as exc:  # noqa: BLE001
            log.warning("soytutaxi fish transfer answer not recorded (%s)", type(exc).__name__)

    # The transcript goes to SoyTuTaxi as the caller's memory for the next contact.
    text = ""
    try:
        # include=turns: the same read also brings Fish's per-turn delays, logged as "timing turns=…".
        async with http.get(f"{FISH_API}/v1/agent/sessions/{session_id}?include=turns", headers=auth,
                            timeout=aiohttp.ClientTimeout(total=4 if handed.is_set() else 8)) as r:
            got = await r.json(content_type=None) if r.status < 300 else {}
        text = transcript_lines(got)
        timing = turn_timing(got)
        if timing:
            log.info("soytutaxi fish timing %s", timing)
    except Exception as exc:  # noqa: BLE001
        log.warning("soytutaxi fish transcript not read (%s)", type(exc).__name__)

    stay = None
    if (handed.is_set() and not gone.is_set() and caller.identity in room.remote_participants
            and desk["identity"] in room.remote_participants):
        if translate is not None:
            caller_lang = translate.guess_language(text)
            stay = asyncio.ensure_future(
                translate.stay_with_desk(room, caller.identity, desk["identity"], http, attrs.get("stt_voice", ""), gone,
                                         api=getattr(ctx, "api", None), caller_lang=caller_lang,
                                         desk_lang=translate.desk_language(desk["identity"])))
        else:
            stay = asyncio.ensure_future(gone.wait())

    if text:
        try:
            await tools.post("transcript", {"transcript": text})
        except Exception as exc:  # noqa: BLE001
            log.warning("soytutaxi fish transcript not saved (%s)", type(exc).__name__)

    if stay is not None:
        await stay

    # The caller has gone: don't leave the on-call WhatsApp connected to an empty room (it blocks the next transfer).
    if caller.identity not in room.remote_participants:
        await settle(hang_up_staff(), STEP_LIMIT_S, "on-call hang-up")
    # The person at the Central / on-call WhatsApp hung up first: end the caller's line too. Left open, the caller
    # heard silence until WhatsApp dropped it as failed ("no media", 2/12 14:09, 34 s after Nicolás hung up).
    elif handed.is_set() and desk["identity"] not in room.remote_participants:
        await settle(hang_up_caller(), STEP_LIMIT_S, "caller hang-up")
