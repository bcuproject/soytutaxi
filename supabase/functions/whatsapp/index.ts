// Supabase Edge Function `whatsapp` (deploy with --no-verify-jwt; every route authenticates itself).
//   GET  /whatsapp              Meta webhook verification (hub.challenge, WHATSAPP_VERIFY_TOKEN)
//   POST /whatsapp              Meta webhook: X-Hub-Signature-256 checked with WHATSAPP_APP_SECRET
//   POST /whatsapp/outbox       notification worker, called every minute by pg_cron (x-outbox-key)
//   POST /whatsapp/staff-send   staff reply from the inbox (Supabase access token; admin, dispatcher or agent)
//   POST /whatsapp/driver-claim     driver sets up their login from an invitation link (public, one-time token)
//   POST /whatsapp/driver-signup    "Quiero ser chofer" application (public, pending until approved)
//   POST /whatsapp/driver-notify    dispatch sends a driver their invitation / approval on WhatsApp
//   POST /whatsapp/staff-message  staff message to a booking's passenger (text inside 24 h, template otherwise)
//   POST /whatsapp/call-action  answer (SDP), reject or hang up a WhatsApp voice call (same staff check)
//   POST /whatsapp/setup        WhatsApp connection setup (admin login; outbox key for no-code steps)
//   POST /whatsapp/call-join    take a call Sofía is transferring: LiveKit token for that call's room (staff)
//   POST /whatsapp/web-call     website call button (public, CORS *): LiveKit token to talk to Sofía from the browser
//   POST /whatsapp/voice-tool   tools for the voice bot (LiveKit agent on the BCU server), per-call token
// Voice bot secrets: LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET (same LiveKit project as the agent),
//                    optional VOICE_TOKEN_SECRET.
// Keys (Edge Function secrets, or saved by an admin on /conexion into Vault): WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_APP_SECRET, WHATSAPP_VERIFY_TOKEN,
//          optional AI_API_KEY (+ AI_BASE_URL, AI_MODEL), WHATSAPP_TEMPLATES (JSON), PUBLIC_APP_URL.

import { offeredAirports } from "../_shared/domain/airports.ts";
import { voiceNoteTranscriber } from "../_shared/whatsapp/voiceNote.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { ApiError } from "../_shared/api/store.ts";
import { SupabaseStore } from "../_shared/api/supabaseStore.ts";
import { makeAssistant, makeExtractor } from "../_shared/whatsapp/ai.ts";
import { graphCalls, graphSender, parseWebhook, verifySignature, type Outbound } from "../_shared/whatsapp/meta.ts";
import type { NotificationContext, TemplateMap } from "../_shared/whatsapp/notify.ts";
import { liveKitVoiceBot, voiceTool, type VoiceCall } from "../_shared/whatsapp/voice.ts";
import { AGENT_REVISION, AGENT_REVISION_NOTE, fishArgs, setupFishAgent } from "../_shared/whatsapp/fishAgent.ts";
import { mintLiveKitToken } from "../_shared/domain/livekit.ts";
import { graph, runSetup, type SetupAction } from "../_shared/whatsapp/setup.ts";
import { sha256Hex } from "../_shared/domain/crypto.ts";
import { startWebCall } from "../_shared/whatsapp/webCall.ts";
import { secretSource } from "../_shared/secrets.ts";
import { googleGeocoder, type Geocoder } from "../_shared/geo/google.ts";
import { withKnownPlaces } from "../_shared/geo/known.ts";
import { aeroDataBox, type FlightProvider } from "../_shared/flights/aerodatabox.ts";
import { aviationStack } from "../_shared/flights/aviationstack.ts";
import { cityByIata, demoPnr, localParts, simulatedStatus, tzOf } from "../_shared/flights/search.ts";
import type { FlightDeps } from "../_shared/whatsapp/flightsChat.ts";
import type { OperatorConfig } from "../_shared/domain/types.ts";
import { callAction, fishAttrs, processOutbox, processWebhook, sendAndRecord, type CallRow, type ConversationRow, type ServiceDeps, type WaDb } from "../_shared/whatsapp/service.ts";

function serviceKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (keys) {
    const first = Object.values(JSON.parse(keys) as Record<string, string>)[0];
    if (first) return first;
  }
  throw new Error("missing service role / secret key");
}

const env = (k: string) => Deno.env.get(k) ?? "";
const SUPABASE_URL = env("SUPABASE_URL");
const KEY = serviceKey();
const db = createClient(SUPABASE_URL, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const store = new SupabaseStore(SUPABASE_URL, KEY);
const SLUG = env("OPERATOR_SLUG") || "soytutaxi";
const PUBLIC_APP_URL = env("PUBLIC_APP_URL") || "https://bcuproject.github.io/soytutaxi";
const STATUS_SECRET = env("STATUS_TOKEN_SECRET") || `status:${KEY}`;
const CORS = {
  "access-control-allow-origin": env("ALLOWED_ORIGINS") || "*",
  "access-control-allow-headers": "authorization, content-type, apikey, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS",
};
const WEB_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-max-age": "86400",
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } });
const log = (o: Record<string, unknown>) => console.log(JSON.stringify({ fn: "whatsapp", ...o }));

let envTemplates: TemplateMap = {};
try { envTemplates = JSON.parse(env("WHATSAPP_TEMPLATES") || "{}"); } catch { log({ level: "warn", msg: "WHATSAPP_TEMPLATES is not valid JSON" }); }
const SEC = secretSource(db, env);
const sec = (k: string) => SEC.get(k);

/** Number ID, account ID and template names: secrets win; otherwise what the setup screen saved (refreshed every 30 s). */
const RT: { phoneId: string; wabaId: string; templates: TemplateMap; at: number } = {
  phoneId: env("WHATSAPP_PHONE_NUMBER_ID"), wabaId: env("WHATSAPP_WABA_ID"), templates: envTemplates, at: 0,
};
async function refreshRuntime(force = false) {
  if (!force && Date.now() - RT.at < 30_000) return;
  RT.at = Date.now();
  try {
    const { data } = await db.rpc("wa_runtime_get");
    RT.phoneId = env("WHATSAPP_PHONE_NUMBER_ID") || data?.phoneNumberId || "";
    RT.wabaId = env("WHATSAPP_WABA_ID") || data?.wabaId || "";
    RT.templates = { ...(data?.templates ?? {}), ...envTemplates };
  } catch { /* keep the last known values */ }
}

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) {
    if (error.message && /^[a-z_]+$/.test(error.message)) throw new ApiError(Number(error.details) || 400, error.message, error.hint ?? error.message);
    throw new Error(`${fn}: ${error.message}`);
  }
  return data as T;
}

