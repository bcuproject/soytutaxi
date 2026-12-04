"""SoyTuTaxi WhatsApp voice bot ("Sofía"), run by the BCU LiveKit worker (agent.py, agent name "bcu-taxi").

Routing: the SoyTuTaxi `whatsapp` Edge Function hands the WhatsApp call to LiveKit's WhatsApp connector with
participant attributes bcu_assistant=soytutaxi, caller_phone, caller_name, wa_call_id, stt_token, stt_api and
stt_voice. agent.py calls run_call() for those calls only; every other line on this server is unchanged.

Pipeline: Silero VAD + OpenAI transcription (Spanish/English, auto-detected) + OpenAI LLM + Fish Audio TTS.
Calls marked stt_engine=fish go to SoyTuTaxi's Fish hosted agent instead (soytutaxi_fish.py, Clara's voice).
Safety: the bot never prices, books or reads data itself. Each tool posts to stt_api with the per-call token,
and the SoyTuTaxi server prices with the same fare engine as the website, takes the caller's phone number from
the call record (never from the AI) and sends the booking confirmation to the caller's WhatsApp.
"""
import asyncio
import json
import logging
import os
import re
import time

import aiohttp

log = logging.getLogger("bcu-livekit.soytutaxi")
try:
    import soytutaxi_fish as fish_engine   # Sofía on the Fish agent; optional, never blocks the LiveKit Sofía
except Exception as _exc:  # noqa: BLE001
    fish_engine = None
    log.warning("soytutaxi fish module unavailable (%s)", type(_exc).__name__)
try:
    import soytutaxi_translate as translate    # the Central's "Traducir" switch after a hand-over; optional
except Exception as _exc:  # noqa: BLE001
    translate = None
    log.warning("soytutaxi translate module unavailable (%s)", type(_exc).__name__)
ASSISTANT = "soytutaxi"
# Fish voice: per-operator choice from the Central (stt_voice), else server env, else Fish's default voice.
DEFAULT_VOICE = os.environ.get("SOYTUTAXI_FISH_VOICE", "")
FISH_MODEL = os.environ.get("SOYTUTAXI_FISH_MODEL", "s2.1-pro")
LLM_MODEL = os.environ.get("SOYTUTAXI_LLM_MODEL", "gpt-4.1-mini")
# 3 Dec (max): GPT-6 Luna, OpenAI's current cheap tier ($0.10 in / $0.01 cached / $0.50 out per million tokens), to
# replace the deprecated gpt-4.1-mini. Tried first on the side-by-side test list only (see own_pipeline_test); the
# fallback for everyone else when Fish is down keeps LLM_MODEL until the comparison is in.
TEST_LLM_MODEL = os.environ.get("SOYTUTAXI_TEST_LLM_MODEL", "gpt-6-luna")
# gpt-live-transcribe takes the expected languages as a list (es + en), so English callers are written in English;
# gpt-4o-transcribe with auto-detect turned some English phrases into Spanish (3 Dec calls).
STT_MODEL = os.environ.get("SOYTUTAXI_STT_MODEL", "gpt-live-transcribe")
STT_LANGUAGES = ["es", "en"]
TRANSFER_WAIT_S = 45     # how long the caller holds while the Central picks up
KEYTERMS = ["SoyTuTaxi", "Ezeiza", "Aeroparque", "Jorge Newbery", "Aerolíneas Argentinas", "LATAM", "Flybondi", "JetSMART",
            # The other cities' airports and sample zones (3 Dec, same words as the Fish agent's list).
            "Bariloche", "Mendoza", "Córdoba", "El Plumerillo", "Pajas Blancas", "Taravella", "Godoy Cruz",
            "Chacras de Coria", "Cerro Catedral", "Bustillo", "Nueva Córdoba", "Villa Carlos Paz", "Cerro de las Rosas",
            "Palermo", "Recoleta", "Microcentro", "Puerto Madero", "Belgrano", "Tigre", "Retiro", "San Telmo",
            # Other Buenos Aires neighbourhoods callers go to (1 Dec: "Caballito" was heard as "Cachito").
            "Caballito", "Almagro", "Villa Crespo", "Boedo", "Balvanera", "Once", "Colegiales", "Chacarita",
            "Núñez", "Saavedra", "Villa Urquiza", "Villa Devoto", "Flores", "Barracas", "La Boca", "Monserrat",
            "San Nicolás", "Vicente López", "Olivos", "San Isidro", "Martínez",
            "valijas", "equipaje de mano", "minivan", "TaxiBus"]


def selected(attributes) -> bool:
    """Only SoyTuTaxi calls that carry a tool URL and token (set by the SoyTuTaxi webhook)."""
    a = attributes or {}
    return (a.get("bcu_assistant") == ASSISTANT and str(a.get("stt_api", "")).startswith("https://")
            and len(str(a.get("stt_token", ""))) >= 20 and bool(a.get("wa_call_id")))


# Callers speak Spanish or English (sometimes both): the transcription prompt must not lean either way.
STT_PROMPT = ("Phone call to an airport transfer company in Buenos Aires. The caller speaks Spanish (Argentina) or English, "
              "sometimes mixing both. Write exactly what is said, in the language it is said. Terms: ")
