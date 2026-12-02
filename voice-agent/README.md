# SoyTuTaxi voice bot on the BCU LiveKit server

Files:
- `soytutaxi_voice_agent.py`: the assistant. Copy it to `/opt/bcu-livekit/` next to `agent.py`.
- `test_soytutaxi_voice_agent.py`: tests (`/opt/bcu-livekit/.venv/bin/python -m unittest test_soytutaxi_voice_agent`).

Hook in `/opt/bcu-livekit/agent.py`, inside `entrypoint`, right after the `call attrs` log line and before
`selected_assistant(...)`. It is guarded, so a problem in this module can never stop the other lines:

```python
    # BEGIN soytutaxi voice bot (bcu_assistant=soytutaxi only)
    try:
        from soytutaxi_voice_agent import selected as stt_selected, run_call as stt_call
    except Exception as exc:  # noqa: BLE001
        stt_selected = None
        log.warning("soytutaxi module unavailable (%s)", type(exc).__name__)
    if stt_selected and stt_selected(caller.attributes):
        try:
            await stt_call(ctx, caller)
        except Exception as exc:  # noqa: BLE001
            log.warning("soytutaxi voice stopped (%s: %s)", type(exc).__name__, exc)
        try:
            await ctx.api.room.delete_room(api.DeleteRoomRequest(room=ctx.room.name))
        except Exception as exc:  # noqa: BLE001
            log.warning("soytutaxi room cleanup (%s)", type(exc).__name__)
        return
    # END soytutaxi voice bot.
```

Then restart `bcu-livekit.service` at a quiet moment (live calls on that service drop).

## Live transfer to the Central
`transfer_to_person` asks the Central for a person (`/whatsapp/voice-tool` action `transfer`). A desk agent who presses **Atender** gets a LiveKit
token for the same room (identity `desk-…`, from `/whatsapp/call-join`). When that participant joins, Sofía closes her session but the call stays up;
`run_call` returns when the caller or the agent leaves, and the hook then deletes the room (ending the WhatsApp call). If nobody joins within
`TRANSFER_WAIT_S` (45 s), Sofía apologises, the call is marked for a WhatsApp callback, and she carries on.
No change to the hook in `agent.py` is needed for this.

## Interpreter ("Traducir" switch on the Central)
`soytutaxi_translate.py` (copy it next to the other two files; tests: `python -m unittest test_soytutaxi_translate`).
After a hand-over to a person in the Central's browser, the agent stays in the room. While that person's switch is on
(their participant attribute `stt_translate=on`, set at **Atender** or flipped during the call), it transcribes each
side, translates it (OpenAI, `SOYTUTAXI_TRANSLATE_MODEL`, default gpt-4.1-mini) and speaks it with Fish: Spanish on
`translate-es`, which only the caller may hear, and English on `translate-en`, which only the person may hear, plus
subtitles on the data topic `stt-subtitles`. The browser sends its microphone only to the agent while the switch is
on. The on-call WhatsApp (`desk-wa-…`) gets the attribute when it is rung (the Central's setting "Traducir las
llamadas que me pasan al WhatsApp"); a phone can't choose what it hears, so while translating the agent unsubscribes
the caller and the phone from each other's tracks (RoomService.UpdateSubscriptions) and the phone also hears a short
"Translation is on" line. Optional `SOYTUTAXI_TRANSLATE_EN_VOICE`: another Fish voice for the English side. If the
module is missing or fails, the call simply carries on without translation.
