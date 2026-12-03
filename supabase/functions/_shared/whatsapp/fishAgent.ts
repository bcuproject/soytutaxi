// Sofía on a Fish Audio hosted agent, with the same voice as BCU's Buenos Aires agent ("Clara").
//
// setupFishAgent() copies the voice, listening (ASR), conversation and LLM settings of the source agent
// (BCU's BA agent) into a SoyTuTaxi agent, attaches SoyTuTaxi's own webhook tools and publishes it. The tools
// call /whatsapp/fish-tool with the per-call token (dynamic variables call_id + stt_token), so bookings go
// through SoyTuTaxi's fare engine and never through BCU. Per call, the BCU server starts a session with
// Sofía's prompt (operator facts + caller memory) as an override.

export const FISH_API = "https://api.fish.audio";
export const BA_AGENT_ID = "e0011fc732fe495c9e745955ae83a4df";   // BCU's Buenos Aires agent (Camila, voice Clara)
export const AGENT_NAME = "SoyTuTaxi · Sofía";

// deno-lint-ignore no-explicit-any
type Any = any;
type Prop = { type: string; description: string; enum?: string[] };
interface ToolDef { name: string; action: string; description: string; params: Record<string, Prop>; required: string[]; timeout?: number }

const S = (description: string, e?: string[]): Prop => (e ? { type: "string", description, enum: e } : { type: "string", description });
const LANG = S('"es" or "en": the language the caller speaks.', ["es", "en"]);

/** Same tools as the LiveKit Sofía, named stt_* so they never clash with other agents in the Fish workspace. */
export const TOOLS: ToolDef[] = [
  { name: "stt_get_quote", action: "quote", timeout: 15,
    description: "Price a SoyTuTaxi airport transfer. Call it once you have all the trip details. Returns the price, the address found on the map, payment options and quoteId.",
    params: {
      direction: S('"from_airport" (arriving, going into the city), "to_airport" (catching a flight) or "city" (a ride between two addresses in the city, no airport).', ["from_airport", "to_airport", "city"]),
      airport: S('IATA code of the airport from the airports in the facts: "EZE" (Ezeiza) or "AEP" (Aeroparque) in Buenos Aires, or another listed airport such as "BRC" (Bariloche), "MDZ" (Mendoza), "COR" (Córdoba); empty for "city".'),
      zone: S("City zone or neighbourhood the caller named (pickup area for \"city\")."),
      address: S("Street and number, or hotel/place name. For \"city\": the PICKUP address."),
      dropoff_address: S('Only for "city": the DROP-OFF address (street and number, or place name); empty otherwise.'),
      date: S("YYYY-MM-DD."),
      time: S("HH:MM 24h. For arrivals, the flight's SCHEDULED landing time; otherwise the pickup time."),
      passengers: S("Number of people, digits only (e.g. \"2\")."),
      large_bags: S("Large suitcases, digits only."),
      carry_on: S("Carry-on bags, digits only (\"0\" if none)."),
      flight: S("Flight number for arrivals, e.g. AR1303; empty if the caller doesn't have it (the trip is still booked on the landing time) or for departures."),
      vehicle: S("Optional vehicle code from otherVehicles of a previous quote; empty otherwise."),
      address_confirmed: S('"true" only if the caller insisted on an address the map did not find; else "false".', ["true", "false"]),
      asap: S('"true" if they want it now / as soon as possible: the earliest time is used and returned; else "false".', ["true", "false"]),
      pickup_time: S('Arrivals only: the pickup time the caller asked for, HH:MM 24h ("pasanos a buscar a las 8:15" = "08:15"), if different from the usual wait after landing; else empty.'),
      vehicles: S('How many cars they want, digits ("1" normally).'),
      wheelchair: S('"folding" or "not_folding" if someone uses a wheelchair ("yes" if not said); empty if none.', ["", "folding", "not_folding", "yes"]),
      wheelchair_transfer: S('"yes" / "no": can the wheelchair user move to the car seat; empty if not said.', ["", "yes", "no"]),
      child_seat: S('"true" if they ask for a child or baby seat; else "false".', ["true", "false"]),
      language: LANG,
    },
    required: ["direction", "address", "date", "time", "passengers", "large_bags", "carry_on", "language"] },
  { name: "stt_book_trip", action: "book",
    description: "Register the booking. ONLY after the caller clearly said yes to the price read-back.",
    params: { quote_id: S("quoteId from stt_get_quote."), name: S("Name for the booking."), payment_mode: S("One of the paymentModes codes from stt_get_quote."),
      notes: S("Short note for the driver, or empty."),
      wheelchair: S('Same as in stt_get_quote; empty if none.', ["", "folding", "not_folding", "yes"]),
      wheelchair_transfer: S('Same as in stt_get_quote; empty if not said.', ["", "yes", "no"]),
      child_seat: S('Same as in stt_get_quote.', ["true", "false"]), language: LANG },
    required: ["quote_id", "name", "payment_mode", "language"] },
  { name: "stt_my_bookings", action: "bookings", description: "List the caller's upcoming bookings (for the number they are calling from).",
    params: { language: LANG }, required: ["language"] },
  { name: "stt_cancel_booking", action: "cancel",
    description: "Cancel one of the caller's bookings. First with confirm=\"false\" to get the terms, read them, and only after a clear yes call again with confirm=\"true\".",
    params: { reference: S('Booking reference, e.g. "STT-AB12CD".'), confirm: S('"false" = only the terms; "true" = cancel now.', ["true", "false"]), language: LANG },
    required: ["reference", "confirm", "language"] },
  { name: "stt_change_booking", action: "change",
    description: "Change one of the caller's bookings (day, time, address, passengers, bags, flight or vehicle), keeping its reference. First call stt_get_quote with ALL the trip details (the changed ones and the ones that stay the same), then call this with confirm=\"false\" to get the before/after, read it to the caller, and only after a clear yes call again with confirm=\"true\" and the same quote_id.",
    params: { reference: S('Booking reference, e.g. "STT-AB12CD" (from stt_my_bookings).'), quote_id: S("quoteId from stt_get_quote for the new trip."),
      confirm: S('"false" = only show before/after; "true" = change it now.', ["true", "false"]), language: LANG },
    required: ["reference", "quote_id", "confirm", "language"] },
  { name: "stt_leave_note", action: "note",
    description: "Leave a note for the SoyTuTaxi team (changes, complaints, special requests, wants a person to call back).",
    params: { note: S("One-line summary of what the caller needs."), callback: S('"true" if a person should contact them on WhatsApp.', ["true", "false"]) },
    required: ["note", "callback"] },
  { name: "stt_transfer_to_person", action: "transfer",
    description: "Put the caller through, live, to a person at the SoyTuTaxi Central. Tell them to hold on first.",
    params: { reason: S("One-line summary for the person who picks up."), language: LANG }, required: ["reason", "language"] },
  { name: "stt_flight_status", action: "flight", timeout: 15,
    description: "Live status of a flight: airline, origin, scheduled/estimated landing, terminal. Never invent flight data.",
    params: { flight: S("Flight number, e.g. AR1303."), date: S("Local date YYYY-MM-DD of the flight (today if unknown)."), language: LANG },
    required: ["flight", "language"] },
];