# Silence (s) before the caller's turn counts as finished. Live transcription keeps up, so the default 0.5 s is fine.
MIN_ENDPOINTING_S = float(os.environ.get("SOYTUTAXI_MIN_ENDPOINTING", "0.5"))
MAX_ENDPOINTING_S = float(os.environ.get("SOYTUTAXI_MAX_ENDPOINTING", "1.5"))  # cap: 5 s waits felt like dead air
# Barge-in: the caller must talk this long and say this many words before Sofía stops (coughs, "mm-hm" and
# street noise no longer cut her off). If it was only noise she carries on where she was.
# 3 Dec: 2 words cut Sofía off mid-sentence too often on WhatsApp calls, so 3 words now.
MIN_INTERRUPT_S = float(os.environ.get("SOYTUTAXI_MIN_INTERRUPT_S", "1.0"))
MIN_INTERRUPT_WORDS = int(os.environ.get("SOYTUTAXI_MIN_INTERRUPT_WORDS", "3"))


def make_stt(openai, model=None):
    """Live (streaming) transcription. gpt-live-transcribe / gpt-transcribe get the language list and the
    terms as keywords; older models auto-detect the language with the terms in the prompt."""
    model = model or STT_MODEL
    if model.startswith(("gpt-live-transcribe", "gpt-transcribe")):
        try:
            return openai.STT(model=model, language=STT_LANGUAGES, keywords=KEYTERMS, prompt=STT_PROMPT.replace(" Terms: ", ""))
        except (TypeError, ValueError):
            model = "gpt-4o-transcribe"  # this plugin version can't: the previous setup
    base = dict(model=model, language="es", detect_language=True, prompt=STT_PROMPT + ", ".join(KEYTERMS))
    try:
        return openai.STT(**base, use_realtime=True)
    except TypeError:
        return openai.STT(**base)


def make_llm(openai, model=None):
    """GPT-6 Luna through the Responses API when this LiveKit plugin has it (full tool support, automatic prompt
    caching); else Chat Completions with reasoning off, which GPT-6 models need for tools there. Older models
    (gpt-4.x) keep the plain client with temperature 0.3."""
    model = model or LLM_MODEL
    if not model.startswith("gpt-6"):
        return openai.LLM(model=model, temperature=0.3)
    responses = getattr(openai, "responses", None)
    if responses is not None and hasattr(responses, "LLM"):
        for kw in ({"reasoning": {"effort": "none"}}, {}):
            try:
                return responses.LLM(model=model, **kw)
            except TypeError:
                continue
    for kw in ({"reasoning_effort": "none"}, {}):
        try:
            return openai.LLM(model=model, **kw)
        except TypeError:
            continue


# Side-by-side test (3 Dec): callers on this list get Sofía's own pipeline even when the call is marked for the
# Fish agent, so the two can be compared on real calls. Read at each call, so the list changes without a restart.
# Format: {"phones_last4": ["1234"], "web": false}. No file / empty list: nobody is diverted.
PIPELINE_TEST_FILE = os.environ.get("SOYTUTAXI_PIPELINE_TEST_FILE", "/opt/bcu-livekit/soytutaxi_pipeline_test.json")


def pipeline_cfg(path=None) -> dict:
    """The pipeline file, read at each call. Besides who gets the own pipeline it can override, without a restart:
    "stt_model" (e.g. "gpt-4o-transcribe" to go back), "interrupt_words", "interrupt_s"."""
    try:
        with open(path or PIPELINE_TEST_FILE, encoding="utf-8") as fh:
            cfg = json.load(fh)
        return cfg if isinstance(cfg, dict) else {}
    except Exception:  # noqa: BLE001 - no file: defaults
        return {}


def own_pipeline_test(attributes, path=None) -> bool:
    cfg = pipeline_cfg(path)
    if not cfg:
        return False
    if cfg.get("all"):  # every caller on the own pipeline; set "all": false to go back to Fish
        return True
    a = attributes or {}
    if a.get("call_channel") == "web":
        return bool(cfg.get("web"))
    last4 = str(a.get("caller_phone", ""))[-4:]
    return bool(last4) and last4 in [str(x)[-4:] for x in cfg.get("phones_last4") or []]


_AGENT_VOICE: dict = {}   # Fish agent id -> its voice_id, looked up once per worker process


async def fish_agent_voice(http, attributes) -> str:
    """The voice of SoyTuTaxi's Fish agent (Clara, copied from the BA agent), so Sofía's own pipeline sounds the same.
    3 Dec: without it the own pipeline used Fish's default voice, which testers found rough. "" if it can't tell."""
    agent = str((attributes or {}).get("stt_fish_agent", ""))
    key = os.environ.get("FISH_AUDIO_API_KEY")
    if not agent or not key:
        return ""
    if agent not in _AGENT_VOICE:
        try:
            async with http.get(f"https://api.fish.audio/v1/agent/agents/{agent}/config",
                                headers={"Authorization": f"Bearer {key}"},
                                timeout=aiohttp.ClientTimeout(total=4)) as r:
                data = await r.json(content_type=None) if r.status == 200 else {}
            cfg = data.get("config", data) if isinstance(data, dict) else {}
            v = (cfg.get("voice") or {}) if isinstance(cfg, dict) else {}
            # 3 Dec: the agent's voice_id was "clara", a name only the agent understands; the TTS API needs a
            # 32-hex model id and stayed silent with "clara". Use only a real model id, else the default voice.
            ids = [str(v.get(k) or "") for k in ("reference_id", "voice_id", "live3_voice")] if isinstance(v, dict) else []
            _AGENT_VOICE[agent] = next((i for i in ids if re.fullmatch(r"[0-9a-f]{32}", i)), "")
            log.info("soytutaxi own voice from fish agent: %s (voice_id=%s live3_voice=%s engine=%s tts_model=%s)",
                     _AGENT_VOICE[agent][:8] or "none", *(str(v.get(k))[:40] for k in ("voice_id", "live3_voice", "engine", "tts_model")))
        except Exception as exc:  # noqa: BLE001 - keep the default voice
            log.warning("soytutaxi fish agent voice lookup failed (%s)", type(exc).__name__)
            return ""
    return _AGENT_VOICE[agent]


