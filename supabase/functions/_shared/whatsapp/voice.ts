// WhatsApp voice bot: routing calls to the LiveKit agent (Fish Audio voice, BCU server) and the tools the
// agent may use. The agent never touches the database: every tool call comes back here with a per-call
// token, and quotes/bookings go through the same computeQuote / create_booking_from_quote as the website.
// The caller's phone number always comes from the call record, never from the AI.

import { canonicalJson, deriveStatusToken, hmacBase64Url, sessionHash, sha256Hex } from "../domain/crypto.ts";
import { routeLabel } from "../domain/route.ts";
import { areaOnly } from "./parse.ts";
import { earliestPickup, needsAdaptedVehicle, needsText, type Needs } from "../domain/special.ts";
import { formatMoney } from "../domain/fare.ts";
import { addMinutes } from "../domain/time.ts";
import type { Direction, Locale, OperatorConfig, PaymentMode } from "../domain/types.ts";
import { ApiError, type CancelTerms, type Store } from "../api/store.ts";
import type { BookingSummary } from "./engine.ts";
import type { Outbound } from "./meta.ts";
import { customerFacts, operatorFacts, type CustomerContext } from "./facts.ts";
import { airportForZone } from "../domain/airports.ts";
import { quoteCity, quoteWithPlace, type Geocoder } from "../geo/google.ts";