/** Body Fish sends for one tool: every value is a string (missing optional ones arrive empty). */
export function bodyTemplate(t: ToolDef): string {
  const args = Object.keys(t.params).filter((k) => k !== "language").map((k) => `"${k}":"{{${k}}}"`).join(",");
  const lang = "language" in t.params ? "{{language}}" : "es";
  return `{"callId":"{{call_id}}","token":"{{stt_token}}","action":"${t.action}","language":"${lang}","args":{${args}}}`;
}

export function toolPayload(t: ToolDef, url: string) {
  return {
    tool_type: "webhook", name: t.name, description: t.description,
    parameters: { type: "object", properties: t.params, required: t.required, additionalProperties: false },
    parameter_mode: "legacy", method: "POST", url, content_type: "application/json", body_template: bodyTemplate(t),
    headers: [], execution_mode: "blocking", timeout_seconds: t.timeout ?? 10, error_handling: "passthrough",
  };
}

/** Fish's string arguments → the shapes /voice-tool expects (numbers, booleans, camelCase). */
export function fishArgs(action: string, raw: Record<string, unknown>): Record<string, unknown> {
  const s = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string).trim() : raw[k] == null ? "" : String(raw[k]));
  const n = (k: string) => { const v = s(k).replace(/\D/g, ""); return v ? Number(v) : 0; };
  const b = (k: string) => /^(true|sí|si|yes|1)$/i.test(s(k));
  switch (action) {
    case "quote": return { direction: s("direction"), airport: s("airport"), zone: s("zone"), address: s("address"), date: s("date"), time: s("time"),
      passengers: n("passengers"), largeBags: n("large_bags"), carryOn: n("carry_on"), flight: s("flight"), vehicleClass: s("vehicle"),
      dropoffAddress: s("dropoff_address"),
      addressConfirmed: b("address_confirmed"), asap: b("asap"), pickupTime: s("pickup_time"), vehicles: n("vehicles") || 1,
      wheelchair: s("wheelchair"), wheelchairTransfer: s("wheelchair_transfer"), childSeat: b("child_seat") };
    case "book": return { quoteId: s("quote_id"), name: s("name"), paymentMode: s("payment_mode"), notes: s("notes"),
      wheelchair: s("wheelchair"), wheelchairTransfer: s("wheelchair_transfer"), childSeat: s("child_seat") === "true" };
    case "cancel": return { reference: s("reference"), confirm: b("confirm") };
    case "change": return { reference: s("reference"), quoteId: s("quote_id"), confirm: b("confirm") };
    case "note": return { note: s("note"), callback: b("callback") };
    case "transfer": return { reason: s("reason") };
    case "flight": return { flight: s("flight"), date: s("date") };
    default: return {};
  }
}