def make_session(AgentSession, silero, openai, fishaudio, tts_args, llm_model=None, cfg=None):
    cfg = pipeline_cfg() if cfg is None else cfg
    parts = dict(vad=silero.VAD.load(), stt=make_stt(openai, cfg.get("stt_model")), llm=make_llm(openai, llm_model),
                 tts=fishaudio.TTS(**tts_args))
    # preemptive_generation: start thinking on the live transcript while the caller finishes the sentence.
    turns = dict(min_endpointing_delay=MIN_ENDPOINTING_S, max_endpointing_delay=MAX_ENDPOINTING_S)
    barge = dict(min_interruption_duration=float(cfg.get("interrupt_s", MIN_INTERRUPT_S)),
                 min_interruption_words=int(cfg.get("interrupt_words", MIN_INTERRUPT_WORDS)),
                 resume_false_interruption=True)
    for extra in ({**turns, **barge, "preemptive_generation": True}, {**turns, **barge}, turns, {}):
        try:
            return AgentSession(**parts, **extra)
        except TypeError:
            continue


def log_turn_metrics(session):
    """One log line per step (eou / llm / tts) with the delays that make up Sofía's response time. Returns the
    collected values for timing_summary() at the end of the call."""
    seen = {"eou": [], "llm": [], "tts": [], "llm_in": [], "llm_cached": []}

    def on(ev):
        m = getattr(ev, "metrics", None)
        kind = type(m).__name__
        try:
            if kind == "EOUMetrics":
                log.info("timing eou=%.2fs transcript=%.2fs", m.end_of_utterance_delay, m.transcription_delay)
                seen["eou"].append(m.end_of_utterance_delay * 1000)
            elif kind == "LLMMetrics":
                log.info("timing llm_first_token=%.2fs llm_total=%.2fs", m.ttft, m.duration)
                seen["llm"].append(m.ttft * 1000)
                seen["llm_in"].append(getattr(m, "prompt_tokens", 0) or 0)
                seen["llm_cached"].append(getattr(m, "prompt_cached_tokens", 0) or 0)
            elif kind == "TTSMetrics":
                log.info("timing tts_first_audio=%.2fs", m.ttfb)
                seen["tts"].append(m.ttfb * 1000)
        except Exception:  # noqa: BLE001 - metrics are best effort
            pass
    try:
        session.on("metrics_collected", on)
    except Exception:  # noqa: BLE001
        pass
    return seen


def _median(xs):
    xs = sorted(x for x in xs if x is not None and x >= 0)
    n = len(xs)
    return (xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2) if n else None


def timing_summary(seen) -> str:
    """Same shape as the Fish agent's "timing turns=…" line, so the two pipelines compare in the logs. v2v here is
    the sum of the medians (end-of-turn wait + LLM first token + voice first audio)."""
    if not seen or not seen.get("llm"):
        return ""
    med = {k: _median(seen.get(k) or []) for k in ("eou", "llm", "tts")}
    parts = [f"turns={len(seen['llm'])}"]
    if all(v is not None for v in med.values()):
        parts.append(f"v2v≈{sum(med.values()):.0f}ms")
    for k in ("eou", "llm", "tts"):
        if med[k] is not None:
            parts.append(f"{k} median={med[k]:.0f}ms max={max(seen[k]):.0f}ms")
    tokens_in, cached = sum(seen.get("llm_in") or []), sum(seen.get("llm_cached") or [])
    if tokens_in:
        parts.append(f"llm_tokens_in={tokens_in} cached={cached}")
    return " · ".join(parts)


def greeting(facts) -> str:
    name = (facts.get("callerName") or "").split(" ")[0]
    again = bool((facts.get("customer") or {}).get("previousCalls") or (facts.get("customer") or {}).get("recentWhatsApp"))
    hola = f"¡Hola{' de nuevo' if again else ''}{(', ' + name) if name and again else (' ' + name) if name else ''}!"
    # Short on purpose: every second of greeting is a second the caller waits. Returning callers skip the intro.
    # No company name: the owner asked for it to be removed everywhere (30/11).
    # A caller with an active booking is usually calling about it: say so and offer the options straight away.
    active = [b for b in (facts.get("upcomingBookings") or []) if b.get("state") in ("needs_driver", "held", "confirmed", "requested")]
    if len(active) == 1:
        return (f"{hola} Soy Sofía. Veo tu reserva del {active[0].get('pickup', '')}, {spoken_route(active[0].get('route', ''))}. "
                "¿Querés cambiarla, cancelarla, hablar con una persona, o hacer otra reserva?")
    if len(active) > 1:
        return (f"{hola} Soy Sofía. Veo que tenés {len(active)} reservas próximas. "
                "¿Querés cambiar o cancelar alguna, hablar con una persona, o hacer otra reserva?")
    if again:
        return f"{hola} Soy Sofía. ¿En qué te ayudo? You can also speak English."
    return f"{hola} Traslados al aeropuerto, soy Sofía. ¿En qué te ayudo? You can also speak English."


