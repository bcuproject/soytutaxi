"""Tests for the Central's live interpreter (no network, no LiveKit server: fakes for the room, voice and STT).

Run: python -m unittest test_soytutaxi_translate
"""
import asyncio
import json
import types
import unittest
from unittest import mock

import soytutaxi_translate as T


class FakeSource:
    def __init__(self, rate, ch):
        self.frames = []

    async def capture_frame(self, f):
        self.frames.append(f)


class FakePub:
    def __init__(self, sid, track=None, kind="audio"):
        self.sid, self.track, self.kind = sid, track, kind


class FakeLocal:
    def __init__(self):
        self.published, self.permissions, self.data = [], None, []

    async def publish_track(self, track, opts):
        self.published.append(track.name)
        return FakePub(f"TR_{track.name}")

    def set_track_subscription_permissions(self, *, allow_all_participants, participant_permissions=None):
        self.permissions = (allow_all_participants, participant_permissions)

    async def publish_data(self, payload, *, reliable=True, destination_identities=(), topic=""):
        self.data.append((json.loads(payload), list(destination_identities), topic))


class FakeParticipant:
    def __init__(self, identity, attributes=None):
        self.identity, self.attributes = identity, attributes or {}
        self.track_publications = {"a": FakePub("TR_mic_" + identity, track=f"track-{identity}")}


class FakeRoom:
    name = "stt-call-1"

    def __init__(self, desk_attrs=None, desk="desk-u1"):
        self.local_participant = FakeLocal()
        self.remote_participants = {"caller": FakeParticipant("caller"), desk: FakeParticipant(desk, desk_attrs)}
        self.handlers = {}

    def on(self, ev, fn):
        self.handlers[ev] = fn


def fake_rtc():
    class Track:
        @staticmethod
        def create_audio_track(name, src):
            return types.SimpleNamespace(name=name, src=src)

    async def audio_stream(track, sample_rate, num_channels):
        for i in range(3):
            yield types.SimpleNamespace(frame=f"{track}:{i}")
        await asyncio.sleep(3600)

    return types.SimpleNamespace(
        AudioSource=FakeSource, LocalAudioTrack=Track, TrackPublishOptions=lambda source: None,
        TrackSource=types.SimpleNamespace(SOURCE_MICROPHONE=2), TrackKind=types.SimpleNamespace(KIND_AUDIO="audio"),
        AudioStream=audio_stream,
        ParticipantTrackPermission=lambda **kw: kw)


class FakeStream:
    """Says one finished sentence once it has heard some audio."""

    def __init__(self, text):
        self.text, self.frames, self.closed = text, [], False

    def push_frame(self, f):
        self.frames.append(f)

    def __aiter__(self):
        return self._events()

    async def _events(self):
        while len(self.frames) < 3:
            await asyncio.sleep(0.01)
        yield types.SimpleNamespace(type="interim_transcript", alternatives=[types.SimpleNamespace(text="Hol")])
        yield types.SimpleNamespace(type=types.SimpleNamespace(value="final_transcript"),
                                    alternatives=[types.SimpleNamespace(text=self.text)])
        await asyncio.sleep(3600)

    async def aclose(self):
        self.closed = True


class FakeTTS:
    def __init__(self, voice):
        self.voice, self.said = voice, []

    def synthesize(self, text):
        self.said.append(text)

        async def gen():
            yield types.SimpleNamespace(frame=f"voice:{text}")
        return gen()


class FakeApi:
    def __init__(self):
        self.calls = []
        self.room = self

    async def update_subscriptions(self, req):
        self.calls.append((req.identity, list(req.track_sids), req.subscribe))


def fake_lkapi():
    return types.SimpleNamespace(UpdateSubscriptionsRequest=lambda **kw: types.SimpleNamespace(**kw))


def build(desk_attrs=None, desk="desk-u1", api=None):
    room = FakeRoom(desk_attrs, desk)
    heard = {"es": "Hola, mi vuelo llega a las 8", "en": "Hi, what time does your flight land?"}
    lk = types.SimpleNamespace(rtc=fake_rtc(), api=fake_lkapi())
    streams, voices = {}, []

    def stt_factory(lang):
        streams[lang] = FakeStream(heard[lang])
        return types.SimpleNamespace(stream=lambda: streams[lang])

    def tts_factory(http, voice):
        v = FakeTTS(voice)
        voices.append(v)
        return v

    async def translate(text, dst):
        return f"[{dst}] {text}"

    with mock.patch.dict("sys.modules", {"livekit": lk}):
        it = T.Interpreter(room, "caller", desk, http=None, voice="v1", stt_factory=stt_factory,
                           tts_factory=tts_factory, translate=translate, api=api)
    return it, room, streams, voices, lk