/** Words Sofía's listening should expect: airports and the Buenos Aires neighbourhoods callers go to
 *  (1 Dec: "Caballito" was heard as "Cachito"). Fish takes 50 at most, no commas or semicolons. */
// 3 Dec: the other cities' airports and their sample zones (added on 2 Dec) were missing, so a caller saying
// "Plumerillo" or "Godoy Cruz" could be misheard. Airports first: Fish keeps 50 words, the console's own first.
export const KEYTERMS = ["Ezeiza", "Aeroparque", "Jorge Newbery", "Bariloche", "Mendoza", "Córdoba", "El Plumerillo", "Pajas Blancas",
  "Taravella", "Godoy Cruz", "Chacras de Coria", "Cerro Catedral", "Bustillo", "Nueva Córdoba", "Villa Carlos Paz", "Cerro de las Rosas",
  "Aerolíneas Argentinas", "LATAM", "Flybondi", "JetSMART",
  "Palermo", "Recoleta", "Microcentro", "Retiro", "Puerto Madero", "Belgrano", "Tigre", "San Telmo", "Caballito", "Almagro",
  "Villa Crespo", "Boedo", "Balvanera", "Colegiales", "Chacarita", "Núñez", "Saavedra", "Villa Urquiza", "Villa Devoto",
  "Flores", "Barracas", "La Boca", "Monserrat", "San Nicolás", "Vicente López", "Olivos", "San Isidro", "Martínez",
  "valijas", "equipaje de mano"];

/** Our words that must always fit (airports, cities and their zones), ahead of anything else. */
const PRIORITY = 16;

/**
 * Words for Fish's speech recognition (50 at most): our airports and cities first, then the words tuned in the Fish
 * console (street names), then the rest of ours. 3 Dec: the agent's saved list already held our own previous words,
 * so "tuned first" filled all 50 places and the new airports were cut (Fish's version didn't change).
 */
export function mergeKeyterms(current: unknown): string[] {
  const ours = new Set(KEYTERMS.map((k) => k.toLowerCase()));
  const tuned = (Array.isArray(current) ? current : []).map((t) => String(t ?? "").trim()).filter((t) => t && !ours.has(t.toLowerCase()));
  const out: string[] = [];
  for (const s of [...KEYTERMS.slice(0, PRIORITY), ...tuned, ...KEYTERMS.slice(PRIORITY)]) {
    if (s && s.length <= 100 && !/[,;]/.test(s) && !out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  return out.slice(0, 50);
}

/** Drop nulls so a copied section never sends an invalid null to Fish. */
function clean(v: Any): Any {
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null && x !== undefined).map(([k, x]) => [k, clean(x)]));
  return v;
}

/**
 * Turn-taking: how long Sofía waits after the caller stops before answering (Fish "response wait"; Fish's own
 * default 550 ms, "Fast" 450, "Patient" 900) and the longer wait when the caller seems mid-sentence. 3 Dec: callers
 * found the pause before each answer too long; the settings copied from the BA agent may be the patient ones. These
 * are upper limits: a faster value tuned in the source agent is kept. 500 ms still leaves room for "tres... nueve"
 * when a caller dictates a number (the longer wait covers a pause mid-sentence).
 */
export const RESPONSE_WAIT_MS = 500;
export const RESPONSE_MAX_WAIT_MS = 1200;

// deno-lint-ignore no-explicit-any
export function fasterTurns(conv: any) {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const wait = Math.min(num(conv?.response_wait_ms) ?? 550, RESPONSE_WAIT_MS);
  const maxWait = Math.max(wait, Math.min(num(conv?.response_max_wait_ms) ?? wait + 500, RESPONSE_MAX_WAIT_MS));
  // speculative_response: Fish starts drafting the reply while the caller finishes (tools still wait for the turn).
  return { response_wait_ms: wait, response_max_wait_ms: maxWait, speculative_response: true };
}

