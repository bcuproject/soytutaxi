import json
import unittest

import soytutaxi_fish as f
import soytutaxi_voice_agent as v

ATTRS = {"bcu_assistant": "soytutaxi", "stt_engine": "fish", "stt_fish_agent": "abcdef0123456789abcd", "wa_call_id": "wacid.X",
         "stt_token": "t" * 43, "stt_api": "https://x/functions/v1/whatsapp/voice-tool"}


class FishSofia(unittest.TestCase):
    def test_selected_only_for_marked_calls_with_a_real_agent_id(self):
        self.assertTrue(f.selected(ATTRS))
        self.assertFalse(f.selected({**ATTRS, "stt_engine": ""}))
        self.assertFalse(f.selected({**ATTRS, "stt_fish_agent": "../x"}))
        self.assertFalse(f.selected({}))

    def test_prompt_uses_the_fish_tool_names_and_rules(self):
        facts = {"now": "x", "today": "y", "zones": [{"name": "Palermo"}], "rules": {}, "airports": [], "vehicles": []}
        p = f.fish_prompt(v.build_prompt(facts))
        for name in ("stt_get_quote", "stt_book_trip", "stt_my_bookings", "stt_cancel_booking", "stt_transfer_to_person", "_end_call"):
            self.assertIn(name, p)
        self.assertNotRegex(p, r"(?<!stt_)\bget_quote\b")
        self.assertIn("address_confirmed", p)

    def test_session_carries_token_as_variables_and_overrides_prompt_and_greeting(self):
        b = f.session_body(ATTRS, "PROMPT get_quote", "¡Hola!")
        self.assertEqual(b["agent_id"], ATTRS["stt_fish_agent"])
        self.assertEqual(b["dynamic_variables"], {"call_id": "wacid.X", "stt_token": ATTRS["stt_token"]})
        self.assertIn("stt_get_quote", b["overrides"]["system_prompt"])
        self.assertEqual(b["overrides"]["first_message"], "¡Hola!")
        json.dumps(b)

    def test_transcript_from_session_items(self):
        s = {"items": [{"type": "message", "role": "assistant", "content": "Hola"}, {"type": "tool_call"},
                       {"type": "message", "role": "user", "content": "Quiero ir a Ezeiza"}]}
        self.assertEqual(f.transcript_lines(s), "Sofía: Hola\nCliente: Quiero ir a Ezeiza")

    def test_headroom_halves_samples(self):
        import array
        self.assertEqual(array.array("h", f.with_headroom(array.array("h", [1000, -2000]).tobytes())).tolist(), [500, -1000])

    def test_main_module_loads_the_fish_engine(self):
        self.assertIs(v.fish_engine, f)


class Timing(unittest.TestCase):
    def test_turn_timing_summarises_fishs_per_turn_delays(self):
        session = {"turns": [
            {"turn_id": 1, "latency_summary": {"eou_ms": 300, "llm_ms": 600, "tts_ms": 200, "voice_to_voice_ms": 1100}},
            {"turn_id": 2, "latency_summary": {"eou_ms": 500, "llm_ms": 1400, "tts_ms": 260, "voice_to_voice_ms": 2200}},
            {"turn_id": 3, "latency_summary": {"eou_ms": None, "llm_ms": 700, "tts_ms": None, "voice_to_voice_ms": 1300}}],
            "items": [{"type": "tool_result", "latency_ms": 900}, {"type": "message"}]}
        line = f.turn_timing(session)
        self.assertTrue(line.startswith("turns=3 "))
        self.assertIn("v2v median=1300ms max=2200ms", line)
        self.assertIn("eou median=400ms max=500ms", line)
        self.assertIn("llm median=700ms max=1400ms", line)
        self.assertIn("tools median=900ms max=900ms n=1", line)

    def test_no_turns_no_line(self):
        self.assertEqual(f.turn_timing({}), "")
        self.assertEqual(f.turn_timing({"turns": None, "items": []}), "")


if __name__ == "__main__":
    unittest.main()