async def settle(n=30):
    for _ in range(n):
        await asyncio.sleep(0.01)


class InterpreterTest(unittest.IsolatedAsyncioTestCase):
    async def test_each_side_hears_only_its_own_language(self):
        it, room, _, _, _ = build()
        stop = asyncio.Event()
        task = asyncio.create_task(it.run(stop))
        await settle(5)
        self.assertEqual(room.local_participant.published, [T.TRACK_TO_CALLER, T.TRACK_TO_DESK])
        allow_all, perms = room.local_participant.permissions
        self.assertFalse(allow_all)
        self.assertEqual({p["participant_identity"]: p["allowed_track_sids"] for p in perms},
                         {"caller": ["TR_translate-es"], "desk-u1": ["TR_translate-en"]})
        stop.set()
        await task

    async def test_off_by_default_nothing_is_translated(self):
        it, room, streams, voices, _ = build()
        stop = asyncio.Event()
        task = asyncio.create_task(it.run(stop))
        await settle()
        self.assertEqual(streams, {})
        self.assertEqual([v.said for v in voices], [[], []])
        stop.set()
        await task

    async def test_switch_on_at_answer_translates_both_ways_with_subtitles(self):
        it, room, streams, voices, _ = build({"stt_translate": "on"})
        stop = asyncio.Event()
        task = asyncio.create_task(it.run(stop))
        await settle()
        to_caller, to_desk = voices
        self.assertEqual(to_caller.said[0], T.HELLO_CALLER)            # the caller is told once
        self.assertEqual(to_desk.said[0], T.HELLO_DESK)
        self.assertIn("[es] Hi, what time does your flight land?", to_caller.said)
        self.assertEqual(to_desk.said[1:], ["[en] Hola, mi vuelo llega a las 8"])
        subs = {(d["who"], d["tr"]) for d, dest, topic in room.local_participant.data if topic == T.SUB_TOPIC and dest == ["desk-u1"]}
        self.assertEqual(subs, {("caller", "[en] Hola, mi vuelo llega a las 8"), ("desk", "[es] Hi, what time does your flight land?")})
        self.assertEqual(sorted(streams), ["en", "es"])
        stop.set()
        await task
        self.assertTrue(all(s.closed for s in streams.values()))

    async def test_switch_during_call_and_back_off(self):
        it, room, streams, voices, _ = build()
        stop = asyncio.Event()
        task = asyncio.create_task(it.run(stop))
        await settle(3)
        handler = room.handlers["participant_attributes_changed"]
        handler({"other": "x"}, room.remote_participants["caller"])          # not the desk's switch: ignored
        handler({"stt_translate": "on"}, room.remote_participants["caller"])  # the caller can't turn it on
        self.assertFalse(it.on)
        handler({"stt_translate": "on"}, room.remote_participants["desk-u1"])
        self.assertTrue(it.on)
        await settle()
        self.assertEqual(voices[1].said[1:], ["[en] Hola, mi vuelo llega a las 8"])
        handler({"stt_translate": "off"}, room.remote_participants["desk-u1"])
        self.assertFalse(it.on)
        await settle(3)
        self.assertTrue(all(s.closed for s in streams.values()))
        handler({"stt_translate": "on"}, room.remote_participants["desk-u1"])  # on again: no second hello
        await settle()
        self.assertEqual(voices[0].said.count(T.HELLO_CALLER), 1)
        stop.set()
        await task

    async def test_failed_translation_is_skipped_not_spoken(self):
        it, room, _, voices, _ = build({"stt_translate": "on"})

        async def broken(text, dst):
            return ""
        it.translate = broken
        stop = asyncio.Event()
        task = asyncio.create_task(it.run(stop))
        await settle()
        self.assertEqual(voices[1].said, [T.HELLO_DESK])
        self.assertEqual(voices[0].said, [T.HELLO_CALLER])
        self.assertTrue(any(d["tr"] == "(no se pudo traducir)" for d, _, _ in room.local_participant.data))
        stop.set()
        await task