const waDb: WaDb = {
  openConversation: (op, wa, name) => rpc<ConversationRow>("wa_open_conversation", { p_operator: op, p_wa_id: wa, p_profile_name: name }),
  saveConversation: (id, v, step, draft, locale, lastBooking, needsStaff) =>
    rpc<number | null>("wa_save_conversation", { p_id: id, p_expected_version: v, p_step: step, p_draft: draft, p_locale: locale, p_last_booking: lastBooking, p_needs_staff: needsStaff }),
  recordMessage: (c, dir, pid, kind, body, preview, status, sentBy = null) =>
    rpc<string | null>("wa_record_message", { p_conversation: c, p_direction: dir, p_provider_id: pid, p_kind: kind, p_body: body, p_preview: preview, p_status: status, p_sent_by: sentBy }),
  markSent: (id, pid, status, error = null) => rpc("wa_mark_sent", { p_message: id, p_provider_id: pid, p_status: status, p_error: error }),
  statusUpdate: (pid, status, error = null) => rpc("wa_status_update", { p_provider_id: pid, p_status: status, p_error: error }),
  inboxClaim: (op, key) => rpc<boolean>("wa_inbox_claim", { p_operator: op, p_event_key: key }),
  inboxDone: (key) => rpc("wa_inbox_done", { p_event_key: key }),
  bookingsForPhone: (op, phone) => rpc("wa_bookings_for_phone", { p_operator: op, p_phone: phone }),
  driverRespond: (d, o, a) => rpc("wa_driver_respond", { p_driver: d, p_offer: o, p_accept: a }),
  driverLineEvent: (op, wa, ev, lat, lng, name) => rpc("wa_driver_line", { p_operator: op, p_wa: wa, p_event: ev, p_lat: lat ?? null, p_lng: lng ?? null, p_name: name ?? null }),
  driverLineSeen: (op, wa) => rpc<string | null>("wa_driver_line_seen", { p_operator: op, p_wa: wa }),
  lastInbound: (op, wa) => rpc<string | null>("wa_last_inbound", { p_operator: op, p_wa: wa }),
  customerContext: (op, phone) => rpc("wa_customer_context", { p_operator: op, p_phone: phone }),
  callTranscript: (id, t) => rpc("wa_call_transcript", { p_call_id: id, p_transcript: t }),
  callTransferRequest: (id, reason) => rpc("wa_call_transfer_request", { p_call_id: id, p_reason: reason }),
  callTransferFailed: (id) => rpc("wa_call_transfer_failed", { p_call_id: id }),
  callTransferAnswered: (id, by) => rpc("wa_call_transfer_answered", { p_call_id: id, p_by: by }),
  async callTransferClaim(id, user) {
    const r = await rpc<{ id: string | null; operator_id: string; bot_room: string | null; provider_call_id: string }>("wa_call_transfer_claim", { p_call: id, p_user: user });
    return r?.id ? r as { id: string; operator_id: string; bot_room: string | null; provider_call_id: string } : null;
  },
  passengerCancel: (op, phone, ref, ok, via) => rpc("wa_passenger_cancel", { p_operator: op, p_phone: phone, p_reference: ref, p_confirm: ok, p_via: via }),
  bookingForChange: (op, phone, ref) => rpc("wa_booking_for_change", { p_operator: op, p_phone: phone, p_reference: ref }),
  passengerChange: (op, phone, ref, q, h, ok, via) => rpc("wa_passenger_change", { p_operator: op, p_phone: phone, p_reference: ref,
    p_quote: q, p_session_hash: h, p_confirm: ok, p_via: via }),
  rate: (op, phone, id, n, c) => rpc("wa_rate", { p_operator: op, p_phone: phone, p_booking: id, p_score: n, p_comment: c }),
  arrival: (op, phone, id, st, door) => rpc("wa_arrival", { p_operator: op, p_phone: phone, p_booking: id, p_status: st, p_door: door }),
  currentTrip: (op, phone) => rpc("wa_current_trip", { p_operator: op, p_phone: phone }),
  passengerPin: (op, phone, id, lat, lng, place) => rpc("wa_passenger_pin", { p_operator: op, p_phone: phone, p_booking: id, p_lat: lat, p_lng: lng, p_place: place }),
  atPoint: (op, phone, code) => rpc("wa_at_point", { p_operator: op, p_phone: phone, p_code: code }),
  outboxClaim: (limit) => rpc("wa_outbox_claim", { p_limit: limit }),
  outboxFinish: (job, ok, error, final) => rpc("wa_outbox_finish", { p_job: job, p_ok: ok, p_error: error, p_final: final }),
  notificationContext: (kind, payload) => rpc<NotificationContext | null>("wa_notification_context", { p_kind: kind, p_payload: payload }),
  openConversationForNotify: (op, wa) => rpc<string | null>("wa_open_conversation_for_notify", { p_operator: op, p_wa_id: wa }),
  callIncoming: (op, id, wa, name, sdp) => rpc<string | null>("wa_call_incoming", { p_operator: op, p_call_id: id, p_wa_id: wa, p_name: name, p_sdp: sdp }),
  callTerminated: (id, status, duration, error) => rpc("wa_call_terminated", { p_call_id: id, p_status: status, p_duration: duration, p_error: error }),
  async callGet(id) {
    const { data, error } = await db.from("wa_calls").select("id, operator_id, provider_call_id, status, answered_by").eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    return (data as CallRow) ?? null;
  },
  async callClaim(id, user) {
    const r = await rpc<CallRow | null>("wa_call_claim", { p_call: id, p_user: user });
    return r?.id ? r : null;
  },
  callSet: async (id, status, error = null) => { await rpc("wa_call_set", { p_call: id, p_status: status, p_error: error }); },
  callRoute: (op) => rpc("wa_call_route", { p_operator: op }),
  deskBusy: (op) => rpc<boolean>("wa_desk_busy", { p_operator: op }),
  callOverflowClaim: (id, room) => rpc("wa_call_overflow_claim", { p_call_id: id, p_room: room }),
  callOverflowRelease: (id) => rpc<void>("wa_call_overflow_release", { p_call_id: id }).then(() => {}),
  callBotStarted: (op, id, wa, name, room) => rpc<string | null>("wa_call_bot_started", { p_operator: op, p_call_id: id, p_wa_id: wa, p_name: name, p_room: room }),
  callBotFallback: (id, sdp) => rpc<void>("wa_call_bot_fallback", { p_call_id: id, p_sdp: sdp }).then(() => {}),
  async callByProvider(id) {
    const { data, error } = await db.from("wa_calls").select("*").eq("provider_call_id", id).maybeSingle();
    if (error) throw new Error(error.message);
    return data ? { operatorId: data.operator_id, providerCallId: data.provider_call_id, phone: data.phone_e164, waId: data.wa_id, name: data.caller_name,
      status: data.status, handledBy: data.handled_by, endedAt: data.ended_at, conversationId: data.conversation_id, botRoom: data.bot_room ?? null,
      channel: data.channel === "web" ? "web" : "whatsapp", bookingId: data.booking_id ?? null,
      wantsCallback: !!data.wants_callback, transferRequested: !!data.transfer_requested_at, note: data.bot_note ?? null } : null;
  },
  callNote: async (id, note, callback) => { await rpc("wa_call_bot_note", { p_call_id: id, p_note: note, p_callback: callback }); },
};

// ------------------------------------------------------------------------------------------------------------
// Transfers ring the on-call person's WhatsApp (setting "transfer.whatsapp" = their number; "off" or absent = only
// the Central screen). Business-initiated calls need the person's permission: if Meta refuses for that reason, they
// get WhatsApp's "allow calls" request (Meta allows 1 a day), and the caller gets Sofía's "nobody could answer".
// "transfer.translate" (language "on"): calls put through to that WhatsApp are interpreted English ↔ Spanish.
function transferTranslateOn(): boolean { return RT.templates["transfer.translate"]?.language === "on"; }