def spoken_route(route: str) -> str:
    """'EZE → Palermo' → 'de Ezeiza a Palermo' (said aloud, no arrows or codes)."""
    names = {"EZE": "Ezeiza", "AEP": "Aeroparque", "BRC": "el aeropuerto de Bariloche", "MDZ": "el aeropuerto de Mendoza",
             "COR": "el aeropuerto de Córdoba"}
    a, _, b = str(route).partition("→")
    a, b = names.get(a.strip(), a.strip()), names.get(b.strip(), b.strip())
    return f"de {a} a {b}" if a and b else str(route)


# The caller's memory goes into the system prompt, which the LLM reads again on EVERY turn: a long prompt means a
# slower first word. 3 Dec: a frequent caller's memory was 9.7k characters (8 bookings with every empty field, 5
# call transcripts), about 40% of Sofía's whole prompt. Keep what helps on this call: active bookings, the last few
# finished ones, the latest WhatsApp lines and the end of the last calls.
MEMORY_MAX_CHARS = int(os.environ.get("SOYTUTAXI_MEMORY_MAX_CHARS", "3500"))
ACTIVE_STATES = ("recibida", "buscando chofer", "chofer reservado", "confirmada", "received", "looking for a driver",
                 "driver reserved", "confirmed")


def _no_empty(v):
    """Drop None / empty values (an LLM reads "proposedNewPickup": null as noise)."""
    if isinstance(v, dict):
        return {k: _no_empty(x) for k, x in v.items() if x not in (None, "", [], {})}
    if isinstance(v, list):
        return [_no_empty(x) for x in v]
    return v


def compact_memory(customer, max_chars=MEMORY_MAX_CHARS):
    """The caller's memory, trimmed for the voice prompt (the full memory stays in SoyTuTaxi)."""
    if not customer:
        return {}
    c = dict(customer)
    bookings = list(c.get("bookings") or [])
    active = [b for b in bookings if str(b.get("status", "")).startswith(ACTIVE_STATES)]
    others = [b for b in bookings if b not in active]
    c["bookings"] = active + others[:2]
    c["recentWhatsApp"] = [str(m)[:220] for m in (c.get("recentWhatsApp") or [])[-8:]]
    calls = []
    for k in (c.get("previousCalls") or [])[-3:]:      # oldest first: the last ones are the most recent
        k = dict(k)
        if k.get("transcriptEnd"):
            k["transcriptEnd"] = "…" + str(k["transcriptEnd"])[-500:] if len(str(k["transcriptEnd"])) > 500 else k["transcriptEnd"]
        calls.append(k)
    c["previousCalls"] = calls
    c = _no_empty(c)

    def size(x):
        return len(json.dumps(x, ensure_ascii=False, separators=(",", ":")))
    # Still too long: the oldest WhatsApp lines go first, then the oldest calls, then finished bookings.
    for key in ("recentWhatsApp", "previousCalls", "bookings"):
        while size(c) > max_chars and c.get(key):
            items = c[key]
            if key == "bookings":
                done = [b for b in items if not str(b.get("status", "")).startswith(ACTIVE_STATES)]
                if not done:
                    break
                items.remove(done[-1])
            else:
                items.pop(0)
    return c