/**
 * Sofía's LLM on the Fish agent. 3 Dec (max): Gemini 3.5 Flash Lite, one of the "basic" models included in Fish's
 * per-minute rate (no token charges), fast and good in Spanish. Before, the BA agent's model was copied, whatever it
 * cost. A custom endpoint copied from BA is dropped; BA's fallback settings are kept.
 */
export const SOFIA_LLM = "google/gemini-3.5-flash-lite";

// deno-lint-ignore no-explicit-any
export function sofiaLlm(src: any) {
  const { custom: _custom, model: _model, ...rest } = src ?? {};
  return { ...rest, model: SOFIA_LLM };
}

/** The agent's draft config, built from the source agent's voice/ASR/conversation/LLM. */
export function agentConfig(src: Any, toolIds: string[]) {
  const conv = { ...(src?.conversation ?? {}) };
  delete conv.transfer_destinations;          // the Central takes transfers through LiveKit, not a phone number
  delete conv.outbound; delete conv.keypad_menu; delete conv.keypad_input;
  delete conv.eagerness;                      // a preset that sets response_wait_ms: our value below decides
  return clean({
    prompt: {
      system_prompt: "You are Sofía, the phone assistant of an airport transfer service in Buenos Aires. (Replaced on every call.)",
      first_message_mode: "fixed", first_message: "¡Hola! Traslados al aeropuerto, soy Sofía. ¿En qué te ayudo?",
      first_message_start: "agent_first", first_message_interruptible: true,
    },
    voice: src?.voice ?? { voice_id: "clara", speaking_language: "es" },
    asr: src?.asr,
    conversation: { ...conv, ...fasterTurns(conv), max_duration_seconds: 900, hangup_farewell_mode: "off" },
    llm: sofiaLlm(src?.llm),
    guardrails: src?.guardrails,
    context: { current_time: true },
    variables: { on_missing: "empty" },
    tools: { enabled: true, tool_ids: toolIds, system_tools: { hang_up_call: true, hang_up_call_farewell_mode: "off" } },
  });
}

/**
 * Our own revision of Sofía's Fish agent (tools and their descriptions). Raise it with every change to TOOLS or the
 * agent config: the Central shows it after "Actualizar agente", so the team can see the agent has the latest code
 * (Fish's own version number doesn't always change when only the tools change).
 */
export const AGENT_REVISION = 7;
export const AGENT_REVISION_NOTE = "3 dic: responde más rápido (espera 0,5 s, respuesta anticipada) · IA Gemini 3.5 Flash Lite (incluida en la tarifa)";

export interface FishSetupResult {
  agentId: string; toolIds: string[]; version: number | null; voice: Any; created: boolean;
  revision: number; revisionNote: string; toolsUpdated: number; toolsFailed: string[]; toolErrors: string[];
  /** What decides how fast Sofía answers, as published (so the Central can show it). */
  latency: { responseWaitMs: number | null; responseMaxWaitMs: number | null; speculative: boolean | null; asrModel: string | null;
    llmModel: string | null; llmReferenceMs: number | null; fastestLlm: { id: string; ms: number } | null; ttsModel: string | null };
}