async function ringStaff(call: VoiceCall): Promise<{ ok: boolean; reason?: string }> {
  const to = (RT.templates["transfer.whatsapp"]?.name ?? "").replace(/\D/g, "");
  if (!to || RT.templates["transfer.whatsapp"]?.language === "off") return { ok: false, reason: "not_set" };
  if (!call.botRoom) return { ok: false, reason: "no_room" };
  const bot = configured() && sec("LIVEKIT_URL") && sec("LIVEKIT_API_KEY") && sec("LIVEKIT_API_SECRET")
    ? liveKitVoiceBot({ url: sec("LIVEKIT_URL"), apiKey: sec("LIVEKIT_API_KEY"), apiSecret: sec("LIVEKIT_API_SECRET"), phoneNumberId: RT.phoneId, waToken: sec("WHATSAPP_ACCESS_TOKEN") })
    : null;
  if (!bot?.dial) return { ok: false, reason: "voice_not_configured" };
  try {
    // stt_translate: the Central's "Traducir las llamadas que me pasan al WhatsApp" (Sofía stays as the interpreter).
    const id = await bot.dial({ room: call.botRoom, to, identity: `desk-wa-${to}`, name: "Central", ringSeconds: 40,
      attributes: { stt_translate: transferTranslateOn() ? "on" : "off" } });
    log({ level: "info", where: "transfer", rang: to.slice(-4), staffCall: id });
    return { ok: true };
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    log({ level: "warn", where: "transfer", rang: to.slice(-4), error: msg.slice(0, 300) });
    if (/permission|138006|138013|not.?allowed/i.test(msg)) {
      await sender.send(to, { type: "call_permission",
        text: "Para pasarte las llamadas de los clientes cuando piden hablar con una persona, permití que este número te llame por WhatsApp." })
        .catch((err: Error) => log({ level: "warn", where: "transfer", permissionRequest: String(err?.message ?? err).slice(0, 200) }));
      return { ok: false, reason: "needs_permission" };
    }
    return { ok: false, reason: "dial_failed" };
  }
}

const DESK_ROLES = ["admin", "dispatcher", "agent"];
async function staffOf(userId: string, operatorId: string) {
  const { data } = await db.from("memberships").select("role").eq("operator_id", operatorId).eq("user_id", userId).eq("active", true);
  return (data ?? []).some((r) => DESK_ROLES.includes(r.role));
}
async function staffUser(req: Request) {
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!bearer) return null;
  const { data: u } = await db.auth.getUser(bearer);
  return u?.user ?? null;
}

const configured = () => !!(sec("WHATSAPP_ACCESS_TOKEN") && RT.phoneId);
const sender = { send: (to: string, m: Parameters<ReturnType<typeof graphSender>["send"]>[1]) => graphSender(RT.phoneId, sec("WHATSAPP_ACCESS_TOKEN")).send(to, m) };
/** AI helpers, rebuilt when the key changes (it may arrive later from /conexion). */
const AI: { key: string; ai: ReturnType<typeof makeExtractor> | null; assistant: ReturnType<typeof makeAssistant> | null } = { key: "", ai: null, assistant: null };
function aiNow() {
  const key = sec("AI_API_KEY");
  if (key !== AI.key) {
    const c = { apiKey: key, baseUrl: sec("AI_BASE_URL") || undefined, model: sec("AI_MODEL") || undefined };
    Object.assign(AI, { key, ai: key ? makeExtractor(c) : null, assistant: key ? makeAssistant(c) : null });
  }
  return AI;
}

// Google Maps address check, rebuilt only when the key changes (dashboard secret or /conexion).
let geoKey = "", geoImpl: Geocoder | null = null;
function geocoderNow(): Geocoder | null {
  const k = sec("GOOGLE_MAPS_API_KEY");
  if (k !== geoKey) {
    geoKey = k;
    // Names learned from completed trips first (known_places), then Google.
    geoImpl = k ? withKnownPlaces(googleGeocoder(k), async (t) => (await rpc<{ label: string; lat: number; lng: number }[]>("known_place_find", { p_operator: null, p_text: t }).catch(() => []))?.[0] ?? null) : null;
  }
  return geoImpl;
}

// Flight status for Sofía: AviationStack when set, else AeroDataBox (same keys as the flights function).
let flightKey = "", flightImpl: FlightProvider | null = null;
function flightsNow(): FlightProvider | null {
  const av = sec("AVIATIONSTACK_API_KEY"), adb = sec("FLIGHTS_API_KEY");
  const k = av ? `av:${av}` : adb ? `adb:${adb}` : "";
  if (k !== flightKey) {
    flightKey = k;
    flightImpl = av ? aviationStack({ key: av }) : adb ? aeroDataBox({ key: adb, via: sec("FLIGHTS_PROVIDER") === "rapidapi" ? "rapidapi" : "apimarket" }) : null;
  }
  return flightImpl;
}
async function flightStatus(flight: string, date: string, tz: string, ours: string[] = ["EZE", "AEP"]): Promise<Record<string, unknown> | null> {
  const p = flightsNow();
  if (!p) return null;
  const list = await p.flight(flight, date);
  const f = list.find((x) => ours.includes(x.airport)) ?? list[0];     // the leg landing at one of our airports
  if (!f) return null;
  const hhmm = (iso: string | null) => iso ? new Intl.DateTimeFormat("es-AR", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso)) : null;
  return {
    flight: f.number, airline: f.airline || null, from: f.other.city || f.other.iata, arrivesAt: f.airport, date: f.date,
    status: f.status, scheduledLanding: hhmm(f.scheduled), estimatedLanding: hhmm(f.estimated), landedAt: hhmm(f.actual),
    terminal: f.terminal, belt: f.belt,
  };
}

// Flights on WhatsApp (2 Dec): find my flight, any flight's status, demo tickets. Answers are cached for a few
// minutes: each AviationStack request counts against the plan (it already answered "rate limit" today).
const flightCache = new Map<string, { at: number; v: unknown }>();
async function cachedFor<T>(key: string, ms: number, fn: () => Promise<T>): Promise<T> {
  const hit = flightCache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.v as T;
  const v = await fn();
  if (flightCache.size > 500) flightCache.clear();
  flightCache.set(key, { at: Date.now(), v });
  return v;
}
function waFlights(cfg: OperatorConfig, waId: string): FlightDeps {
  const p = flightsNow();
  const ours = offeredAirports(cfg).map((a) => a.iata);
  return {
    route: p?.route ? (dep, arr) => cachedFor(`route:${dep}:${arr}`, 15 * 60_000, () => p.route!(dep, arr)) : undefined,
    async status(flight, date) {
      try {
        if (!p) throw new Error("no_flight_provider");
        const list = await cachedFor(`status:${flight}:${date}`, 5 * 60_000, () => p.flight(flight, date));
        const f = list.find((x) => ours.includes(x.airport)) ?? list[0];
        if (!f) return null;
        const tz = tzOf(cityByIata(f.airport) ?? cityByIata("EZE")!);
        const hm = (iso: string | null) => (iso ? localParts(iso, tz).time : null);
        return { flight: f.number, airline: f.airline || null, from: f.other.iata, to: f.airport || null, date: f.date, status: f.status,
          scheduled: hm(f.scheduled), estimated: hm(f.estimated), landed: hm(f.actual), terminal: f.terminal, belt: f.belt };
      } catch (e) {
        log({ level: "warn", where: "wa-flight-status", flight, error: String((e as Error)?.message ?? e).slice(0, 200) });
        return cfg.demoMode ? simulatedStatus(flight, date, new Date()) : null;      // demo: say it's simulated
      }
    },
    order: async (o) => {
      const order = { name: o.name, passengers: o.passengers, from: o.from, to: o.to, flight: o.offer.number, airline: o.offer.airline,
        departs: o.offer.departs, arrives: o.offer.arrives, totalMinor: o.totalMinor, currency: o.currency };
      try {
        const r = await rpc<{ pnr: string }>("wa_flight_order_demo", { p_operator: cfg.operatorId, p_wa_id: waId, p_order: order });
        return { pnr: r.pnr };
      } catch {
        // The flight_orders table isn't there (migration 050 not applied): keep the demo order in the audit log
        // instead, so the team can still see it (action flight.order_demo).
        const pnr = demoPnr(`${waId}-${o.offer.id}-${Date.now()}`);
        const { error } = await db.from("audit_log").insert({ operator_id: cfg.operatorId, actor_kind: "passenger", action: "flight.order_demo",
          entity: "flight_orders", detail: { ...order, waId, pnr, demo: true } });
        if (error) log({ level: "warn", where: "wa-flight-order", error: error.message.slice(0, 200) });
        return { pnr };
      }
    },
  };
}