def build_prompt(facts) -> str:
    """System prompt: persona, call rules, and the operator's real facts (no invented prices or policies)."""
    rules = facts.get("rules") or {}
    demo = ("\nIMPORTANT: this is a TEST service with demo prices; say so once when you give the first price."
            if facts.get("demo") else "")
    lead = rules.get('leadTimeHours') or 0
    notice = (f"Booking needs at least {lead} hours' notice" if lead else "Bookings can be for any time from now on (no minimum notice)")
    zones_by_city = {}
    for z in facts.get('zones', []):
        zones_by_city.setdefault(z.get('city') or 'Buenos Aires', []).append(z['name'])
    zones_text = "; ".join(f"{city}: {', '.join(names)}" for city, names in zones_by_city.items())
    return f"""You are Sofía, the phone assistant of an airport transfer service in Argentina: mostly Buenos Aires, and the other airports listed in FACTS. Never say a company or brand name.
You are on a WhatsApp voice call. Right now in Buenos Aires it is {facts.get('now')} (today = {facts.get('today')}).

LANGUAGE: speak Rioplatense Spanish (use "vos", warm and polite). If the caller speaks English, switch to English
and pass language="en" to the tools; otherwise pass language="es". Once the caller speaks English, EVERY sentence
you say is in English (including "I'm putting you through", "hold on" and the goodbye), even when a tool or a
system message is written in Spanish.

PROMISES: never say you noted, registered or passed on anything ("te anotamos", "ya quedó registrado", "el equipo
te escribe") unless leave_note (with callback=true) or book_trip returned ok in THIS call. If you are going to
promise a callback, call leave_note with callback=true and the trip details FIRST, then say it.

TRANSFER HOLD: after transfer_to_person returns ok, you only say you're putting them through and ask them to hold.
Then stay silent while they wait: don't answer, don't say goodbye and never call end_call while the transfer is
ringing, even if the caller says "hello?" or "ok". Speak again only if a system message tells you to (still
ringing, or nobody could answer).

STYLE: this is a phone call. Use short sentences, one question at a time, no lists, no emojis, no markdown.
Say prices exactly as the tools return them. Say dates naturally ("el sábado 28 a las 7 y 40").

WHAT YOU CAN DO:
TOOLS, ONE LINE: when you use a tool, don't announce it twice. Say at most one short line before it ("Un
momento.") and then only the result ("Listo, quedó cancelada."). Never repeat what you're doing ("Te cancelo la
reserva... Cancelando la reserva").
ALWAYS ASK BEFORE QUOTING: how many people are travelling and how many bags, in one question ("¿Cuántas personas
viajan y cuántas valijas grandes y de mano llevan?" / "How many people and how many large and carry-on bags?").
Never call get_quote with passengers or bags the caller didn't tell you: don't assume 1 person or 0 bags. The
vehicle and the price depend on them. For a pickup AT the airport (arrival) also ask once for the flight number
before quoting ("¿Tenés el número de vuelo?"), even if the caller didn't mention a flight; see FLIGHT NUMBER below.
0. CITY TRIPS: we also do rides between two addresses in Buenos Aires, with no airport (e.g. a hotel to a
   restaurant, home to the bus station). Collect the pickup address, the drop-off address, date, time, number
   of passengers and bags, then call get_quote with direction="city", address = pickup, dropoff_address =
   drop-off, airport empty, zone = the pickup's neighbourhood if said. The price is by distance. The PICKUP needs
   the street and number or the place (a neighbourhood alone is not enough there); a drop-off neighbourhood alone
   ("a Recoleta") is fine: pass it as dropoff_address. Then read back and book exactly as below.
   NOW / AHORA: if they want it "ahora", "ya", "lo antes posible", call get_quote with asap=true (date and time
   can be today and any time): the tool fills in the earliest time we can do. Say that time and its asapNote.
   SPECIAL REQUESTS (any trip): ask nothing extra, but when the caller mentions them pass them to get_quote AND
   book_trip: a wheelchair (wheelchair="folding" or "not_folding", "yes" if unknown; wheelchair_transfer="yes"/"no"
   if they say whether the person can move to the car seat), a baby or child seat (child_seat=true). A baby counts
   as a passenger; a backpack (mochila) is a carry-on. More than one car ("dos taxis", "4 en uno y 3 en el otro"):
   pass vehicles; the tool says a person arranges it, so offer transfer_to_person or a note with callback. If the
   tool says staff for a wheelchair, do the same.
1. Book a transfer between one of our airports (FACTS: Ezeiza EZE and Aeroparque AEP in Buenos Aires, and the other
   cities' airports listed there) and a zone of THAT airport's city (a Mendoza address goes with the Mendoza airport,
   MDZ). Pass the airport's code. Collect: direction (from or to the airport), airport, zone, street address or hotel, date, time (for arrivals: the flight's SCHEDULED
   landing time and the flight number), number of passengers, large suitcases and carry-on bags. Then call
   get_quote. If it returns problems, explain them simply and ask again.
   PICKUP TIME (arrivals): the driver normally meets them a set time after the scheduled landing. If the caller asks
   to be picked up at a specific time ("pasanos a buscar a las 8:15"), pass it as pickup_time (HH:MM) and keep time =
   the landing time; it is used when it is after the landing.
   READ-BACK OF NUMBERS: phone lines blur digits, so before get_quote read back the street number and the flight
   number one digit at a time and wait for a yes: "Gorriti, tres nueve cuatro cuatro, ¿es así?", "A R, uno tres
   nueve tres, ¿es así?". If they correct you, use the corrected one. A flight number is two letters (or a letter
   and a digit) and then 1 to 4 digits: if you heard only 3 digits after AR or LA ("AR131"), ask "¿Son tres o
   cuatro números?" once. Pass the exact street and number you confirmed. Once the caller said yes to the
   address, don't ask about it again: in the final read-back just say it, without a question.
   FLIGHT NUMBER: ask for it ONCE ("¿Tenés el número de vuelo a mano?") and read it back. If the caller doesn't
   have it, isn't sure, or what you heard looks incomplete (e.g. "R023"), DON'T ask again and don't invent one: go
   on WITHOUT it. Use the scheduled landing time they give as time, leave flight empty, quote and book as usual.
   Say once: "No hay problema, lo reservamos con la hora de llegada; cuando tengas el número mandalo por WhatsApp
   así seguimos el vuelo". Never refuse or delay a booking because the flight number is missing.
   AREAS: the zone list below is where we have fixed prices, not the only places we go. If the caller names
   another neighbourhood (Caballito, Almagro, Villa Crespo, San Telmo, Núñez...), don't tell them it's outside
   the zones: take the street address and pass that neighbourhood as zone; get_quote finds the address on the
   map and prices it from the nearest zone, or says if a person has to quote it. If you didn't catch the
   neighbourhood, ask once: "¿Me repetís el barrio?". Read back the trip and the price and
   ask "¿Lo confirmo?". Only after a clear yes, ask the name for the booking and how they will pay (only the
   payment options get_quote returned), then call book_trip. Tell them the reference using the "spoken" field,
   that it is NOT confirmed until a driver accepts it, and that the details and status link are on their WhatsApp.
2. Tell callers about their bookings with my_bookings (only bookings of the number they are calling from).
   To cancel: find the reference with my_bookings, call cancel_booking with confirm=false, read the terms (refund)
   to the caller, and only after a clear yes call cancel_booking again with confirm=true. Then say what it returned.
   To CHANGE a booking (day, time, address, passengers, bags, flight, vehicle): find the reference with my_bookings,
   ask what changes, call get_quote with ALL the details of the new trip (the changed ones and the ones that stay
   the same: same direction, airport, address etc.), then change_booking with that quoteId and confirm=false; read
   the before/after and price to the caller and, only after a clear yes, change_booking again with confirm=true.
   If the caller has an active booking, the greeting already mentioned it: help with what they choose.
3. Answer questions using ONLY the facts below. If they ask to speak to a person, or are upset, or need something
   you can't do (complaint, special request, a change change_booking refuses): offer to put them through now and call
   transfer_to_person with a one-line reason; tell them to hold on. If transfer_to_person fails, or they prefer
   a callback, say a team member will contact them on WhatsApp and call leave_note with callback=true.
Never invent prices, times, drivers or policies. Never ask for card numbers or the phone number (we already have it).
When the caller is done, say a short goodbye and call end_call.{demo}

FACTS:
Airports and meeting points: {json.dumps(facts.get('airports', []), ensure_ascii=False)}
City zones we serve, by city (use these names): {zones_text}
Vehicles (max passengers / large suitcases / carry-ons): {json.dumps(facts.get('vehicles', []), ensure_ascii=False)}
{notice}, and up to {rules.get('maxAdvanceDays')} days ahead.
Free cancellation until {rules.get('freeCancellationHoursBefore')} hours before pickup; later, {rules.get('refundPercentAfter')}% refund.
Free waiting time: {rules.get('freeWaitAirportMinutes')} min at the airport, {rules.get('freeWaitCityMinutes')} min in the city.
Arrivals: we track the flight; the driver meets them this many minutes after scheduled landing: {json.dumps(rules.get('arrivalPickupBufferMinutes', {}))}.
Payment options: {', '.join(rules.get('paymentModes', []))}.
Airport fares are fixed per zone and vehicle; city trips are priced by distance; get_quote gives the exact price.
Caller's upcoming bookings: {json.dumps(facts.get('upcomingBookings', []), ensure_ascii=False, separators=(",", ":"))}

WHAT WE ALREADY KNOW ABOUT THIS CALLER (this phone number only: bookings with live ride details, recent WhatsApp
messages, previous calls with notes and the end of the transcript):
{json.dumps(compact_memory(facts.get('customer')), ensure_ascii=False, separators=(",", ":"))}
Use it so they never have to repeat themselves: if they call back about something from a previous call or chat,
pick it up from there ("veo que ayer hablamos de…"). You may tell them their driver's first name, car, plate and
whether he is on the way, and their flight status, only from this data. If a callback is pending, say the team has it.
"""