// ------------------------------------------------------------------------------------------ tokens
export const voiceToken = (secret: string, providerCallId: string) => hmacBase64Url(secret, `voice:${providerCallId}`);

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ------------------------------------------------------------------------------------------ LiveKit
const enc = new TextEncoder();
const b64url = (data: Uint8Array | string) => {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** Server token for LiveKit's Connector API (room admin + SIP/WhatsApp call grants). */
export async function connectorJwt(apiKey: string, apiSecret: string, now = new Date()) {
  const iat = Math.floor(now.getTime() / 1000);
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iss: apiKey, sub: "soytutaxi-webhook", nbf: iat - 5, iat, exp: iat + 600,
    video: { roomCreate: true, roomAdmin: true }, sip: { call: true, admin: true } }));
  const key = await crypto.subtle.importKey("raw", enc.encode(apiSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}

export interface VoiceBot {
  /** Hand Meta's WebRTC offer to LiveKit's WhatsApp connector, which answers and dispatches the agent. */
  accept(a: { callId: string; sdp: string; room: string; callerPhone: string; attributes: Record<string, string> }): Promise<void>;
  disconnect(callId: string): Promise<void>;
  /** Ring a WhatsApp user from the business number into an existing room (business-initiated call). Returns Meta's call id. */
  dial?(a: { room: string; to: string; identity: string; name: string; ringSeconds: number; attributes?: Record<string, string> }): Promise<string | null>;
  /** The person picked up: hand Meta's WebRTC answer to LiveKit. */
  connect?(callId: string, sdp: string): Promise<void>;
}

export const VOICE_AGENT_NAME = "bcu-taxi";        // the BCU server's LiveKit worker; it routes on bcu_assistant
export const VOICE_ASSISTANT = "soytutaxi";

export function liveKitVoiceBot(cfg: { url: string; apiKey: string; apiSecret: string; phoneNumberId: string; waToken: string },
  fetchImpl: typeof fetch = fetch): VoiceBot {
  const base = cfg.url.replace(/^wss?:/, "https:").replace(/\/$/, "");
  async function call(method: string, body: unknown) {
    const r = await fetchImpl(`${base}/twirp/livekit.Connector/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await connectorJwt(cfg.apiKey, cfg.apiSecret)}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(9000),
    });
    const t = await r.text();
    if (!r.ok) throw new Error(`livekit ${method} ${r.status}: ${t.slice(0, 200)}`);
    return t ? JSON.parse(t) : {};
  }
  return {
    async accept(a) {
      await call("AcceptWhatsAppCall", {
        whatsapp_phone_number_id: cfg.phoneNumberId, whatsapp_api_key: cfg.waToken, whatsapp_cloud_api_version: "23.0",
        whatsapp_call_id: a.callId, sdp: { type: "offer", sdp: a.sdp }, room_name: a.room,
        agents: [{ agent_name: VOICE_AGENT_NAME }],
        participant_identity: `caller-${a.callerPhone.replace(/\D/g, "")}`,
        participant_attributes: a.attributes,
      });
    },
    async disconnect(callId) {
      await call("DisconnectWhatsAppCall", { whatsapp_call_id: callId, whatsapp_api_key: cfg.waToken });
    },
    async dial(a) {
      const r = await call("DialWhatsAppCall", {
        whatsapp_phone_number_id: cfg.phoneNumberId, whatsapp_to_phone_number: a.to.replace(/\D/g, ""), whatsapp_api_key: cfg.waToken,
        whatsapp_cloud_api_version: "23.0", room_name: a.room, participant_identity: a.identity, participant_name: a.name,
        ringing_timeout: `${a.ringSeconds}s`, ...(a.attributes ? { participant_attributes: a.attributes } : {}),
      });
      return r?.whatsapp_call_id ?? r?.whatsappCallId ?? null;
    },
    async connect(callId, sdp) {
      await call("ConnectWhatsAppCall", { whatsapp_call_id: callId, sdp: { type: "answer", sdp } });
    },
  };
}

// ------------------------------------------------------------------------------------------ tools
export interface VoiceCall {
  operatorId: string; providerCallId: string; phone: string; waId: string; name: string | null;
  status: string; handledBy: string; endedAt: string | null; conversationId: string | null;
  /** LiveKit room of a bot-handled call (where a person can be added). */
  botRoom?: string | null;
  /** "web": the call button on a website. The number was typed by the visitor (not verified): new bookings only. */
  channel?: "whatsapp" | "web";
  /** Booking this call made, a callback asked for, or a transfer to a person (no hang-up follow-up then). */
  bookingId?: string | null;
  wantsCallback?: boolean;
  transferRequested?: boolean;
  /** What Sofía noted for the team (leave_note), e.g. the trip details of a callback request. */
  note?: string | null;
}

/** Talk of an airport transfer in a call transcript (Spanish or English). */
const TRIP_TALK = /aeropuerto|ezeiza|aeroparque|reserv|traslado|vuelo|aterriz|\bairport\b|\bbook|\bflight\b|\btaxi\b/i;

/**
 * Hang-up follow-up (1 Dec: a caller hung up just before Sofía finished her booking and nobody contacted her).
 * The text for a WhatsApp to a caller who was booking a trip and left without one; null when none is due:
 * a booking was made, a callback or a person was arranged, or the call was too short to be a booking attempt.
 */
/**
 * Callback follow-up (2 Dec: Nicolás asked for a Córdoba trip without a flight number; Sofía said "el equipo te
 * contacta por WhatsApp" and nothing arrived). When Sofía left a callback request and nothing was booked or put
 * through, the caller gets the trip as noted and is asked to answer in that chat.
 */
export function callbackFollowUp(call: VoiceCall, lang: Locale): string | null {
  if (!call.wantsCallback || call.bookingId || call.transferRequested) return null;
  const first = (call.name ?? "").trim().split(/\s+/)[0] ?? "";
  const note = (call.note ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
  return lang === "en"
    ? `Hi${first ? " " + first : ""}! We got your request from your call with Sofía${note ? `:\n_${note}_` : "."}\n\nA team member will message you here to finish it. If something was missing (for example the flight number), just send it in this chat.`
    : `¡Hola${first ? " " + first : ""}! Recibimos tu pedido de la llamada con Sofía${note ? `:\n_${note}_` : "."}\n\nUna persona del equipo te escribe por acá para terminarlo. Si faltó algún dato (por ejemplo el número de vuelo), mandalo en este chat.`;
}

/** A goodbye in the last lines: the call ended normally (2 Dec: "Se cortó la llamada" after "¡Buena noche, Nicolás!"). */
const CLOSING = /\b(chau|chao|adi[oó]s|hasta luego|buen[ao]s? (d[ií]as?|tardes?|noches?)|buen d[ií]a|que tengas|que est[eé]s|gracias por llamar|bye|goodbye|have a (good|nice|great)|thanks for calling|take care)\b/i;
/** Sofía promised the team would follow up ("te anotamos", "te escriben por WhatsApp"). */
const PROMISED = /\b(te (lo )?anot(o|amos|é)|lo anoto|ya (lo )?anot|qued[oó] registrad|te (contacta|contactan|escrib(e|en|imos))|nuestro equipo te|we'?ll (message|contact|text|write)|a team member will (message|contact|write)|i'?ve noted)\b/i;

export const endedWithGoodbye = (transcript: string): boolean =>
  transcript.split("\n").map((l) => l.trim()).filter(Boolean).slice(-2).some((l) => CLOSING.test(l));

/** Sofía told the caller the team would contact them (her lines only). */
export const sofiaPromisedContact = (transcript: string): boolean =>
  transcript.split("\n").some((l) => /^Sof[ií]a:/.test(l.trim()) && PROMISED.test(l));

export function hangUpFollowUp(call: VoiceCall, transcript: string, lang: Locale): string | null {
  if (call.bookingId || call.wantsCallback || call.transferRequested) return null;
  // Only when the call really dropped: a call that ended with a goodbye didn't "se cortó".
  if (endedWithGoodbye(transcript)) return null;
  const lines = transcript.split("\n").map((l) => l.trim()).filter(Boolean);
  const caller = lines.filter((l) => /^(Cliente|Caller):/i.test(l));
  if (caller.length < 3 || !TRIP_TALK.test(lines.join(" "))) return null;
  const first = (call.name ?? "").trim().split(/\s+/)[0] ?? "";
  return lang === "en"
    ? `Hi${first ? " " + first : ""}! Your call with Sofía ended before we finished your booking. Shall we finish it here? Reply to this message and we'll carry on where we left off.`
    : `¡Hola${first ? " " + first : ""}! Se cortó la llamada con Sofía antes de terminar tu reserva. ¿La terminamos por acá? Respondé este mensaje y seguimos donde quedamos.`;
}

export interface VoiceDeps {
  cfg: OperatorConfig;
  store: Store;
  now: Date;
  secret: string;                  // signs per-call tokens
  /** Google Maps address check (null/absent: addresses taken as said). */
  geocoder?: Geocoder | null;
  /** Live flight status (AviationStack / AeroDataBox). Absent: Sofía asks the caller. */
  flightStatus?(flight: string, localDate: string): Promise<Record<string, unknown> | null>;
  statusTokenSecret: string;
  publicAppUrl: string;
  call(providerCallId: string): Promise<VoiceCall | null>;
  bookingsForPhone(phone: string): Promise<BookingSummary[]>;
  note(providerCallId: string, note: string, callback: boolean): Promise<void>;
  /** Cancellation for the caller's own number; confirm=false returns the terms only. */
  cancel?(phone: string, reference: string, confirm: boolean): Promise<CancelTerms & { cancelled?: boolean }>;
  /** Change one of the caller's bookings to a newly priced quote (same reference); confirm=false only checks. */
  change?(phone: string, reference: string, quoteId: string, sessionHash: string, confirm: boolean): Promise<ChangeResult>;
  /** Ask the Central for a person (a desk agent joins the LiveKit room). */
  transfer?(providerCallId: string, reason: string): Promise<{ ok: boolean }>;
  /** Also ring the on-call person's WhatsApp into this call (they join as "desk-…", so Sofía steps out when they answer). */
  ringStaff?(call: VoiceCall, reason: string): Promise<{ ok: boolean; reason?: string }>;
  /** Memory: what we know about this number (bookings, WhatsApp, previous calls), and saving this call's transcript. */
  customerContext?(phone: string): Promise<CustomerContext | null>;
  saveTranscript?(providerCallId: string, transcript: string): Promise<void>;
  /** The call record shows the booking it made (desk "Llamadas" list). */
  linkBooking?(providerCallId: string, bookingId: string): Promise<void>;
  transferFailed?(providerCallId: string): Promise<void>;
  /** A person answered the transfer (on-call WhatsApp or the Central): sets transfer_taken_at if still empty. */
  transferAnswered?(providerCallId: string, by: string): Promise<void>;
  /** WhatsApp message to the caller (within the 24 h window the call opened). */
  sendWhatsApp(call: VoiceCall, m: Outbound): Promise<boolean>;
  /** Hang-up follow-up: a text, or (outside WhatsApp's 24 h window, e.g. website callers) the approved template. */
  followUp?(call: VoiceCall, text: string): Promise<"sent" | "template" | "not_sent">;
}

export type VoiceResult = { status: number; body: Record<string, unknown> };

export interface ChangeResult {
  reference: string; allowed?: boolean; changed?: boolean; bookingId?: string; driverAssigned: boolean; paid: boolean;
  old: { pickupAt: string; amountMinor: number | null; currency: string | null };
  new: { pickupAt: string; amountMinor: number | null; currency: string | null };
}

const PAY_ES: Record<PaymentMode, [string, string]> = {
  prepaid: ["pago online con link", "online payment link"],
  pay_on_pickup_cash: ["efectivo al chofer", "cash to the driver"],
  pay_on_pickup_card: ["tarjeta al chofer", "card to the driver"],
  account: ["a cuenta (facturación mensual)", "on account (monthly invoice)"],
};

/** "STT-ABC234" → "S T T, A B C 2 3 4" so the voice reads it letter by letter. */
export const spellReference = (ref: string) => {
  const [a, b] = ref.split("-");
  return `${a.split("").join(" ")}, ${(b ?? "").split("").join(" ")}`;
};

function when(iso: string, tz: string, lc: Locale) {
  const l = lc === "en" ? "en-GB" : "es-AR";
  const d = new Date(iso);
  return `${new Intl.DateTimeFormat(l, { timeZone: tz, weekday: "long", day: "numeric", month: "long" }).format(d)}, ${
    new Intl.DateTimeFormat(l, { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d)}`;
}

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const int = (v: unknown) => (Number.isInteger(v) ? (v as number) : typeof v === "string" && /^\d{1,2}$/.test(v) ? Number(v) : NaN);

const PROBLEM: Record<string, [string, string]> = {
  outside_service_area: ["esa zona no está en nuestro servicio", "that area isn't in our service zones"],
  unsupported_airport: ["ese aeropuerto no lo operamos (solo los aeropuertos de la lista)", "we don't serve that airport (only the airports listed)"],
  zone_not_served_from_airport: ["esa zona es de otra ciudad: cada aeropuerto lleva a las zonas de su ciudad", "that area is in another city: each airport serves its own city's areas"],
  invalid_flight: ["el número de vuelo no parece válido", "the flight number doesn't look valid"],
  required: ["falta un dato", "a detail is missing"],
  invalid_date: ["la fecha no es válida", "the date isn't valid"],
  invalid_time: ["la hora no es válida", "the time isn't valid"],
  invalid_count: ["la cantidad de pasajeros o valijas no es válida", "the number of passengers or bags isn't valid"],
  in_past: ["ese horario ya pasó", "that time has already passed"],
  inside_lead_time: ["necesitamos más anticipación", "we need more notice"],
  too_far_ahead: ["es demasiado adelante", "that's too far ahead"],
  vehicle_not_eligible: ["ese vehículo no alcanza para el grupo", "that vehicle is too small for the group"],
};

/** wheelchair: "folding" | "not_folding" | "yes"; wheelchairTransfer: "yes" | "no"; childSeat: true. */
function needsFromArgs(args: Record<string, unknown>): Needs {
  const n: Needs = {}, w = String(args.wheelchair ?? "").toLowerCase(), t = String(args.wheelchairTransfer ?? "").toLowerCase();
  if (["folding", "not_folding", "yes", "true"].includes(w) || ["yes", "no", "true", "false"].includes(t)) {
    n.wheelchair = {
      ...(w === "folding" ? { folding: true } : w === "not_folding" ? { folding: false } : {}),
      ...(t === "yes" || t === "true" ? { transfer: true } : t === "no" || t === "false" ? { transfer: false } : {}),
    };
  }
  if (args.childSeat === true || args.childSeat === "true") n.childSeat = true;
  return n;
}

export async function voiceTool(deps: VoiceDeps, input: Record<string, unknown>): Promise<VoiceResult> {
  const callId = str(input.callId, 300);
  const token = str(input.token, 200);
  if (!callId || !token || !safeEqual(token, await voiceToken(deps.secret, callId))) return { status: 401, body: { error: { code: "unauthenticated" } } };
  const call = await deps.call(callId);
  if (!call || call.handledBy !== "bot") return { status: 404, body: { error: { code: "call_not_found" } } };
  if (call.endedAt && deps.now.getTime() - new Date(call.endedAt).getTime() > 10 * 60_000) return { status: 410, body: { error: { code: "call_over" } } };
  const cfg = deps.cfg;
  const lang: Locale = input.language === "en" ? "en" : "es-AR";
  const L = (es: string, en: string) => (lang === "en" ? en : es);
  const args = (input.args && typeof input.args === "object" ? input.args : {}) as Record<string, unknown>;
  const pc = cfg.policy.config;
  const web = call.channel === "web";
  const webOnly = { status: 200, body: { ok: false, say: L(
    "Desde la web sólo puedo tomar reservas nuevas. Para ver, cambiar o cancelar una reserva, que nos escriba por WhatsApp o lo paso con una persona.",
    "From the website I can only take new bookings. To see, change or cancel a booking, message us on WhatsApp, or I can put you through to a person.") } };

  switch (String(input.action)) {
    case "config": {
      // Web: the number isn't verified, so nothing about that number's bookings or history.
      const bookings = web ? [] : await deps.bookingsForPhone(call.phone);
      const memory = !web && deps.customerContext ? await deps.customerContext(call.phone).catch(() => null) : null;
      return { status: 200, body: {
        ...operatorFacts(cfg, deps.now),
        callerName: call.name, callerPhoneLast4: call.phone.slice(-4),
        // Only bookings still ahead and active: old test bookings stuck in "finding a driver" aren't "upcoming".
        upcomingBookings: bookings.filter((b) => ["requested", "needs_driver", "held", "confirmed"].includes(b.state)
          && new Date(b.pickupAt).getTime() > deps.now.getTime() - 30 * 60_000).map((b) => ({ reference: b.reference, spoken: spellReference(b.reference), state: b.state,
          pickup: when(b.pickupAt, cfg.timezone, "es-AR"), route: routeLabel(b) })),
        customer: customerFacts(memory, cfg, "es-AR"),
      } };
    }

    case "transcript": {
      const transcript = str(args.transcript, 8000);
      await deps.saveTranscript?.(callId, transcript);
      // The call is over: if the caller was booking and left without a booking, offer to finish it on WhatsApp.
      // The transcript arrives without a language: the follow-up is in English if the caller spoke English.
      const said = transcript.split("\n").filter((l) => /^Cliente:/.test(l)).join(" ");
      const english = (said.match(/\b(the|please|thanks|thank you|want|need|from|to the|I'm|my)\b/gi) ?? []).length
        > (said.match(/\b(quiero|por favor|gracias|desde|para|necesito|el|la|mi)\b/gi) ?? []).length;
      const lc: Locale = lang === "en" || english ? "en" : "es-AR";
      // Sofía promised the team would write but saved no note (2 Dec 15:45, Mendoza without a flight number): save
      // the callback now so the team is alerted, and the caller gets the callback message.
      if (!call.bookingId && !call.wantsCallback && !call.transferRequested && sofiaPromisedContact(transcript)) {
        const said = transcript.split("\n").map((l) => l.trim()).filter((l) => /^Cliente:/.test(l))
          .map((l) => l.replace(/^Cliente:\s*/, "")).join(" · ");
        await deps.note(callId, `Sofía le dijo que el equipo le escribe (sin nota). El cliente dijo: ${said.slice(-380)}`.slice(0, 500), true);
        call.wantsCallback = true;
      }
      // Left mid-booking → offer to finish on WhatsApp; a callback request → the trip as noted, the team will write.
      const text = deps.followUp ? hangUpFollowUp(call, transcript, lc) ?? callbackFollowUp(call, lc) : null;
      const followUp = text ? await deps.followUp!(call, text).catch(() => "not_sent" as const) : null;
      return { status: 200, body: { ok: true, ...(followUp ? { followUp } : {}) } };
    }

    case "quote": {
      // More than one car, or a wheelchair that needs an adapted vehicle: a person arranges it (same as WhatsApp).
      const cars = int(args.vehicles ?? 1);
      if (cars >= 2) {
        return { status: 200, body: { ok: false, staff: true, say: L(
          `Para ${cars} autos lo organiza una persona del equipo. Ofrecé pasarle con una persona (transfer_to_person) o dejar una nota con callback que diga cuántos autos, cuántas personas en cada uno, el recorrido, el día y la hora.`,
          `${cars} cars are arranged by a team member. Offer to put them through to a person (transfer_to_person) or leave a note with callback saying how many cars, how many people in each, the route, day and time.`) } };
      }
      const voiceNeeds = needsFromArgs(args);
      if (needsAdaptedVehicle(voiceNeeds)) {
        return { status: 200, body: { ok: false, staff: true, say: L(
          "Una silla de ruedas que no se pliega, o un pasajero que no puede pasar al asiento, necesita un vehículo adaptado: lo organiza una persona. Ofrecé pasarle con una persona (transfer_to_person) o dejar nota con callback.",
          "A wheelchair that doesn't fold, or a passenger who can't move to the seat, needs an adapted vehicle: a team member arranges it. Offer transfer_to_person or a note with callback.") } };
      }
      // "Ahora" / "lo antes posible": the earliest time that can be booked replaces the date and time.
      const asap = args.asap === true || args.asap === "true";
      if (asap) Object.assign(args, earliestPickup(deps.now, pc.lead_time_minutes, cfg.timezone));
      // City trips (two addresses, priced by road distance) or airport transfers (airport + zone).
      const city = args.direction === "city";
      const direction = city ? "city" : args.direction === "from_airport" || args.direction === "to_airport" ? (args.direction as Direction) : null;
      const zone = cfg.zones.find((z) => z.active && (z.code === str(args.zone) || z.name.toLowerCase() === str(args.zone).toLowerCase()));
      if (!direction) return { status: 200, body: { ok: false, problems: [L("falta saber si es desde o hacia el aeropuerto, o un viaje dentro de la ciudad", "need to know if it's from or to the airport, or a trip within the city")] } };
      const geo = deps.geocoder ?? null;
      // City trip from only a neighbourhood ("de Palermo"): no price until the street and number (or the place) of the
      // pickup is known; a car needs a door. Same as the WhatsApp chat.
      if (city) {
        // Only the pickup: a drop-off neighbourhood is enough (priced to its centre; the door is sorted on the way).
        for (const [which, text] of [["pickup", str(args.address)]] as const) {
          const area = text ? areaOnly(text, cfg.zones.map((z) => z.name)) : null;
          if (area) {
            return { status: 200, body: { ok: false, askExactAddress: { which, area }, say: L(
              `${which === "pickup" ? "La partida" : "El destino"} es solo un barrio (${area}). Preguntá en qué calle y altura, o qué lugar de ${area} (un hotel, un restaurante…), y llamá a get_quote de nuevo con esa dirección.`,
              `The ${which} is only a neighbourhood (${area}). Ask for the street and number, or which place in ${area} (a hotel, a restaurant…), and call get_quote again with that address.`) } };
          }
        }
      }
      // An airport not said but a zone of a city with one airport (Godoy Cruz → MDZ): that airport.
      const airportCode = city ? "" : str(args.airport, 3).toUpperCase() || (zone ? airportForZone(cfg, zone.code)?.iata ?? "" : "");
      const journey = {
        direction, airport: airportCode, zoneCode: zone?.code ?? str(args.zone, 40),
        place: { text: str(args.address), lat: null, lng: null }, date: str(args.date, 10), time: str(args.time, 5),
        ...(city ? { dropoff: { text: str(args.dropoffAddress) } } : {}),
        flightDesignator: direction === "from_airport" ? str(args.flight, 10) || null : null,
        // Arrivals: a pickup time the caller asked for ("pasanos a buscar a las 8:15"); used when after the landing.
        pickupTime: direction === "from_airport" && /^\d{1,2}:\d{2}$/.test(str(args.pickupTime, 5)) ? str(args.pickupTime, 5).padStart(5, "0") : null,
        passengers: int(args.passengers), largeBags: int(args.largeBags), carryOn: int(args.carryOn ?? 0),
        vehicleClass: str(args.vehicleClass, 30) || null, locale: lang,
      };
      const placed = city
        ? await quoteCity(journey, cfg, { now: deps.now }, geo, !!args.addressConfirmed)
        // A neighbourhood that isn't a zone ("Caballito") still helps the map find a short address.
        : await quoteWithPlace(journey, cfg, { now: deps.now }, geo, zone?.name ?? (str(args.zone, 40) || undefined));
      if (city && geo && !args.addressConfirmed) {
        const end = !placed.found ? "address" : !(placed as { dropoffFound?: unknown }).dropoffFound ? "dropoff_address" : null;
        const sug = end === "address" ? placed.suggestion : end ? (placed as { dropoffSuggestion?: string | null }).dropoffSuggestion : null;
        if (end) {
          const which = end === "address" ? L("la dirección de origen", "the pickup address") : L("la dirección de destino", "the drop-off address");
          return { status: 200, body: { ok: false, addressNotFound: true, which: end, ...(sug ? { didYouMean: sug } : {}), problems: [sug
            ? L(`${which}: esa altura no figura en el mapa, pero está «${sug}». Preguntá «¿Quisiste decir ${sug}?»; si dice que sí, llamá a get_quote con esa dirección.`,
                `${which}: that number isn't on the map, but "${sug}" is. Ask "Did you mean ${sug}?"; if yes, call get_quote with that address.`)
            : L(`no encontré ${which} en el mapa: pedí calle y altura (o el nombre del lugar) y el barrio. Si insiste, volvé a llamar con address_confirmed=true (lo cotiza el equipo).`,
                `couldn't find ${which} on the map: ask for the street and number (or the place's name) and the area. If they insist, call again with address_confirmed=true (the team will price it).`)] } };
        }
      }
      // Not on the map: ask for street and number (or hotel name) once; if the caller insists, price it as said.
      if (!city && geo && !placed.found && placed.suggestion && !args.addressConfirmed) {
        return { status: 200, body: { ok: false, addressNotFound: true, didYouMean: placed.suggestion, problems: [L(
          `esa altura no figura en el mapa, pero está «${placed.suggestion}». Preguntá «¿Quisiste decir ${placed.suggestion}?». Si dice que sí, llamá a get_quote con esa dirección; si no, pedí la calle y la altura de nuevo, número por número. Si insiste en lo que dijo, address_confirmed=true`,
          `that house number isn't on the map, but "${placed.suggestion}" is. Ask "Did you mean ${placed.suggestion}?". If yes, call get_quote with that address; if not, ask for the street and number again, digit by digit. If they insist on what they said, address_confirmed=true`)] } };
      }
      if (!city && geo && !placed.found && !args.addressConfirmed) {
        return { status: 200, body: { ok: false, addressNotFound: true, problems: [L(
          "no encontré esa dirección en el mapa: pedí calle y altura (o el nombre del hotel) y el barrio. Si el pasajero insiste en esa dirección, volvé a llamar a get_quote con address_confirmed=true",
          "couldn't find that address on the map: ask for the street and number (or the hotel's name) and the area. If the caller insists on it, call get_quote again with address_confirmed=true")] } };
      }
      const r = placed.result;
      if (r.kind === "invalid") {
        return { status: 200, body: { ok: false, problems: r.errors.map((e) => `${e.field}: ${(PROBLEM[e.code] ?? [e.code, e.code])[lang === "en" ? 1 : 0]}`),
          hint: pc.lead_time_minutes > 0
            ? L(`Recordá: mínimo ${Math.round(pc.lead_time_minutes / 60)} h de anticipación y hasta ${pc.max_advance_days} días.`,
                `Remember: at least ${Math.round(pc.lead_time_minutes / 60)} h notice and up to ${pc.max_advance_days} days ahead.`)
            : L(`Se puede reservar para cualquier horario desde ahora y hasta ${pc.max_advance_days} días.`,
                `Any time from now on, up to ${pc.max_advance_days} days ahead.`) } };
      }
      if (r.kind === "manual") {
        return { status: 200, body: { ok: false, manual: true,
          say: L("Ese viaje lo cotiza una persona del equipo. Ofrecé que lo llamen por WhatsApp y usá note con callback.",
                 "A team member has to quote this trip. Offer a WhatsApp callback and use note with callback.") } };
      }
      const expiresAt = addMinutes(deps.now, pc.quote_expiry_minutes).toISOString();
      const { id } = await deps.store.insertQuote({
        operatorId: cfg.operatorId, sessionHash: await sessionHash(`voice:${callId}`), source: "voice", kind: "priced",
        journey: r.journey, vehicleClass: r.vehicleClass, fare: r.fare, policyId: cfg.policy.id, manualReasons: [], expiresAt,
      });
      const label = (code: string) => { const v = cfg.vehicleClasses.find((x) => x.code === code); return v ? (lang === "en" ? v.labelEn : v.labelEs) : code; };
      return { status: 200, body: {
        ok: true, quoteId: id, price: formatMoney(r.fare.totalMinor, r.fare.currency, lang), demoFare: r.fare.isDemo,
        // What Google found: read it back so the caller confirms the exact place.
        address: placed.found?.label ?? null,
        ...(city ? { dropoffAddress: (placed as { dropoffFound?: { label: string } | null }).dropoffFound?.label ?? null,
          distanceKm: r.journey.distanceKm ?? null } : {}),
        zone: placed.zoneChangedTo ? cfg.zones.find((z) => z.code === placed.zoneChangedTo)?.name ?? null : undefined,
        zoneNote: placed.zoneChangedTo ? (zone
          ? L("La dirección queda en otra zona: el precio es el de esa zona; decíselo al pasajero.",
              "The address is in another area: the price is for that area; tell the caller.")
          : L("Vamos a esa dirección: el precio es la tarifa fija de la zona más cercana. No digas que no hay servicio.",
              "We go to that address: the price is the fixed fare of the nearest area. Don't say there's no service.")) : undefined,
        vehicle: label(r.vehicleClass), pickup: when(r.journey.pickupAt, cfg.timezone, lang),
        pickupNote: r.journey.flight ? L(`El chofer espera ${r.journey.flight.bufferMinutes} minutos después del aterrizaje programado y sigue el vuelo.`,
          `The driver meets you ${r.journey.flight.bufferMinutes} minutes after the scheduled landing and tracks the flight.`)
          : r.journey.direction === "from_airport" ? (() => {
            // No flight number: booked on the landing time the caller gave; the number can follow on WhatsApp.
            const mins = pc.arrival_buffer_minutes[r.journey.airportIata] ?? 45;
            return L(`Sin número de vuelo: el chofer espera ${mins} minutos después de la hora de aterrizaje que dijo. Decile que mande el número de vuelo por WhatsApp cuando lo tenga, así lo seguimos.`,
              `No flight number: the driver meets them ${mins} minutes after the landing time they gave. Tell them to send the flight number on WhatsApp when they have it, so we can track it.`);
          })() : null,
        otherVehicles: r.options.filter((o) => o.eligible && o.amountMinor !== null && o.code !== r.vehicleClass)
          .map((o) => ({ code: o.code, vehicle: label(o.code), price: formatMoney(o.amountMinor!, o.currency!, lang) })),
        validMinutes: pc.quote_expiry_minutes,
        ...(asap ? { asapNote: pc.lead_time_minutes > 60
          ? L(`Es lo antes posible: pedimos ${Math.round(pc.lead_time_minutes / 60)} h de anticipación. Decíselo; si lo necesita ya, ofrecé pasarle con una persona.`,
              `That's the earliest possible: we need ${Math.round(pc.lead_time_minutes / 60)} h notice. Tell them; if they need it right now, offer a person.`)
          : L("Es lo antes posible. Decí la hora.", "That's the earliest possible. Say the time.") } : {}),
        ...(needsText(voiceNeeds) ? { specialRequests: needsText(voiceNeeds, lang === "en" ? "en" : "es"),
          specialNote: L("Leé los pedidos especiales en el resumen y pasalos a book_trip.", "Read the special requests back and pass them to book_trip.") } : {}),
        paymentModes: pc.allowed_payment_modes.map((m) => ({ code: m, say: PAY_ES[m][lang === "en" ? 1 : 0] })),
      } };
    }

    case "book": {
      const quoteId = str(args.quoteId, 40);
      const name = str(args.name, 120);
      const paymentMode = pc.allowed_payment_modes.includes(args.paymentMode as PaymentMode) ? (args.paymentMode as PaymentMode) : null;
      if (!/^[0-9a-f-]{36}$/.test(quoteId) || name.length < 2 || !paymentMode) {
        return { status: 200, body: { ok: false, say: L("Faltan datos: necesito el precio confirmado, el nombre y la forma de pago.", "Missing details: I need the confirmed price, the name and the payment method.") } };
      }
      const idempotencyKey = `voice:${callId}:${quoteId}`;
      const contact = { name, phone: call.phone, email: null, locale: lang };
      // Special requests go to the driver in Spanish, whatever the call's language, before Sofía's own note.
      const notes = [needsText(needsFromArgs(args), "es"), str(args.notes, 300)].filter(Boolean).join(" · ").slice(0, 400) || null;
      const statusToken = await deriveStatusToken(deps.statusTokenSecret, cfg.operatorId, idempotencyKey);
      try {
        const b = await deps.store.createBooking({
          operatorId: cfg.operatorId, quoteId, sessionHash: await sessionHash(`voice:${callId}`), idempotencyKey,
          requestHash: await sha256Hex(canonicalJson({ quoteId, contact, paymentMode, notes })),
          contact, paymentMode, notes, statusTokenHash: await sha256Hex(statusToken), actorId: null,
          flightExceptionReason: null, requestId: `voice-${callId}`.slice(0, 120),
        });
        if (b.bookingId) await deps.linkBooking?.(callId, b.bookingId).catch(() => undefined);
        const url = `${deps.publicAppUrl.replace(/\/$/, "")}/reserva/${b.reference}?t=${statusToken}`;
        // A second trip booked in the same call, the other way round, is the return trip: link the two.
        let returnOf: string | null = null;
        if (!b.replay && b.bookingId && deps.store.linkReturn) {
          const mine = await deps.bookingsForPhone(call.phone).catch(() => [] as BookingSummary[]);
          const self = mine.find((x) => x.reference === b.reference);
          const out = mine.find((x) => x.reference !== b.reference && x.idempotencyKey.startsWith(`voice:${callId}:`) && (!self || x.direction !== self.direction));
          if (out) {
            const outTok = await deriveStatusToken(deps.statusTokenSecret, cfg.operatorId, out.idempotencyKey);
            if (await deps.store.linkReturn(b.bookingId, out.reference, await sha256Hex(outTok)).catch(() => false)) returnOf = out.reference;
          }
        }
        const sent = b.replay ? true : await deps.sendWhatsApp(call, { type: "text", text: L(
          `✅ *Recibimos tu solicitud ${b.reference}* (por llamada)\n\nTodavía *no está confirmada*: estamos asignando un chofer y te avisamos por acá.\n\nVer estado: ${url}`,
          `✅ *We've received your request ${b.reference}* (by phone)\n\nIt is *not confirmed yet*: we're assigning a driver and will message you here.\n\nStatus: ${url}`) });
        return { status: 200, body: { ok: true, reference: b.reference, spoken: spellReference(b.reference), whatsappSent: sent,
          ...(returnOf ? { returnOf } : {}),
          say: L("La solicitud quedó registrada. No está confirmada hasta que un chofer la acepte; le avisamos por WhatsApp.",
                 "The request is registered. It isn't confirmed until a driver accepts it; we'll let them know on WhatsApp."),
          next: returnOf
            ? L(`Es la vuelta de ${returnOf}: quedaron vinculadas.`, `This is the return of ${returnOf}: the two are linked.`)
            : L("Preguntá si también necesita el viaje de vuelta. Si dice que sí: misma dirección, pasajeros y valijas; pedí la fecha y la hora "
              + "(si vuelve al aeropuerto: a qué hora sale su vuelo, y sugerí que lo busquemos unas 3 horas antes si es internacional o 2 si es de cabotaje, más el viaje; "
              + "si vuelve desde el aeropuerto: número de vuelo y hora programada de llegada). Llamá a get_quote con la dirección al revés, leé el precio, "
              + "y con un sí llamá a book_trip con el mismo nombre y forma de pago: se vincula sola con esta reserva.",
              "Ask if they also need the return trip. If yes: same address, passengers and bags; ask the date and time "
              + "(going back to the airport: what time their flight leaves, and suggest pickup about 3 hours before for international or 2 for domestic, plus the drive; "
              + "coming back from the airport: flight number and scheduled landing time). Call get_quote with the direction reversed, read back the price, "
              + "and after a yes call book_trip with the same name and payment: it links itself to this booking.") } };
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        const msg: Record<string, [string, string]> = {
          quote_expired: ["El precio venció; volvé a cotizar.", "The price expired; quote again."],
          pickup_too_soon: ["Ya no hay anticipación suficiente para ese horario.", "There's no longer enough notice for that time."],
          quote_not_found: ["No encuentro ese precio; volvé a cotizar.", "I can't find that price; quote again."],
          quote_already_used: ["Ese precio ya se usó para una reserva.", "That price was already used for a booking."],
        };
        return { status: 200, body: { ok: false, code: e.code, say: (msg[e.code] ?? ["No se pudo registrar; ofrecé que lo llame una persona.", "It couldn't be registered; offer a callback."])[lang === "en" ? 1 : 0] } };
      }
    }

    case "flight": {
      const flight = str(args.flight, 10).toUpperCase().replace(/\s+/g, "");
      if (!/^[A-Z0-9]{2}\d{1,4}[A-Z]?$/.test(flight)) return { status: 200, body: { ok: false, say: L("Número de vuelo inválido; pedí que lo repita (ej. AR1303).", "Invalid flight number; ask them to repeat it (e.g. AR1303).") } };
      const date = /^\d{4}-\d\d-\d\d$/.test(str(args.date, 10)) ? str(args.date, 10) : new Intl.DateTimeFormat("en-CA", { timeZone: cfg.timezone }).format(deps.now);
      const info = deps.flightStatus ? await deps.flightStatus(flight, date).catch(() => null) : null;
      if (!info) return { status: 200, body: { ok: false, say: L("No tengo datos de ese vuelo; pedile al pasajero el aeropuerto y el horario programado de llegada. Nunca inventes datos de vuelos.",
        "No data for that flight; ask the caller for the airport and the scheduled landing time. Never invent flight data.") } };
      return { status: 200, body: { ok: true, ...info, note: L("Decí solo lo que devolvió la herramienta. Para reservar usá el horario PROGRAMADO de llegada.",
        "Only say what the tool returned. For booking use the SCHEDULED landing time.") } };
    }

    case "bookings": {
      if (web) return webOnly;
      const list = await deps.bookingsForPhone(call.phone);
      const ST: Record<string, [string, string]> = { needs_driver: ["buscando chofer", "finding a driver"], held: ["chofer reservado", "driver reserved"],
        confirmed: ["confirmada", "confirmed"], cancelled: ["cancelada", "cancelled"], requested: ["solicitada", "requested"], closed: ["finalizada", "completed"] };
      return { status: 200, body: { bookings: list.map((b) => ({ reference: b.reference, spoken: spellReference(b.reference),
        state: (ST[b.state] ?? [b.state, b.state])[lang === "en" ? 1 : 0], pickup: when(b.pickupAt, cfg.timezone, lang),
        route: routeLabel(b) })) } };
    }

    case "cancel": {
      if (web) return webOnly;
      if (!deps.cancel) return { status: 200, body: { ok: false, say: L("No puedo cancelar por teléfono; ofrecé que lo llame una persona.", "I can't cancel by phone; offer a callback.") } };
      const reference = str(args.reference, 20).toUpperCase().replace(/\s+/g, "");
      if (!/^[A-Z0-9-]{4,20}$/.test(reference)) return { status: 200, body: { ok: false, say: L("Pedí el código de la reserva.", "Ask for the booking reference.") } };
      const confirm = args.confirm === true;
      const why: Record<string, [string, string]> = {
        driver_on_the_way: ["el chofer ya está en camino", "the driver is already on the way"], trip_started: ["el viaje ya empezó", "the trip has started"],
        already_cancelled: ["ya estaba cancelada", "it was already cancelled"], already_closed: ["el viaje ya terminó", "the trip has finished"],
        booking_not_found: ["no hay una reserva con ese código para este número", "there's no booking with that reference for this number"],
      };
      const money = (n: number, c: string | null) => (c ? formatMoney(n, c, lang) : String(n));
      try {
        const t = await deps.cancel(call.phone, reference, confirm);
        if (t.cancelled) {
          return { status: 200, body: { ok: true, cancelled: true, refund: t.refundMinor > 0 ? money(t.refundMinor, t.currency) : null,
            say: t.refundMinor > 0 ? L(`Listo, quedó cancelada. El reembolso de ${money(t.refundMinor, t.currency)} se procesa solo.`, `Done, it's cancelled. The ${money(t.refundMinor, t.currency)} refund is processed automatically.`)
              : L("Listo, quedó cancelada.", "Done, it's cancelled.") } };
        }
        if (!t.allowed) {
          const w = (why[t.reason ?? ""] ?? [String(t.reason), String(t.reason)])[lang === "en" ? 1 : 0];
          return { status: 200, body: { ok: false, say: L(`No se puede cancelar por acá: ${w}. Ofrecé que lo llame una persona.`, `It can't be cancelled here: ${w}. Offer a callback.`) } };
        }
        const refund = t.paidMinor <= 0 ? L("sin cargo", "no charge")
          : t.refundMinor > 0 ? L(`se devuelve ${money(t.refundMinor, t.currency)} (${t.refundPercent}%)`, `${money(t.refundMinor, t.currency)} is refunded (${t.refundPercent}%)`)
          : L(`no hay reembolso porque faltan menos de ${t.freeUntilHoursBefore} horas`, `no refund, as it's less than ${t.freeUntilHoursBefore} hours before`);
        return { status: 200, body: { ok: true, needsConfirm: true, pickup: when(t.pickupAt, cfg.timezone, lang), refund,
          say: L(`Confirmá con el cliente: cancelar ${spellReference(reference)} del ${when(t.pickupAt, cfg.timezone, lang)}; ${refund}. Si dice que sí, llamá de nuevo con confirm=true.`,
                 `Confirm with the caller: cancel ${spellReference(reference)} on ${when(t.pickupAt, cfg.timezone, lang)}; ${refund}. If yes, call again with confirm=true.`) } };
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        const w = (why[e.code] ?? [e.code, e.code])[lang === "en" ? 1 : 0];
        return { status: 200, body: { ok: false, say: L(`No se pudo cancelar: ${w}.`, `It couldn't be cancelled: ${w}.`) } };
      }
    }

    case "change": {
      if (web) return webOnly;
      if (!deps.change) return { status: 200, body: { ok: false, say: L("No puedo modificar por teléfono; ofrecé pasarlo con una persona.", "I can't change bookings by phone; offer a person.") } };
      const reference = str(args.reference, 20).toUpperCase().replace(/\s+/g, "");
      const quoteId = str(args.quoteId, 40);
      if (!/^[A-Z0-9-]{4,20}$/.test(reference)) return { status: 200, body: { ok: false, say: L("Pedí el código de la reserva (o usá my_bookings).", "Ask for the booking reference (or use my_bookings).") } };
      if (!/^[0-9a-f-]{36}$/.test(quoteId)) return { status: 200, body: { ok: false, say: L("Primero cotizá el viaje nuevo con get_quote (con todos los datos, los que cambian y los que siguen igual) y pasá su quoteId.", "First price the new trip with get_quote (all details, changed and unchanged) and pass its quoteId.") } };
      const confirm = args.confirm === true;
      const why: Record<string, [string, string]> = {
        driver_on_the_way: ["el chofer ya está en camino", "the driver is already on the way"], trip_started: ["el viaje ya empezó", "the trip has started"],
        already_cancelled: ["la reserva está cancelada", "the booking is cancelled"], already_closed: ["el viaje ya terminó", "the trip has finished"],
        booking_not_found: ["no hay una reserva con ese código para este número", "there's no booking with that reference for this number"],
        paid_price_change: ["ya está pagada online y el precio cambia; eso lo resuelve una persona", "it's paid online and the price changes; a person has to do that"],
        quote_expired: ["el precio nuevo venció; volvé a cotizar", "the new price expired; quote again"],
        quote_not_found: ["no encuentro el precio nuevo; volvé a cotizar", "I can't find the new price; quote again"],
        quote_already_used: ["ese precio ya se usó; volvé a cotizar", "that price was already used; quote again"],
        pickup_too_soon: ["ese horario ya pasó", "that time has already passed"],
        flight_required: ["falta el número de vuelo", "the flight number is missing"],
        manual_quote_required: ["ese viaje lo cotiza una persona", "a person has to quote that trip"],
      };
      const money = (n: number | null, c: string | null) => (n != null && c ? formatMoney(n, c, lang) : "");
      try {
        const t = await deps.change(call.phone, reference, quoteId, await sessionHash(`voice:${callId}`), confirm);
        const oldWhen = when(t.old.pickupAt, cfg.timezone, lang), newWhen = when(t.new.pickupAt, cfg.timezone, lang);
        const oldP = money(t.old.amountMinor, t.old.currency), newP = money(t.new.amountMinor, t.new.currency);
        const price = oldP === newP ? L(`el precio sigue en ${newP}`, `the price stays ${newP}`) : L(`el precio pasa de ${oldP} a ${newP}`, `the price goes from ${oldP} to ${newP}`);
        if (t.changed) {
          const key = (await deps.bookingsForPhone(call.phone).catch(() => [] as BookingSummary[])).find((x) => x.reference === t.reference)?.idempotencyKey;
          const url = key ? `${deps.publicAppUrl.replace(/\/$/, "")}/reserva/${t.reference}?t=${await deriveStatusToken(deps.statusTokenSecret, cfg.operatorId, key)}` : null;
          await deps.sendWhatsApp(call, { type: "text", text: L(
            `✏️ *Modificamos tu reserva ${t.reference}* (por llamada)\n\n🕐 ${newWhen}\n💰 ${newP}${t.driverAssigned ? "\n\nEstamos confirmando el chofer de nuevo con los datos nuevos; te avisamos por acá." : ""}${url ? `\n\nVer estado: ${url}` : ""}`,
            `✏️ *We've changed your booking ${t.reference}* (by phone)\n\n🕐 ${newWhen}\n💰 ${newP}${t.driverAssigned ? "\n\nWe're confirming a driver again with the new details; we'll message you here." : ""}${url ? `\n\nStatus: ${url}` : ""}`) }).catch(() => false);
          return { status: 200, body: { ok: true, changed: true, reference: t.reference, spoken: spellReference(t.reference),
            say: L(`Listo, la reserva ${spellReference(t.reference)} quedó modificada: ${newWhen}, ${price}. Le mandamos el detalle por WhatsApp.${t.driverAssigned ? " Como cambió, volvemos a confirmar el chofer." : ""}`,
                   `Done, booking ${spellReference(t.reference)} is changed: ${newWhen}, ${price}. The details are on WhatsApp.${t.driverAssigned ? " As it changed, we're confirming the driver again." : ""}`) } };
        }
        return { status: 200, body: { ok: true, needsConfirm: true, reference: t.reference, before: { pickup: oldWhen, price: oldP }, after: { pickup: newWhen, price: newP },
          say: L(`Confirmá con el cliente: la reserva ${spellReference(t.reference)} pasa del ${oldWhen} al ${newWhen} (y los datos nuevos que cotizaste); ${price}.${t.driverAssigned ? " Ya tenía chofer: con el cambio se vuelve a confirmar." : ""} Si dice que sí, llamá de nuevo con confirm=true y el mismo quoteId.`,
                 `Confirm with the caller: booking ${spellReference(t.reference)} moves from ${oldWhen} to ${newWhen} (with the new details you quoted); ${price}.${t.driverAssigned ? " It had a driver: after the change it's confirmed again." : ""} If yes, call again with confirm=true and the same quoteId.`) } };
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        const w = (why[e.code] ?? [e.code, e.code])[lang === "en" ? 1 : 0];
        return { status: 200, body: { ok: false, code: e.code, say: L(`No se pudo modificar: ${w}. Si hace falta, ofrecé pasarlo con una persona.`, `It couldn't be changed: ${w}. If needed, offer a person.`) } };
      }
    }

    case "transfer": {
      if (!deps.transfer) return { status: 200, body: { ok: false, say: L("No hay transferencia disponible; ofrecé que lo llamen por WhatsApp.", "Transfer isn't available; offer a WhatsApp callback.") } };
      const reason = str(args.reason, 300);
      const r = await deps.transfer(callId, reason);
      // Ring the on-call WhatsApp too (in the background of the hold); failures fall back to Sofía's "nobody could answer".
      if (r.ok && deps.ringStaff) await deps.ringStaff(call, reason).catch(() => ({ ok: false }));
      return { status: 200, body: r.ok
        ? { ok: true, waitSeconds: 45, say: L("Decí que lo pasás con una persona del equipo y que aguarde un momento en línea.", "Say you're putting them through to a team member and to hold on a moment.") }
        : { ok: false, say: L("No se pudo transferir; ofrecé que lo llamen por WhatsApp.", "The transfer failed; offer a WhatsApp callback.") } };
    }

    case "transfer_answered": {
      // The on-call WhatsApp (or a desk agent) picked up a transfer: the call log shows it was taken (2 Dec review).
      await deps.transferAnswered?.(callId, str(args.by, 80));
      return { status: 200, body: { ok: true } };
    }

    case "transfer_failed": {
      await deps.transferFailed?.(callId);
      return { status: 200, body: { ok: true } };
    }

    case "note": {
      const note = str(args.note, 500);
      const callback = args.callback === true;
      if (!note && !callback) return { status: 200, body: { ok: false } };
      await deps.note(callId, note, callback);
      return { status: 200, body: { ok: true } };
    }
  }
  return { status: 400, body: { error: { code: "invalid_action" } } };
}