const deps: ServiceDeps = {
  db: waDb, store, sender, log, statusTokenSecret: STATUS_SECRET, publicAppUrl: PUBLIC_APP_URL,
  get templates() { return RT.templates; },
  get ai() { return aiNow().ai; },
  get assistant() { return aiNow().assistant; },
  get calls() { return configured() ? graphCalls(RT.phoneId, sec("WHATSAPP_ACCESS_TOKEN")) : undefined; },
  get voiceBot() {
    return configured() && sec("LIVEKIT_URL") && sec("LIVEKIT_API_KEY") && sec("LIVEKIT_API_SECRET")
      ? liveKitVoiceBot({ url: sec("LIVEKIT_URL"), apiKey: sec("LIVEKIT_API_KEY"), apiSecret: sec("LIVEKIT_API_SECRET"),
          phoneNumberId: RT.phoneId, waToken: sec("WHATSAPP_ACCESS_TOKEN") })
      : undefined;
  },
  geocoder: () => geocoderNow(),
  flights: (cfg, waId) => waFlights(cfg, waId),
  // The SoyTuTaxi banner on top of the booking summary (WA_REVIEW_IMAGE to use another; "off" for none).
  reviewImage: env("WA_REVIEW_IMAGE") === "off" ? null : env("WA_REVIEW_IMAGE") || "https://raw.githubusercontent.com/bcuproject/soytutaxi/main/public/wa-header-traslados.jpg",
  // Voice notes on either number: same WhatsApp token downloads them; Fish Audio turns them into text,
  // and the AI key (AI_API_KEY) is the backup when Fish fails (e.g. out of API credit) or has no key.
  async transcribe(mediaId: string) {
    const wa = sec("WHATSAPP_ACCESS_TOKEN"), fish = sec("FISH_AUDIO_API_KEY"), aiKey = sec("AI_API_KEY");
    const ai = aiKey ? { apiKey: aiKey, baseUrl: sec("AI_BASE_URL") || undefined, model: sec("AI_MODEL") || undefined } : null;
    return wa && (fish || ai) ? voiceNoteTranscriber({ waToken: wa, fishKey: fish || undefined, ai, log })(mediaId) : null;
  },
  get driverLine() {
    const id = RT.templates["line.driver"]?.name;
    return id && sec("WHATSAPP_ACCESS_TOKEN") ? { phoneId: id, sender: graphSender(id, sec("WHATSAPP_ACCESS_TOKEN")) } : null;
  },
  voiceSecret: env("VOICE_TOKEN_SECRET") || `voice:${KEY}`,
  voiceToolUrl: `${SUPABASE_URL.replace(/\/$/, "")}/functions/v1/whatsapp/voice-tool`,
  async config() {
    const c = await store.loadConfig(SLUG);
    if (!c) throw new Error("operator_not_configured");
    return c;
  },
};