/** Creates or updates Sofía's agent and tools, then publishes. Idempotent: run it again to refresh. */
export async function setupFishAgent(opts: { key: string; toolUrl: string; existingAgentId?: string | null; sourceAgentId?: string; fetchImpl?: typeof fetch }): Promise<FishSetupResult> {
  const f = opts.fetchImpl ?? fetch;
  async function api(method: string, path: string, body?: unknown) {
    const r = await f(`${FISH_API}${path}`, {
      method, headers: { authorization: `Bearer ${opts.key}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
    const text = await r.text();
    let data: Any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!r.ok) throw Object.assign(new Error(`fish_${r.status}`), { status: r.status, path, data });
    return data;
  }
  const items = (d: Any) => (Array.isArray(d) ? d : d?.items ?? d?.data ?? d?.tools ?? d?.agents ?? []);

  // 1. The source agent's settings (draft = what the console shows).
  const srcRaw = await api("GET", `/v1/agent/agents/${opts.sourceAgentId ?? BA_AGENT_ID}/config`);
  const src = srcRaw?.config ?? srcRaw;

  // 2. Our tools: create the missing ones, update the rest.
  const existing: Any[] = items(await api("GET", "/v1/agent/tools?limit=100").catch(() => []));
  const toolIds: string[] = [];
  const toolsFailed: string[] = [];
  const toolErrors: string[] = [];
  let toolsUpdated = 0;
  for (const t of TOOLS) {
    const payload = toolPayload(t, opts.toolUrl);
    const found = existing.find((x) => x?.name === t.name);
    const id = found?.id ?? found?.tool_id;
    if (id) {
      // A failed update used to be ignored, so the agent could keep an old tool without anyone knowing (2 Dec: all
      // 8 updates were refused). Fish may not accept tool_type/name on an update: retry without them, and keep
      // Fish's answer so the Central and the logs say why.
      const { tool_type: _type, name: _name, ...changes } = payload;
      let why = "";
      const ok = await api("PATCH", `/v1/agent/tools/${id}`, payload).then(() => true, (e1: Any) =>
        api("PATCH", `/v1/agent/tools/${id}`, changes).then(() => true, (e2: Any) => {
          why = `${e2?.status ?? e1?.status ?? "?"}: ${JSON.stringify(e2?.data ?? e1?.data ?? "").slice(0, 300)}`;
          return false;
        }));
      if (ok) toolsUpdated++; else { toolsFailed.push(t.name); toolErrors.push(`${t.name} → ${why}`); }
      toolIds.push(id);
    } else {
      const c = await api("POST", "/v1/agent/tools", payload);
      toolIds.push(c?.id ?? c?.tool_id);
      toolsUpdated++;
    }
  }

  // 3. The agent: reuse ours (saved id, or found by name), else create it.
  let agentId = opts.existingAgentId ?? null;
  if (!agentId) {
    const list: Any[] = items(await api("GET", "/v1/agent/agents?limit=100").catch(() => []));
    const mine = list.find((a) => a?.name === AGENT_NAME);
    agentId = mine?.id ?? mine?.agent_id ?? null;
  }
  const config = agentConfig(src, toolIds);
  let created = false;
  if (agentId) {
    // Refreshing our own agent: keep what was tuned on it in the Fish console (speech-recognition keywords for
    // street names, the protected greeting against echo) instead of resetting them to the source agent's.
    const mineRaw = await api("GET", `/v1/agent/agents/${agentId}/config`).catch(() => null);
    const mine = mineRaw?.config ?? mineRaw;
    if (mine?.asr) config.asr = mine.asr;
    if (mine?.prompt && typeof mine.prompt.first_message_interruptible === "boolean") config.prompt.first_message_interruptible = mine.prompt.first_message_interruptible;
  }
  // The neighbourhood names on top of what was tuned (never more than Fish's 50).
  config.asr = { ...(config.asr ?? {}), keyterms: mergeKeyterms(config.asr?.keyterms) };
  if (agentId) {
    await api("PATCH", `/v1/agent/agents/${agentId}/config`, config);
  } else {
    const a = await api("POST", "/v1/agent/agents", { name: AGENT_NAME, description: "SoyTuTaxi WhatsApp calls (Sofía). Voice copied from the BA agent.", config });
    agentId = a?.id ?? a?.agent_id;
    created = true;
  }
  if (!agentId) throw new Error("fish_agent_not_created");

  // 4. Publish: phone sessions run the published version.
  const pub = await api("POST", `/v1/agent/agents/${agentId}/publish`,
    { version_title: `SoyTuTaxi r${AGENT_REVISION} ${new Date().toISOString().slice(0, 16)}` });

  // 5. Latency report: the LLM's measured median from Fish's model list (best effort; never fails the setup).
  const models: Any[] = await api("GET", "/v1/agent/llm-models").then((d: Any) => d?.llm_models ?? [], () => []);
  const ms = (m: Any) => (typeof m?.reference_latency_ms === "number" ? m.reference_latency_ms : null);
  const llmModel: string | null = config.llm?.custom?.model ?? config.llm?.model ?? null;
  const fastest = models.filter((m) => ms(m) != null).sort((a, b) => ms(a) - ms(b))[0];
  const latency = {
    responseWaitMs: config.conversation?.response_wait_ms ?? null, responseMaxWaitMs: config.conversation?.response_max_wait_ms ?? null,
    speculative: config.conversation?.speculative_response ?? null, asrModel: config.asr?.model ?? null, llmModel,
    llmReferenceMs: ms(models.find((m) => m?.id === llmModel)), fastestLlm: fastest ? { id: String(fastest.id), ms: ms(fastest) } : null,
    ttsModel: config.voice?.tts_model ?? config.voice?.engine ?? null,
  };
  return { agentId, toolIds, version: pub?.version_number ?? null, voice: config.voice, created,
    revision: AGENT_REVISION, revisionNote: AGENT_REVISION_NOTE, toolsUpdated, toolsFailed, toolErrors, latency };
}