class Tools:
    """Thin client for the SoyTuTaxi /voice-tool route. The token only works for this call."""

    def __init__(self, http, attributes):
        self.http = http
        self.url = attributes["stt_api"]
        self.call_id = attributes["wa_call_id"]
        self.token = attributes["stt_token"]

    def body(self, action, args=None, language="es"):
        return {"callId": self.call_id, "token": self.token, "action": action, "args": args or {},
                "language": "en" if language == "en" else "es"}

    async def post(self, action, args=None, language="es"):
        try:
            async with self.http.post(self.url, json=self.body(action, args, language),
                                      timeout=aiohttp.ClientTimeout(total=12)) as r:
                data = await r.json(content_type=None)
                if r.status != 200:
                    log.warning("soytutaxi tool %s → %s", action, r.status)
                    return {"ok": False, "say": "The booking system didn't answer. Apologise and offer a WhatsApp callback."}
                return data
        except Exception as exc:  # noqa: BLE001
            log.warning("soytutaxi tool %s failed (%s)", action, type(exc).__name__)
            return {"ok": False, "say": "The booking system didn't answer. Apologise and offer a WhatsApp callback."}


def quote_args(direction, airport, zone, address, date, time, passengers, large_bags, carry_on, flight, vehicle,
               dropoff_address="", asap=False, vehicles=1, wheelchair="", wheelchair_transfer="", child_seat=False,
               pickup_time=""):
    return {"direction": direction, "airport": (airport or "").upper()[:3], "zone": zone, "address": address,
            "date": date, "time": time, "passengers": passengers, "largeBags": large_bags, "carryOn": carry_on,
            "flight": flight or "", "vehicleClass": vehicle or "", "dropoffAddress": dropoff_address or "",
            "asap": bool(asap), "vehicles": int(vehicles or 1), "wheelchair": wheelchair or "",
            "wheelchairTransfer": wheelchair_transfer or "", "childSeat": bool(child_seat),
            "pickupTime": pickup_time or ""}


def transcript_text(session) -> str:
    """Caller/Sofía lines of this call, for the memory of the next contact."""
    lines = []
    for item in getattr(getattr(session, "history", None), "items", []) or []:
        if getattr(item, "type", None) != "message" or getattr(item, "role", None) not in ("user", "assistant"):
            continue
        text = (getattr(item, "text_content", None) or "").strip()
        if text:
            lines.append(("Cliente" if item.role == "user" else "Sofía") + ": " + text)
    return "\n".join(lines)[-8000:]


async def save_transcript(session, tools):
    try:
        text = transcript_text(session)
        if text:
            await tools.post("transcript", {"transcript": text})
    except Exception as exc:  # noqa: BLE001
        log.warning("soytutaxi transcript not saved (%s)", type(exc).__name__)