class StayTest(unittest.IsolatedAsyncioTestCase):
    async def test_no_desk_just_waits(self):
        stop = asyncio.Event()
        stop.set()
        with mock.patch.object(T, "Interpreter") as I:
            await T.stay_with_desk(FakeRoom(), "caller", None, None, "", stop)
        I.assert_not_called()

    async def test_a_broken_interpreter_never_ends_the_call(self):
        stop = asyncio.Event()

        class Boom:
            def __init__(self, *a, **k):
                pass

            async def run(self, stop):
                raise RuntimeError("no audio")
        with mock.patch.object(T, "Interpreter", Boom):
            task = asyncio.create_task(T.stay_with_desk(FakeRoom(), "caller", "desk-u1", None, "", stop))
            await settle(3)
            self.assertFalse(task.done())        # still waiting for someone to hang up
            stop.set()
            await task


class PhoneDeskTest(unittest.IsolatedAsyncioTestCase):
    """The on-call person's WhatsApp: no screen and no way to choose what it hears."""

    async def run_phone(self, attrs, flip_off=False):
        api = FakeApi()
        it, room, _, voices, lk = build(attrs, desk="desk-wa-447700900123", api=api)
        stop = asyncio.Event()
        with mock.patch.dict("sys.modules", {"livekit": lk}):
            task = asyncio.create_task(it.run(stop))
            await settle()
            if flip_off:
                room.handlers["participant_attributes_changed"]({"stt_translate": "off"}, room.remote_participants["desk-wa-447700900123"])
                await settle(5)
            stop.set()
            await task
        return api, room, voices

    async def test_switched_on_when_rung_separates_them_and_translates(self):
        api, room, voices = await self.run_phone({"stt_translate": "on"})
        self.assertEqual(sorted(api.calls), [("caller", ["TR_mic_desk-wa-447700900123"], False),
                                             ("desk-wa-447700900123", ["TR_mic_caller"], False)])
        self.assertEqual(voices[1].said, [T.HELLO_DESK, "[en] Hola, mi vuelo llega a las 8"])
        self.assertEqual(room.local_participant.data, [])            # no screen: no subtitles

    async def test_off_leaves_them_talking_directly(self):
        api, _, voices = await self.run_phone({"stt_translate": "off"})
        self.assertEqual(api.calls, [])
        self.assertEqual([v.said for v in voices], [[], []])

    async def test_turning_off_reconnects_them(self):
        api, _, _ = await self.run_phone({"stt_translate": "on"}, flip_off=True)
        self.assertIn(("caller", ["TR_mic_desk-wa-447700900123"], True), api.calls)
        self.assertIn(("desk-wa-447700900123", ["TR_mic_caller"], True), api.calls)


class HelpersTest(unittest.IsolatedAsyncioTestCase):
    def test_wanted(self):
        self.assertTrue(T.wanted(types.SimpleNamespace(attributes={"stt_translate": "on"})))
        self.assertFalse(T.wanted(types.SimpleNamespace(attributes={"stt_translate": "off"})))
        self.assertFalse(T.wanted(types.SimpleNamespace(attributes=None)))

    def test_prompt_keeps_numbers_and_uses_vos(self):
        p = T.translate_prompt("es")
        self.assertIn("vos", p)
        for w in ("flight numbers", "booking references", "street"):
            self.assertIn(w, p)

    async def test_translate_without_key_returns_empty(self):
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": ""}):
            self.assertEqual(await T.translate_text(None, "hola", "en"), "")

    async def test_translate_reads_the_answer(self):
        class Resp:
            status = 200

            async def json(self, content_type=None):
                return {"choices": [{"message": {"content": ' "Hello, my flight lands at 8" '}}]}

            async def __aenter__(self):
                return self

            async def __aexit__(self, *a):
                return False

        sent = {}

        class Http:
            def post(self, url, json=None, headers=None, timeout=None):
                sent.update(url=url, body=json)
                return Resp()
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": "k"}):
            out = await T.translate_text(Http(), "Hola, mi vuelo llega a las 8", "en")
        self.assertEqual(out, "Hello, my flight lands at 8")
        self.assertTrue(sent["url"].endswith("/chat/completions"))
        self.assertEqual(sent["body"]["messages"][1]["content"], "Hola, mi vuelo llega a las 8")


if __name__ == "__main__":
    unittest.main()