// deno-lint-ignore no-explicit-any
const background = (p: Promise<unknown>) => ((globalThis as any).EdgeRuntime?.waitUntil ? (globalThis as any).EdgeRuntime.waitUntil(p) : p);

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const isWebCall = path.endsWith("/web-call");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: isWebCall ? WEB_CORS : CORS });
  await Promise.all([refreshRuntime(), SEC.refresh()]);

  // --- Website call button (public; any site can embed it)
  if (isWebCall) {
    const out = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { ...WEB_CORS, "content-type": "application/json" } });
    if (req.method !== "POST") return out(405, { error: { code: "method_not_allowed" } });
    const lk = { url: sec("LIVEKIT_URL"), apiKey: sec("LIVEKIT_API_KEY"), apiSecret: sec("LIVEKIT_API_SECRET") };
    if (!lk.url || !lk.apiKey || !lk.apiSecret || !deps.voiceSecret) return out(503, { error: { code: "voice_not_configured" } });
    const body = await req.json().catch(() => ({}));
    const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
    const ipHash = ip ? await sha256Hex(`ip:${KEY}:${ip}`) : null;
    try {
      const cfg = await deps.config();
      const route = await waDb.callRoute(cfg.operatorId).catch(() => null);
      const r = await startWebCall(body ?? {}, {
        operatorId: cfg.operatorId, livekit: lk, voiceSecret: deps.voiceSecret, voiceToolUrl: deps.voiceToolUrl!,
        voiceAttrs: { stt_voice: route?.voiceId ?? "", ...fishAttrs(deps) },
        start: (callId, phone, room) => rpc<string | null>("wa_web_call_start", { p_operator: cfg.operatorId, p_call_id: callId, p_phone: phone, p_room: room, p_ip_hash: ipHash }),
      });
      if (r.ok) log({ level: "info", where: "web-call", room: r.room, origin: req.headers.get("origin") ?? null });
      return r.ok ? out(200, { url: r.url, token: r.token }) : out(r.status, { error: { code: r.code } });
    } catch (e) {
      log({ level: "error", where: "web-call", error: String((e as Error)?.message ?? e).slice(0, 300) });
      return out(500, { error: { code: "server_error" } });
    }
  }

  // --- Meta verification handshake
  if (req.method === "GET") {
    const token = sec("WHATSAPP_VERIFY_TOKEN");
    if (url.searchParams.get("hub.mode") === "subscribe" && token && url.searchParams.get("hub.verify_token") === token) {
      return new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 });
    }
    return new Response("forbidden", { status: 403 });
  }
  if (req.method !== "POST") return json(405, { error: { code: "method_not_allowed" } });

  // --- Notification worker
  if (path.endsWith("/outbox")) {
    const ok = await rpc<boolean>("wa_outbox_key_ok", { p_key: req.headers.get("x-outbox-key") ?? "" }).catch(() => false);
    if (!ok) return json(401, { error: { code: "unauthenticated" } });
    if (!configured()) return json(503, { error: { code: "whatsapp_not_configured" } });
    const r = await processOutbox(deps);
    if (r.sent || r.failed) log({ level: "info", outbox: r });
    return json(200, r);
  }

  // --- Voice bot tools: the LiveKit Sofía (/voice-tool) and the Fish agent's webhook tools (/fish-tool).
  // Both carry the per-call token; Fish sends every argument as a string, mapped back by fishArgs().
  if (path.endsWith("/voice-tool") || path.endsWith("/fish-tool")) {
    const fish = path.endsWith("/fish-tool");
    const raw = await req.json().catch(() => ({}));
    const body = fish ? { ...raw, args: fishArgs(String(raw?.action ?? ""), raw?.args ?? {}) } : raw;
    const cfg = await deps.config();
    const r = await voiceTool({
      cfg, store, now: new Date(), secret: deps.voiceSecret!, statusTokenSecret: STATUS_SECRET, publicAppUrl: PUBLIC_APP_URL,
      call: (id) => waDb.callByProvider(id),
      bookingsForPhone: (phone) => waDb.bookingsForPhone(cfg.operatorId, phone),
      note: (id, note, cb) => waDb.callNote(id, note, cb),
      cancel: (phone, ref, ok) => waDb.passengerCancel!(cfg.operatorId, phone, ref, ok, "voice"),
      change: (phone, ref, quoteId, hash, ok) => rpc("wa_passenger_change", { p_operator: cfg.operatorId, p_phone: phone, p_reference: ref,
        p_quote: quoteId, p_session_hash: hash, p_confirm: ok, p_via: "voice" }),
      transfer: (id, reason) => waDb.callTransferRequest!(id, reason),
      ringStaff: (call) => ringStaff(call),
      transferFailed: (id) => waDb.callTransferFailed!(id),
      transferAnswered: (id, by) => waDb.callTransferAnswered!(id, by).then(() => {}),
      customerContext: (phone) => waDb.customerContext!(cfg.operatorId, phone),
      saveTranscript: (id, t) => waDb.callTranscript!(id, t),
      async linkBooking(id, bookingId) {
        const { error } = await db.from("wa_calls").update({ booking_id: bookingId }).eq("provider_call_id", id).is("booking_id", null);
        if (error) console.warn(`wa_calls booking link: ${error.message}`);
      },
      geocoder: geocoderNow(),
      flightStatus: (f, d) => flightStatus(f, d, cfg.timezone, offeredAirports(cfg).map((a) => a.iata)),
      async sendWhatsApp(call: VoiceCall, m) {
        if (!configured() || !call.conversationId) return false;
        const sent = await sendAndRecord(deps, call.conversationId, call.waId, m);
        return !sent.error;
      },
      // Hang-up follow-up: a normal message first; Meta refuses it outside the 24 h window (website callers who
      // never wrote to us), then the approved "call follow-up" template if it's set up. Logged either way.
      async followUp(call: VoiceCall, text: string) {
        if (!configured() || !call.conversationId) return "not_sent";
        const plain = await sendAndRecord(deps, call.conversationId, call.waId, { type: "text", text });
        let how: "sent" | "template" | "not_sent" = plain.error ? "not_sent" : "sent";
        const tpl = RT.templates["notify.passenger.call_followup"];
        if (how === "not_sent" && tpl) {
          const first = (call.name ?? "").trim().split(/\s+/)[0] || "👋";
          const t = await sendAndRecord(deps, call.conversationId, call.waId, { type: "template", name: tpl.name, language: tpl.language, params: [first] });
          if (!t.error) how = "template";
        }
        log({ level: how === "not_sent" ? "warn" : "info", where: "call-followup", channel: call.channel, how });
        return how;
      },
    }, body ?? {});
    if (r.status >= 400) log({ level: "warn", voiceTool: r.status, action: body?.action, via: fish ? "fish" : "livekit" });
    return json(r.status, r.body);
  }

  // --- WhatsApp voice call actions from the booking desk
  if (path.endsWith("/call-action")) {
    const user = await staffUser(req);
    if (!user) return json(401, { error: { code: "unauthenticated" } });
    const body = await req.json().catch(() => ({}));
    const r = await callAction(deps, user.id, (op) => staffOf(user.id, op), body ?? {});
    return json(r.status, r.body);
  }

  // --- First admin account from /conexion, behind a one-time setup code (only its hash is stored).
  if (path.endsWith("/bootstrap-admin")) {
    const body = await req.json().catch(() => ({}));
    const email = String(body?.email ?? "").trim().toLowerCase();
    const password = String(body?.password ?? "");
    const code = String(body?.code ?? "").trim().toUpperCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(422, { error: { code: "invalid_email" } });
    if (password.length < 10) return json(422, { error: { code: "weak_password" } });
    const hash = await sha256Hex(`setup:${code}`);
    if (!(await rpc<boolean>("setup_code_valid", { p_code_hash: hash }).catch(() => false))) return json(403, { error: { code: "invalid_code" } });
    const { error } = await db.auth.admin.createUser({ email, password, email_confirm: true });
    if (error && !/already|registered|exists/i.test(error.message)) return json(400, { error: { code: "create_failed", message: error.message } });
    if (!(await rpc<boolean>("setup_code_redeem", { p_code_hash: hash, p_email: email }).catch(() => false))) return json(403, { error: { code: "invalid_code" } });
    await rpc("setup_grant_admin", { p_email: email });
    log({ level: "info", msg: "admin created from /conexion", existing: !!error });
    return json(200, { ok: true, existing: !!error });
  }

  // --- WhatsApp connection setup (Graph API with the stored token; the token never leaves the server).
  // Admin login for every step; the outbox key (server-to-server) for the steps that need no code or PIN.
  if (path.endsWith("/setup")) {
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action ?? "") as SetupAction;
    let userId: string | null = null;
    const user = await staffUser(req);
    if (user) {
      const { data } = await db.from("memberships").select("role").eq("user_id", user.id).eq("active", true).eq("role", "admin");
      if (!data?.length) return json(403, { error: { code: "forbidden" } });
      userId = user.id;
    } else {
      const keyOk = await rpc<boolean>("wa_outbox_key_ok", { p_key: req.headers.get("x-outbox-key") ?? "" }).catch(() => false);
      if (!keyOk) return json(401, { error: { code: "unauthenticated" } });
      if (!["status", "use_number", "webhook", "calling", "templates", "test_send", "flows", "fish_agent", "fish_engine", "driver_line"].includes(action)) return json(403, { error: { code: "admin_required" } });
    }
    await Promise.all([refreshRuntime(true), SEC.refresh(true)]);
    // Driver line: send this number's webhooks to SoyTuTaxi and remember it as the drivers' number.
    if (action === "driver_line") {
      const phone = String(body?.args?.phoneNumberId ?? "").replace(/\D/g, ""), waba = String(body?.args?.wabaId ?? "").replace(/\D/g, "");
      if (!phone || !waba) return json(422, { error: { code: "phone_and_waba_required" } });
      if (phone === RT.phoneId) return json(422, { error: { code: "same_as_passenger_line" } });
      const g = graph(sec("WHATSAPP_ACCESS_TOKEN"));
      const sub = await g("POST", `${waba}/subscribed_apps`);
      if (!sub.ok) return json(400, { error: { code: "meta_error", step: "subscribe_app", meta: sub.data?.error ?? null } });
      if (!sec("WHATSAPP_VERIFY_TOKEN")) { await rpc("secrets_ensure_verify_token", {}).catch(() => false); await SEC.refresh(true); }
      const hook = await g("POST", phone, { webhook_configuration: { override_callback_uri: `${SUPABASE_URL.replace(/\/$/, "")}/functions/v1/whatsapp`, verify_token: sec("WHATSAPP_VERIFY_TOKEN") } });
      if (!hook.ok) return json(400, { error: { code: "meta_error", step: "override_callback", meta: hook.data?.error ?? null } });
      const info = await g("GET", `${phone}?fields=display_phone_number,verified_name,status,webhook_configuration`);
      await rpc("wa_runtime_set", { p_phone: null, p_waba: null, p_templates: { "line.driver": { name: phone, language: waba } }, p_user: userId });
      await refreshRuntime(true);
      log({ level: "info", setup: "driver_line", phone, by: userId ? "admin" : "server" });
      return json(200, { ok: true, driverLine: { phoneNumberId: phone, wabaId: waba, number: info.data?.display_phone_number ?? null, webhook: info.data?.webhook_configuration ?? null } });
    }
    // Calls put through to the on-call WhatsApp: interpreted English ↔ Spanish, or not.
    if (action === "transfer_translate") {
      const on = body?.args?.on === true;
      await rpc("wa_runtime_set", { p_phone: null, p_waba: null, p_templates: { "transfer.translate": { name: "whatsapp", language: on ? "on" : "off" } }, p_user: userId });
      await refreshRuntime(true);
      log({ level: "info", setup: action, on, by: userId ? "admin" : "server" });
      return json(200, { ok: true, transferTranslate: on });
    }
    // Sofía on Fish: create/refresh the agent (voice copied from BCU's BA agent), or switch it off/on.
    if (action === "fish_agent" || action === "fish_engine") {
      const cur = RT.templates["fish.agent"];
      let agentId = cur?.name ?? null, on = cur ? cur.language !== "fish-off" : false, result: Record<string, unknown> = {};
      if (action === "fish_agent") {
        const key = sec("FISH_AUDIO_API_KEY");
        if (!key) return json(503, { error: { code: "fish_key_missing" } });
        try {
          const r = await setupFishAgent({ key, toolUrl: `${SUPABASE_URL.replace(/\/$/, "")}/functions/v1/whatsapp/fish-tool`, existingAgentId: agentId });
          agentId = r.agentId; on = true;
          if (r.toolErrors.length) log({ level: "warn", setup: "fish_agent", toolErrors: r.toolErrors.join(" | ").slice(0, 2000) });
          log({ level: "info", setup: "fish_agent", latency: r.latency });
          result = { agentId: r.agentId, tools: r.toolIds.length, version: r.version, created: r.created,
            revision: r.revision, revisionNote: r.revisionNote, toolsUpdated: r.toolsUpdated, toolsFailed: r.toolsFailed,
            toolError: r.toolErrors[0] ?? null, latency: r.latency,
            updatedAt: new Date().toISOString(),
            voice: { voice_id: r.voice?.voice_id ?? null, engine: r.voice?.engine ?? null, speaking_language: r.voice?.speaking_language ?? null } };
        } catch (e) {
          const err = e as Error & { status?: number; path?: string; data?: unknown };
          log({ level: "warn", setup: "fish_agent", status: err.status, path: err.path, data: JSON.stringify(err.data ?? null).slice(0, 600) });
          return json(502, { error: { code: "fish_error", status: err.status ?? null, step: err.path ?? null, detail: JSON.stringify(err.data ?? err.message).slice(0, 600) } });
        }
      } else {
        if (!agentId) return json(409, { error: { code: "fish_agent_missing" } });
        on = body?.args?.on !== false;
      }
      // fish.revision: the agent revision last published and when (the Central shows it; failed tools keep it unconfirmed).
      const rev = action === "fish_agent" && result && !(result.toolsFailed as string[]).length
        ? { "fish.revision": { name: String(result.revision), language: String(result.updatedAt) } } : {};
      await rpc("wa_runtime_set", { p_phone: null, p_waba: null, p_templates: { "fish.agent": { name: agentId, language: on ? "fish" : "fish-off" }, ...rev }, p_user: userId });
      await refreshRuntime(true);
      log({ level: "info", setup: action, on, by: userId ? "admin" : "server" });
      const fr = RT.templates["fish.revision"];
      return json(200, { ok: true, fish: { agentId, on, revision: Number(fr?.name) || null, revisionAt: fr?.language ?? null,
        latestRevision: AGENT_REVISION, latestNote: AGENT_REVISION_NOTE }, ...result });
    }
    // No verify token yet? The server makes one (Vault); it's sent to Meta by the webhook step, never shown.
    if (action === "webhook" && !sec("WHATSAPP_VERIFY_TOKEN")) {
      await rpc("secrets_ensure_verify_token", {}).catch(() => false);
      await SEC.refresh(true);
    }
    const r = await runSetup(action, body?.args ?? {}, {
      token: sec("WHATSAPP_ACCESS_TOKEN"), callbackUrl: `${SUPABASE_URL.replace(/\/$/, "")}/functions/v1/whatsapp`,
      verifyToken: sec("WHATSAPP_VERIFY_TOKEN"), wabaId: RT.wabaId, phoneNumberId: RT.phoneId, appSecret: sec("WHATSAPP_APP_SECRET"),
    }, graph(sec("WHATSAPP_ACCESS_TOKEN")));
    if (r.save) {
      await rpc("wa_runtime_set", { p_phone: r.save.phoneNumberId ?? null, p_waba: r.save.wabaId ?? null,
        p_templates: r.save.templates ?? null, p_user: userId });
      await refreshRuntime(true);
    }
    log({ level: r.ok ? "info" : "warn", setup: action, ok: r.ok, by: userId ? "admin" : "server" });
    return json(r.status, { ...r.body, secrets: { accessToken: !!sec("WHATSAPP_ACCESS_TOKEN"), appSecret: !!sec("WHATSAPP_APP_SECRET"), verifyToken: !!sec("WHATSAPP_VERIFY_TOKEN"),
      liveKit: !!(sec("LIVEKIT_URL") && sec("LIVEKIT_API_KEY") && sec("LIVEKIT_API_SECRET")), ai: !!sec("AI_API_KEY"),
      fish: !!sec("FISH_AUDIO_API_KEY"), google: !!sec("GOOGLE_MAPS_API_KEY"), flights: !!(sec("AVIATIONSTACK_API_KEY") || sec("FLIGHTS_API_KEY")) },
      fish: RT.templates["fish.agent"] ? { agentId: RT.templates["fish.agent"].name, on: RT.templates["fish.agent"].language === "fish",
        revision: Number(RT.templates["fish.revision"]?.name) || null, revisionAt: RT.templates["fish.revision"]?.language ?? null,
        latestRevision: AGENT_REVISION, latestNote: AGENT_REVISION_NOTE } : null,
      transferTranslate: transferTranslateOn(),
      onCallWhatsApp: !!(RT.templates["transfer.whatsapp"]?.name && RT.templates["transfer.whatsapp"]?.language !== "off"),
      connected: { phoneNumberId: RT.phoneId || null, wabaId: RT.wabaId || null, templates: Object.keys(RT.templates).length } });
  }

  // --- A desk agent takes a call Sofía is transferring: joins the call's LiveKit room from the browser.
  if (path.endsWith("/call-join")) {
    const user = await staffUser(req);
    if (!user) return json(401, { error: { code: "unauthenticated" } });
    const lk = { url: sec("LIVEKIT_URL"), apiKey: sec("LIVEKIT_API_KEY"), apiSecret: sec("LIVEKIT_API_SECRET") };
    if (!lk.url || !lk.apiKey || !lk.apiSecret) return json(503, { error: { code: "voice_not_configured" } });
    const body = await req.json().catch(() => ({}));
    const { data: row } = await db.from("wa_calls").select("operator_id").eq("id", String(body?.callId ?? "")).maybeSingle();
    if (!row) return json(404, { error: { code: "call_not_found" } });
    if (!(await staffOf(user.id, row.operator_id))) return json(403, { error: { code: "forbidden" } });
    const c = await waDb.callTransferClaim!(String(body.callId), user.id);
    if (!c || !c.bot_room) return json(409, { error: { code: "transfer_taken" } });
    // stt_translate: the "Traducir" switch (voice-agent/soytutaxi_translate.py interprets English ↔ Spanish while it's
    // "on"); the desk can flip it during the call, so it may update its own attributes.
    const token = await mintLiveKitToken({ apiKey: lk.apiKey, apiSecret: lk.apiSecret, identity: `desk-${user.id}`,
      name: `Central (${user.email?.split("@")[0] ?? "staff"})`, room: c.bot_room, canPublish: true, ttlSeconds: 3600, metadata: { kind: "desk" },
      attributes: { stt_translate: body?.translate === true ? "on" : "off" }, canUpdateOwnMetadata: true });
    return json(200, { url: lk.url, token, room: c.bot_room });
  }

  // --- Driver registration -------------------------------------------------------------------------------------
  // POST /driver-claim {token, email, password}: the driver opened their invitation link and sets up their login.
  if (path.endsWith("/driver-claim")) {
    const body = await req.json().catch(() => ({}));
    const token = String(body?.token ?? "");
    const email = String(body?.email ?? "").trim().toLowerCase();
    const password = String(body?.password ?? "");
    if (!/^[0-9a-f]{64}$/.test(token)) return json(410, { error: { code: "invalid_invite" } });
    const hash = await sha256Hex(`driver-invite:${token}`);
    const inv = await rpc<{ driverId: string; name: string } | null>("driver_invite_peek", { p_token_hash: hash }).catch(() => null);
    if (!inv) return json(410, { error: { code: "invalid_invite", message: "El link venció o ya se usó. Pedí uno nuevo a la central." } });
    if (body?.peek) return json(200, { name: inv.name });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(422, { error: { code: "invalid_email" } });
    if (password.length < 8) return json(422, { error: { code: "weak_password", message: "La contraseña tiene que tener 8 caracteres o más." } });
    const { data: created, error } = await db.auth.admin.createUser({ email, password, email_confirm: true });
    if (error || !created?.user) {
      const taken = /already|exists|registered/i.test(error?.message ?? "");
      return json(taken ? 409 : 500, { error: { code: taken ? "email_in_use" : "signup_failed", message: taken ? "Ya hay una cuenta con ese email." : undefined } });
    }
    try { await rpc("driver_invite_claim", { p_token_hash: hash, p_user: created.user.id, p_email: email }); }
    catch { return json(410, { error: { code: "invalid_invite" } }); }
    log({ level: "info", driverClaim: inv.driverId });
    return json(200, { ok: true, name: inv.name });
  }

  // POST /driver-signup: "Quiero ser chofer". The application waits for dispatch to approve it.
  if (path.endsWith("/driver-signup")) {
    const body = await req.json().catch(() => ({}));
    const name = String(body?.name ?? "").trim().slice(0, 120);
    const phone = "+" + String(body?.whatsapp ?? "").replace(/\D/g, "");
    const email = String(body?.email ?? "").trim().toLowerCase();
    const password = String(body?.password ?? "");
    const plate = String(body?.plate ?? "").toUpperCase().replace(/\s/g, "");
    const vehicleClass = String(body?.vehicleClass ?? "");
    if (name.length < 3) return json(422, { error: { code: "invalid_name" } });
    if (!/^\+[1-9][0-9]{7,14}$/.test(phone)) return json(422, { error: { code: "invalid_phone" } });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(422, { error: { code: "invalid_email" } });
    if (password.length < 8) return json(422, { error: { code: "weak_password", message: "La contraseña tiene que tener 8 caracteres o más." } });
    if (!/^[A-Z0-9-]{5,10}$/.test(plate)) return json(422, { error: { code: "invalid_plate" } });
    const cfg = await deps.config();
    // Light abuse guard: at most 30 applications an hour, and one per WhatsApp number.
    const since = new Date(Date.now() - 3600_000).toISOString();
    const { count } = await db.from("drivers").select("id", { count: "exact", head: true }).eq("source", "signup").gte("created_at", since);
    if ((count ?? 0) >= 30) return json(429, { error: { code: "too_many", message: "Probá de nuevo en un rato." } });
    const { data: dup } = await db.from("drivers").select("id").eq("operator_id", cfg.operatorId).eq("whatsapp_e164", phone).maybeSingle();
    if (dup) return json(409, { error: { code: "phone_in_use", message: "Ese WhatsApp ya está registrado. Escribile a la central." } });
    const { data: created, error } = await db.auth.admin.createUser({ email, password, email_confirm: true });
    if (error || !created?.user) {
      const taken = /already|exists|registered/i.test(error?.message ?? "");
      return json(taken ? 409 : 500, { error: { code: taken ? "email_in_use" : "signup_failed", message: taken ? "Ya hay una cuenta con ese email." : undefined } });
    }
    try {
      await rpc("driver_signup", { p_operator: cfg.operatorId, p_user: created.user.id, p_email: email, p_full_name: name,
        p_whatsapp: phone, p_vehicle_class: vehicleClass, p_plate: plate, p_vehicle_desc: String(body?.vehicleDesc ?? "").slice(0, 120) || null });
    } catch (e) {
      const c = String((e as { code?: string })?.code ?? "signup_failed");
      await db.auth.admin.updateUserById(created.user.id, { ban_duration: "876000h" }).catch(() => {});   // unused login: lock it
      return json(c === "vehicle_in_use" || c === "phone_in_use" ? 409 : 422, { error: { code: c } });
    }
    log({ level: "info", driverSignup: true });
    return json(200, { ok: true });
  }

  // POST /driver-notify {driverId, kind: "invite"|"approved", link}: dispatch sends the driver their invitation or
  // the good news on WhatsApp (a normal message inside 24 h of their last message, the approved template otherwise).
  if (path.endsWith("/driver-notify")) {
    const user = await staffUser(req);
    if (!user) return json(401, { error: { code: "unauthenticated" } });
    const body = await req.json().catch(() => ({}));
    const kind = body?.kind === "approved" ? "approved" : body?.kind === "invite" ? "invite" : null;
    const link = String(body?.link ?? "");
    if (!kind || !body?.driverId || !link.startsWith(PUBLIC_APP_URL)) return json(400, { error: { code: "invalid_request" } });
    const { data: d } = await db.from("drivers").select("id, operator_id, full_name, whatsapp_e164").eq("id", body.driverId).maybeSingle();
    if (!d) return json(404, { error: { code: "driver_not_found" } });
    if (!(await staffOf(user.id, d.operator_id))) return json(403, { error: { code: "forbidden" } });
    const wa = String(d.whatsapp_e164 ?? "").replace(/\D/g, "");
    if (wa.length < 8) return json(422, { error: { code: "no_phone" } });
    if (!configured()) return json(503, { error: { code: "whatsapp_not_configured" } });
    const first = String(d.full_name).split(" ")[0];
    // Drivers are told on the driver line only (kept separate from the passengers' number).
    const line = deps.driverLine;
    if (line) {
      const seen = await deps.db.driverLineSeen!(d.operator_id, wa).catch(() => null);
      const inWin = !!seen && Date.now() - new Date(seen).getTime() < 24 * 3600_000;
      const tpl = RT.templates[kind === "invite" ? "notify.driver.invite" : "notify.driver.approved"];
      const lm: Outbound | null = inWin ? { type: "text", text: kind === "invite"
          ? `Hola ${first} 👋 Te sumamos como chofer de *SoyTuTaxi*. Creá tu acceso a la app de choferes acá:\n${link}\n\nEl link vence en 7 días.`
          : `¡Hola ${first}! 🎉 Tu solicitud para manejar con *SoyTuTaxi* fue aprobada. Mandá tu ubicación 📍 a este número para empezar a recibir viajes, o entrá a la app:\n${link}` }
        : tpl ? { type: "template", name: tpl.name, language: tpl.language, params: [first, link] } : null;
      if (!lm) return json(409, { error: { code: "template_missing" } });
      const r = await line.sender.send(wa, lm);
      if (r.error) return json(502, { error: { code: /template|132001|132000/i.test(r.error) && !inWin ? "template_not_approved" : "send_failed", message: r.error } });
      return json(200, { ok: true, mode: inWin ? "text" : "template", via: "driver_line" });
    }
    const convId = await deps.db.openConversationForNotify(d.operator_id, wa);
    if (!convId) return json(500, { error: { code: "conversation_failed" } });
    const { data: c } = await db.from("wa_conversations").select("wa_id, last_inbound_at").eq("id", convId).maybeSingle();
    const open = !!c?.last_inbound_at && Date.now() - new Date(c.last_inbound_at).getTime() < 24 * 3600_000;
    let m: Outbound;
    if (open) {
      m = { type: "text", text: kind === "invite"
        ? `Hola ${first} 👋 Te sumamos como chofer de *SoyTuTaxi*. Creá tu acceso a la app de choferes acá:\n${link}\n\nEl link vence en 7 días.`
        : `¡Hola ${first}! 🎉 Tu solicitud para manejar con *SoyTuTaxi* fue aprobada. Entrá a la app de choferes y activá tu turno para recibir viajes:\n${link}` };
    } else {
      const tpl = RT.templates[kind === "invite" ? "notify.driver.invite" : "notify.driver.approved"];
      if (!tpl) return json(409, { error: { code: "template_missing" } });
      m = { type: "template", name: tpl.name, language: tpl.language, params: [first, link] };
    }
    const r = await sendAndRecord(deps, convId, c?.wa_id ?? wa, m, user.id);
    if (r.error) return json(502, { error: { code: /template/i.test(r.error) && !open ? "template_not_approved" : "send_failed", message: r.error } });
    return json(200, { ok: true, mode: open ? "text" : "template" });
  }

  // --- Staff message to a booking's passenger (from the booking in Despacho). Inside 24 h of the passenger's last
  //     message it's a normal message; otherwise it goes as the approved "stt_staff_message" template.
  if (path.endsWith("/staff-message")) {
    const user = await staffUser(req);
    if (!user) return json(401, { error: { code: "unauthenticated" } });
    const body = await req.json().catch(() => ({}));
    const text = String(body?.text ?? "").trim();
    if (!body?.bookingId || !text || text.length > 900) return json(400, { error: { code: "invalid_request" } });
    const { data: b } = await db.from("dispatch_booking_rows").select("id, operator_id, reference, passenger_phone").eq("id", body.bookingId).maybeSingle();
    if (!b) return json(404, { error: { code: "booking_not_found" } });
    if (!(await staffOf(user.id, b.operator_id))) return json(403, { error: { code: "forbidden" } });
    const wa = String(b.passenger_phone ?? "").replace(/\D/g, "");
    if (wa.length < 8) return json(422, { error: { code: "no_phone", message: "La reserva no tiene teléfono." } });
    if (!configured()) return json(503, { error: { code: "whatsapp_not_configured" } });
    const convId = await deps.db.openConversationForNotify(b.operator_id, wa);
    if (!convId) return json(500, { error: { code: "conversation_failed" } });
    const { data: c } = await db.from("wa_conversations").select("id, wa_id, last_inbound_at").eq("id", convId).maybeSingle();
    const open = !!c?.last_inbound_at && Date.now() - new Date(c.last_inbound_at).getTime() < 24 * 3600_000;
    let m: Outbound;
    if (open) m = { type: "text", text };
    else {
      const tpl = RT.templates["notify.staff.message"];
      if (!tpl) return json(409, { error: { code: "template_missing", message: "Falta la plantilla stt_staff_message (Conexión → plantillas)." } });
      m = { type: "template", name: tpl.name, language: tpl.language, params: [b.reference, text.replace(/\s+/g, " ").slice(0, 900)] };
    }
    const r = await sendAndRecord(deps, convId, c?.wa_id ?? wa, m, user.id);
    if (r.error) {
      const pending = /132001|132000|template/i.test(r.error) && !open;
      return json(502, { error: { code: pending ? "template_not_approved" : "send_failed",
        message: pending ? "El pasajero no escribió en las últimas 24 h y la plantilla todavía no está aprobada por Meta." : r.error } });
    }
    return json(200, { id: r.id, conversationId: convId, mode: open ? "text" : "template" });
  }

  // --- Staff reply from the inbox
  if (path.endsWith("/staff-send")) {
    const user = await staffUser(req);
    if (!user) return json(401, { error: { code: "unauthenticated" } });
    const u = { user };
    const body = await req.json().catch(() => ({}));
    const text = String(body?.text ?? "").trim();
    if (!body?.conversationId || !text || text.length > 4000) return json(400, { error: { code: "invalid_request" } });
    const { data: c } = await db.from("wa_conversations").select("id, operator_id, wa_id, last_inbound_at").eq("id", body.conversationId).maybeSingle();
    if (!c) return json(404, { error: { code: "conversation_not_found" } });
    if (!(await staffOf(u.user.id, c.operator_id))) return json(403, { error: { code: "forbidden" } });
    if (!c.last_inbound_at || Date.now() - new Date(c.last_inbound_at).getTime() > 24 * 3600_000) {
      return json(409, { error: { code: "window_closed", message: "Más de 24 h sin mensajes del cliente: WhatsApp sólo permite plantillas aprobadas." } });
    }
    if (!configured()) return json(503, { error: { code: "whatsapp_not_configured" } });
    const r = await sendAndRecord(deps, c.id, c.wa_id, { type: "text", text }, u.user.id);
    return r.error ? json(502, { error: { code: "send_failed", message: r.error } }) : json(200, { id: r.id });
  }

  // --- Meta webhook
  const raw = await req.text();
  const secret = sec("WHATSAPP_APP_SECRET");
  if (!secret) return json(503, { error: { code: "whatsapp_not_configured" } });
  if (!(await verifySignature(raw, req.headers.get("x-hub-signature-256"), secret))) {
    log({ level: "warn", msg: "bad signature" });
    return json(401, { error: { code: "bad_signature" } });
  }
  let parsed, body;
  try { body = JSON.parse(raw); parsed = parseWebhook(body); } catch { return json(400, { error: { code: "bad_payload" } }); }
  // What Meta sent (event kinds only, no content): helps tell a lost tap from a template/status notice.
  try {
    const fields = (body?.entry ?? []).flatMap((e: { changes?: { field?: string; value?: { messages?: { type?: string }[] } }[] }) =>
      (e.changes ?? []).map((c) => [c.field, ...(c.value?.messages ?? []).map((m) => m.type)].filter(Boolean).join(":")));
    log({ level: "info", webhookIn: fields, msgs: parsed.messages.length, statuses: parsed.statuses.length, calls: parsed.calls.length });
  } catch { /* logging only */ }
  const expected = RT.phoneId, driverLineId = RT.templates["line.driver"]?.name;
  if (expected && parsed.phoneNumberId && parsed.phoneNumberId !== expected && parsed.phoneNumberId !== driverLineId) return json(200, { ignored: "other_number" });

  // Acknowledge fast (Meta retries slow webhooks); work continues in the background.
  background(processWebhook(parsed, deps).then((r) => r.handled && log({ level: "info", webhook: r }))
    .catch((e) => log({ level: "error", msg: String(e?.message ?? e) })));
  return json(200, { ok: true });
});