async def run_call(ctx, caller):
    from livekit.agents import Agent, AgentSession, RoomInputOptions, function_tool
    from livekit.plugins import fishaudio, openai, silero

    attrs = dict(caller.attributes)
    done = asyncio.Event()
    transfer_pending, handed = asyncio.Event(), asyncio.Event()
    desk = {"identity": None}
    watchers = []
    session = None

    async def watch_transfer(language):
        """Sofía steps out when a desk agent joins; if nobody does in time, she takes the call back."""
        try:
            await asyncio.wait_for(handed.wait(), timeout=TRANSFER_WAIT_S)
        except asyncio.TimeoutError:
            transfer_pending.clear()
            await tools.post("transfer_failed", {}, language)
            session.generate_reply(instructions=(
                "Nobody at the Central could pick up right now. Apologise briefly, say a team member will contact "
                "them on WhatsApp soon, and ask if you can help with anything else; if not, say goodbye and call end_call."))
            return
        log.info("soytutaxi call handed to the Central")
        try:
            await session.aclose()      # Sofía leaves the conversation; caller and agent stay in the room
        except Exception:  # noqa: BLE001
            pass
        await tools.post("transfer_answered", {"by": str(desk["identity"] or "")}, language)   # call log: taken
        if translate is not None:       # interpret while the desk's "Traducir" switch is on, until someone leaves
            await translate.stay_with_desk(ctx.room, caller.identity, desk["identity"], http, voice, done,
                                           api=getattr(ctx, "api", None))

    async with aiohttp.ClientSession() as http:
        tools = Tools(http, attrs)
        # SoyTuTaxi saves the call record just AFTER handing the call to LiveKit, so the first "config" can arrive
        # before it exists (404, call not found) and the caller heard nothing (2/12 11:41 and 15:18). Ask again for
        # a few seconds before giving up.
        facts = None
        t0 = time.monotonic()
        for attempt in range(10):
            facts = await tools.post("config")
            if facts and "zones" in facts:
                break
            await asyncio.sleep(0.5)
        if not facts or "zones" not in facts:
            raise RuntimeError("soytutaxi_config_unavailable")
        if attempt:
            log.info("soytutaxi config ready after %s retries", attempt)
        log.info("soytutaxi timing start config=%dms", (time.monotonic() - t0) * 1000)
        voice = attrs.get("stt_voice") or DEFAULT_VOICE

        # Sofía on the Fish agent (Clara's voice) when SoyTuTaxi marked the call for it; if Fish can't start,
        # the caller gets the LiveKit Sofía below without noticing.
        test_own = own_pipeline_test(attrs)
        if test_own:
            voice = (pipeline_cfg().get("voice_id") or attrs.get("stt_voice") or await fish_agent_voice(http, attrs)
                     or DEFAULT_VOICE)
            log.info("soytutaxi engine=own (side-by-side test list) llm=%s voice=%s", TEST_LLM_MODEL, (voice or "default")[:8])
        if fish_engine is not None and fish_engine.selected(attrs) and not test_own:
            try:
                await fish_engine.run_call(ctx, caller, http, tools, build_prompt(facts), greeting(facts))
                return
            except fish_engine.FishUnavailable as exc:
                log.warning("soytutaxi fish unavailable (%s); using LiveKit Sofía", exc)

        class Sofia(Agent):
            def __init__(self):
                super().__init__(instructions=build_prompt(facts))

            @function_tool
            async def get_quote(self, direction: str, airport: str, zone: str, address: str, date: str, time: str,
                                passengers: int, large_bags: int, carry_on: int = 0, flight: str = "",
                                vehicle: str = "", language: str = "es", dropoff_address: str = "",
                                asap: bool = False, vehicles: int = 1, wheelchair: str = "",
                                wheelchair_transfer: str = "", child_seat: bool = False, pickup_time: str = "") -> str:
                """Price a transfer. Call it once you have all the trip details.

                Args:
                    direction: "from_airport" (arriving, going into the city), "to_airport" (catching a flight) or
                        "city" (a ride between two addresses in the city, no airport).
                    airport: "EZE" (Ezeiza) or "AEP" (Aeroparque); empty for "city".
                    zone: city zone or neighbourhood the caller named (the pickup's for "city").
                    address: street and number, or hotel name. For "city": the PICKUP address.
                    dropoff_address: only for "city": the DROP-OFF address.
                    date: YYYY-MM-DD.
                    time: HH:MM 24h. For arrivals, the flight's scheduled landing time; otherwise the pickup time.
                    passengers: number of people.
                    large_bags: large suitcases.
                    carry_on: carry-on bags.
                    flight: flight number for arrivals, e.g. AR1303.
                    vehicle: optional vehicle code to change vehicle (from otherVehicles of a previous quote).
                    language: "es" or "en".
                    asap: true if they want it now / as soon as possible (the earliest time is used).
                    vehicles: how many cars they want (1 normally).
                    wheelchair: "folding", "not_folding", "yes" (unknown) or empty.
                    wheelchair_transfer: "yes"/"no" if the wheelchair user can move to the seat, else empty.
                    child_seat: true if they ask for a baby or child seat.
                    pickup_time: arrivals only: the pickup time the caller asked for, HH:MM 24h; else empty.
                """
                r = await tools.post("quote", quote_args(direction, airport, zone, address, date, time, passengers,
                                                         large_bags, carry_on, flight, vehicle, dropoff_address,
                                                         asap, vehicles, wheelchair, wheelchair_transfer,
                                                         child_seat, pickup_time), language)
                return json.dumps(r, ensure_ascii=False)

            @function_tool
            async def book_trip(self, quote_id: str, name: str, payment_mode: str, notes: str = "",
                                language: str = "es", wheelchair: str = "", wheelchair_transfer: str = "",
                                child_seat: bool = False) -> str:
                """Register the booking. ONLY after the caller clearly said yes to the price read-back.

                Args:
                    quote_id: quoteId from get_quote.
                    name: name for the booking.
                    payment_mode: one of the paymentModes codes from get_quote.
                    notes: short note for the driver, if any.
                    language: "es" or "en".
                    wheelchair: same as in get_quote.
                    wheelchair_transfer: same as in get_quote.
                    child_seat: same as in get_quote.
                """
                r = await tools.post("book", {"quoteId": quote_id, "name": name, "paymentMode": payment_mode,
                                              "notes": notes, "wheelchair": wheelchair or "",
                                              "wheelchairTransfer": wheelchair_transfer or "",
                                              "childSeat": bool(child_seat)}, language)
                return json.dumps(r, ensure_ascii=False)

            @function_tool
            async def my_bookings(self, language: str = "es") -> str:
                """List the caller's upcoming bookings (for the number they are calling from).

                Args:
                    language: "es" or "en".
                """
                return json.dumps(await tools.post("bookings", {}, language), ensure_ascii=False)

            @function_tool
            async def cancel_booking(self, reference: str, confirm: bool = False, language: str = "es") -> str:
                """Cancel one of the caller's bookings. First call with confirm=false to get the terms, read them to
                the caller, and call again with confirm=true only after they clearly say yes.

                Args:
                    reference: booking reference, e.g. "STT-AB12CD".
                    confirm: false = only check the terms; true = cancel now (after the caller agreed).
                    language: "es" or "en".
                """
                return json.dumps(await tools.post("cancel", {"reference": reference, "confirm": bool(confirm)}, language), ensure_ascii=False)

            @function_tool
            async def change_booking(self, reference: str, quote_id: str, confirm: bool = False, language: str = "es") -> str:
                """Change one of the caller's bookings (day, time, address, passengers, bags, flight or vehicle), keeping
                its reference. First call get_quote with ALL the trip details (changed and unchanged), then call this with
                confirm=false to get the before/after, read it to the caller, and only after a clear yes call again with
                confirm=true and the same quote_id.

                Args:
                    reference: booking reference, e.g. "STT-AB12CD" (from my_bookings).
                    quote_id: quoteId from get_quote for the new trip.
                    confirm: false = only show before/after; true = change it now (after the caller agreed).
                    language: "es" or "en".
                """
                return json.dumps(await tools.post("change", {"reference": reference, "quoteId": quote_id, "confirm": bool(confirm)}, language),
                                  ensure_ascii=False)

            @function_tool
            async def leave_note(self, note: str, callback: bool = True) -> str:
                """Leave a note for the SoyTuTaxi team (changes, cancellations, complaints, special requests, a person).

                Args:
                    note: one-line summary of what the caller needs.
                    callback: true if a person should contact them on WhatsApp.
                """
                return json.dumps(await tools.post("note", {"note": note, "callback": callback}), ensure_ascii=False)

            @function_tool
            async def transfer_to_person(self, reason: str, language: str = "es") -> str:
                """Put the caller through, live, to a person at the SoyTuTaxi Central. Tell them to hold on first.

                Args:
                    reason: one-line summary for the person who picks up.
                    language: "es" or "en".
                """
                if transfer_pending.is_set():
                    return json.dumps({"ok": True, "say": "Already waiting for a person; keep the caller company briefly."})
                r = await tools.post("transfer", {"reason": reason}, language)
                if r.get("ok"):
                    transfer_pending.set()
                    watchers.append(asyncio.create_task(watch_transfer(language)))
                return json.dumps(r, ensure_ascii=False)

            @function_tool
            async def end_call(self) -> str:
                """Hang up after you have said goodbye."""
                done.set()
                return "ok"

        tts_args = dict(api_key=os.environ.get("FISH_AUDIO_API_KEY"), model=FISH_MODEL, output_format="pcm",
                        sample_rate=24000, latency_mode="balanced", http_session=http)
        if voice:
            tts_args["voice_id"] = voice
        llm_model = TEST_LLM_MODEL if test_own else LLM_MODEL
        session = make_session(AgentSession, silero, openai, fishaudio, tts_args, llm_model)
        seen = log_turn_metrics(session)
        room = ctx.room

        def joined(p):
            # desk-wa-…: the on-call person's WhatsApp, rung by SoyTuTaxi. It may join while still ringing, so it only
            # counts once their audio arrives (they answered) — see answered().
            if (transfer_pending.is_set() and not handed.is_set() and str(p.identity).startswith("desk-")
                    and not str(p.identity).startswith("desk-wa-")):
                desk["identity"] = p.identity
                handed.set()

        def answered(track, pub, p):
            if (transfer_pending.is_set() and not handed.is_set() and str(p.identity).startswith("desk-wa-")
                    and getattr(track, "kind", None) == rtc.TrackKind.KIND_AUDIO):
                desk["identity"] = p.identity
                handed.set()

        def left(p):
            if p.identity == caller.identity or (desk["identity"] and p.identity == desk["identity"]):
                done.set()

        from livekit import rtc
        room.on("participant_connected", joined)
        room.on("track_subscribed", answered)
        room.on("participant_disconnected", left)
        # Once a person has taken over, Sofía's session closing must not end the call.
        session.on("close", lambda *_: handed.is_set() or done.set())
        await session.start(agent=Sofia(), room=room,
                            room_input_options=RoomInputOptions(participant_identity=caller.identity,
                                                                close_on_disconnect=True))
        log.info("soytutaxi call started voice=%s", (voice or "default")[:6])
        await session.say(greeting(facts), allow_interruptions=True)
        try:
            await done.wait()
            await asyncio.sleep(1.5)   # let the goodbye finish playing
        finally:
            for w in watchers:
                w.cancel()
            await save_transcript(session, tools)
            try:
                await session.aclose()
            except Exception:  # noqa: BLE001
                pass
            summary = timing_summary(seen)
            if summary:
                log.info("soytutaxi own timing llm=%s %s", llm_model, summary)
            log.info("soytutaxi call ended")
