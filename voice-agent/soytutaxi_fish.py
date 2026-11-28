"""SoyTuTaxi Sofía on a Fish Audio hosted agent (voice and call settings copied from BCU's BA agent, "Clara").

Used by soytutaxi_voice_agent.run_call() when the SoyTuTaxi webhook marks the call stt_engine=fish and names the
agent (stt_fish_agent). Like BCU's Camila bridge: the caller's WhatsApp room <-> the Fish agent's room, with the same
playout pacing, -6 dB headroom and hiss gate. The agent's tools are webhooks to SoyTuTaxi (/whatsapp/fish-tool)
carrying this call's token, so prices and bookings come from SoyTuTaxi's own fare engine.

If Fish can't start the session (no key, error, room not reachable) FishUnavailable is raised before any audio
flows, and the caller gets the LiveKit Sofía instead. Once connected, this module owns the call until it ends.
"""
import asyncio
import logging
import os
import re
import time

import aiohttp

log = logging.getLogger("bcu-livekit.soytutaxi.fish")
FISH_API = "https://api.fish.audio"
OUT_RATE, MIC_RATE = 48000, 16000
HEADROOM = 0.5          # same -6 dB peak protection as BA
CALL_LIMIT_S = 900      # 15 minutes
DEAD_LINE_S = 30        # no caller audio at all for 30 s: the line is dead
STEP_LIMIT_S = 5

# LiveKit Sofía's tool names -> the Fish agent's (stt_* so they never clash in the Fish workspace).
TOOL_NAMES = {
    "get_quote": "stt_get_quote", "book_trip": "stt_book_trip", "my_bookings": "stt_my_bookings",
    "cancel_booking": "stt_cancel_booking", "leave_note": "stt_leave_note",
    "transfer_to_person": "stt_transfer_to_person", "end_call": "_end_call",
}

FISH_RULES = """
TOOLS ON THIS LINE: pass every tool argument as text (numbers as digits, e.g. "2"; yes/no as "true"/"false").
stt_get_quote returns "address" (the exact place found on the map): read it back so the caller confirms it.
If it returns addressNotFound, ask for the street and number (or the hotel's name) and the area; if the caller
insists on what they said, call stt_get_quote again with address_confirmed="true". If it returns zoneNote, tell
the caller the price is for that area. For an arriving flight you may call stt_flight_status; say only what it
returns and still book with the SCHEDULED landing time. If nobody at the Central picks up about a minute after
stt_transfer_to_person, apologise and say a team member will message them on WhatsApp. After your goodbye, call
_end_call."""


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


def with_headroom(pcm: bytes, gain=HEADROOM) -> bytes:
    import array
    a = array.array("h", pcm)
    for i, x in enumerate(a):
        a[i] = int(x * gain)
    return a.tobytes()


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
    try:
        async with http.post(f"{FISH_API}/v1/agent/sessions", headers=auth, json=session_body(attrs, prompt, greeting),
                             timeout=aiohttp.ClientTimeout(total=10)) as r:
            data = await r.json(content_type=None)
            if r.status >= 300 or not data.get("token") or not data.get("livekit_url"):
                raise FishUnavailable(f"fish_session_{r.status}")
    except FishUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001
        raise FishUnavailable(f"fish_session_{type(exc).__name__}") from exc
    session_id = data.get("session_id")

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
        if str(p.identity).startswith("desk-") and not handed.is_set():
            desk["identity"] = p.identity
            handed.set()
            end("handed to the Central")

    room.on("participant_connected", joined)
    room.on("participant_disconnected", lambda p: p.identity == caller.identity and end("caller hung up"))
    fish.on("disconnected", lambda *_: end("Sofía ended the call"))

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

    # The transcript goes to SoyTuTaxi as the caller's memory for the next contact.
    try:
        async with http.get(f"{FISH_API}/v1/agent/sessions/{session_id}", headers=auth,
                            timeout=aiohttp.ClientTimeout(total=8)) as r:
            text = transcript_lines(await r.json(content_type=None)) if r.status < 300 else ""
        if text:
            await tools.post("transcript", {"transcript": text})
    except Exception as exc:  # noqa: BLE001
        log.warning("soytutaxi fish transcript not saved (%s)", type(exc).__name__)

    # After a hand-over the person at the Central and the caller keep talking in this room: wait for either to leave.
    if handed.is_set():
        log.info("soytutaxi fish call handed to the Central")
        gone = asyncio.Event()
        room.on("participant_disconnected", lambda p: p.identity in (caller.identity, desk["identity"]) and gone.set())
        if caller.identity in room.remote_participants and desk["identity"] in room.remote_participants:
            await gone.wait()
