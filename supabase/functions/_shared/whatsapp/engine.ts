// WhatsApp booking conversation. Pure logic: takes the stored conversation + one inbound message and
// returns the replies and the new state. Fares, validation and booking creation go through the same
// computeQuote / Store commands as the website, so WhatsApp can never price or book differently.

import { canonicalJson, deriveStatusToken, sessionHash, sha256Hex } from "../domain/crypto.ts";
import { formatMoney } from "../domain/fare.ts";
import { zoneFor } from "../domain/geo.ts";
import {
  airportButton, airportForZone, airportsSentence, cityOfAirport, cityOfZone, departureLeadMinutes, offeredAirports, zonesForAirport,
} from "../domain/airports.ts";
import { nearAirport, quoteCity, quoteWithPlace, type Geocoder } from "../geo/google.ts";
import { addDaysLocal, addMinutes, utcToLocalDate } from "../domain/time.ts";
import { earliestPickup, needsAdaptedVehicle, needsText } from "../domain/special.ts";
import { areaOnly } from "./parse.ts";
import type { Direction, Locale, OperatorConfig, PaymentMode, VehicleOption } from "../domain/types.ts";
import { ApiError, type CancelTerms, type Store } from "../api/store.ts";
import type { Assistant, Extractor } from "./ai.ts";
import { customerFacts, operatorFacts, type CustomerContext } from "./facts.ts";
import { say } from "./copy.ts";
import { flightChat, type FlightDeps, type FlightDraft } from "./flightsChat.ts";
import type { InboundMessage, Outbound } from "./meta.ts";
import {
  extractAll, mentionsDay, noFlight, saysNoFlightNumber, parseCount, parseDate, parseFlight, parseTime, strip, wantsBooking, wantsCancel, wantsMenu, wantsStaff, wantsStatus,
  type Extracted,
} from "./parse.ts";

export type Step =
  | "menu" | "direction" | "airport" | "zone" | "address" | "dropoff" | "pick" | "date" | "date_pick" | "time" | "flight"
  | "passengers" | "bags" | "carry" | "review" | "change" | "vehicle" | "name" | "payment" | "done" | "handoff" | "rate_comment" | "arrival_door" | "amend"
  // Flights (flightsChat.ts): find my flight, and tickets (demo).
  | "fs_origin" | "fs_pick" | "tk_route" | "tk_date" | "tk_pick" | "tk_name" | "tk_confirm";

export interface Draft extends FlightDraft {
  direction?: Direction;
  airport?: string;
  zoneCode?: string;
  placeText?: string;
  lat?: number;
  lng?: number;
  /** City trips: where to (address or place), and what the map found for it. */
  dropoffText?: string;
  dropGeoLabel?: string;
  dropGeoAsked?: boolean;
  dropLat?: number;
  dropLng?: number;
  /** "para ahora": the earliest time is filled in (and said) before pricing. */
  asap?: boolean;
  /** Special requests passed to the driver: wheelchair (folding? can move to the seat?), child seat. */
  needs?: { wheelchair?: { folding?: boolean; transfer?: boolean }; childSeat?: boolean };
  /** More than one car (and how people split between them): a person arranges it. */
  vehicles?: number;
  split?: number[];
  /** Places Google offered for an address it couldn't confirm, waiting for the passenger to pick one. */
  choices?: { label: string; lat: number; lng: number }[];
  choiceSide?: "pickup" | "dropoff";
  /** City trips: only a neighbourhood was given ("a Recoleta"): the exact address in it was asked for. */
  placeArea?: string;
  dropArea?: string;
  /** What the passenger typed before choosing from the list: saved on the booking so the place can be learned. */
  placeTyped?: string;
  dropTyped?: string;
  /** Arrivals: the pickup time asked for ("pasanos a buscar a las 8:15"); the quote uses it if after the landing. */
  pickupTime?: string;
  /** A whole new route said while another trip was open, waiting for "¿viaje nuevo o cambiar el anterior?". */
  pendingRoute?: Extracted;
  /** Google confirmed the address (label shown in the review); geoAsked = we already asked again once. */
  geoLabel?: string;
  geoAsked?: boolean;
  /** The hotel/address was looked up on the map to find its zone (once per address). */
  zoneLooked?: string;
  /** The price card was shown for this route (before the day and time), so it isn't repeated. */
  previewed?: string;
  date?: string;
  dateOptions?: string[];
  time?: string;
  /** The flight's take-off time the passenger gave (to suggest a pickup time). */
  flightDeparts?: string;
  flight?: string;
  passengers?: number;
  largeBags?: number;
  carryOn?: number;
  vehicleClass?: string;
  name?: string;
  paymentMode?: PaymentMode;
  quoteId?: string;
  quoteExpiresAt?: string;
  options?: VehicleOption[];
  lastRef?: string;
  lastUrl?: string;
  staffNotified?: boolean;
  /** The passenger said they don't have the flight number once; a second time hands the booking to staff. */
  noFlightOnce?: boolean;
  /** Arrival booked without a flight number ("no lo tengo"): the landing time given is used; the number can follow. */
  flightPending?: boolean;
  /** Booking waiting for a comment after a low rating. */
  rateBooking?: string;
  rateScore?: number;
  /** Airport arrival: booking waiting for the door the passenger came out of. */
  arrivalBooking?: string;
  /** Just booked: what the return trip reuses (reversed). */
  retSeed?: { ref: string; key: string; direction: Direction; airport: string; zoneCode: string; placeText: string; lat?: number; lng?: number;
              passengers: number; largeBags: number; carryOn: number; vehicleClass?: string; paymentMode?: PaymentMode };
  /** Booking the return trip of this reference (outbound idempotency key → its status token, to link them). */
  returnOf?: string;
  /** Changing an existing booking (by text or voice note): its reference, and what it was before. */
  amendRef?: string;
  amendOld?: { pickupAt: string; amountMinor: number | null; currency: string | null };
  amendAsked?: boolean;
  returnOfKey?: string;
}

export interface ConversationState {
  id: string;
  operatorId: string;
  waId: string;
  profileName?: string | null;
  kind: "passenger" | "driver";
  driverId?: string | null;
  locale: Locale;
  step: Step;
  draft: Draft;
}

export interface BookingSummary {
  reference: string; state: string; pickupAt: string; direction: Direction; airport: string; zone: string | null; idempotencyKey: string;
}

/** A booking as the bot needs it to change it (wa_booking_for_change). */
export interface ChangeSeed {
  reference: string; state: string; direction: Direction; airport: string | null; zoneCode: string | null;
  pickup: { label?: string; lat?: number | null; lng?: number | null } | null; dropoff: { label?: string; lat?: number | null; lng?: number | null } | null;
  date: string; time: string; pickupAt: string; flight: string | null; passengers: number; largeBags: number; carryOn: number;
  vehicleClass: string | null; paymentMode: string; amountMinor: number | null; currency: string | null; name: string | null;
}
/** wa_passenger_change: confirm=false checks only; confirm=true applies. */
export interface ChangeOutcome {
  reference: string; allowed?: boolean; changed?: boolean; driverAssigned: boolean; paid: boolean;
  old: { pickupAt: string; amountMinor: number | null; currency: string | null };
  new: { pickupAt: string; amountMinor: number | null; currency: string | null };
}

export interface CurrentTrip {
  bookingId: string; reference: string; direction: Direction; state: string; arrivalStatus: string | null; driverName: string | null;
}

// "Aterricé" / "landed" (after strip(): lower case, no accents).
const LANDED_RE = /^(ya\s+)?(aterrice|aterrizamos|aterrizo el (vuelo|avion)|llegue|llegamos)\b|^((i|we)\s*(have|'ve|ve)?\s*)?(just\s+)?landed\b/;
// Text WhatsApp pre-fills when a pickup-point QR is scanned: "📍 PUNTO k3x9a2b7c1" / "POINT …".
const POINT_RE = /\b(?:punto|point)\s+([a-z0-9]{6,24})\b/i;

export interface EngineDeps {
  cfg: OperatorConfig;
  /** Picture on top of the booking summary (public https PNG/JPG). Absent: no picture. */
  reviewImage?: string | null;
  now: Date;
  store: Store;
  ai?: Extractor | null;
  statusTokenSecret: string;
  publicAppUrl: string;
  bookingsForPhone(phone: string): Promise<BookingSummary[]>;
  driverRespond?(driverId: string, offerId: string, accept: boolean): Promise<{ outcome: string; reference?: string }>;
  /** Passenger self-service; confirm=false returns the terms only. */
  cancelBooking?(phone: string, reference: string, confirm: boolean): Promise<CancelTerms & { cancelled?: boolean }>;
  rate?(phone: string, bookingId: string, score: number, comment: string | null): Promise<{ score: number }>;
  /** Passenger changes a booking (same reference): load it, then apply a new quote. */
  bookingForChange?(phone: string, reference: string): Promise<ChangeSeed | null>;
  changeBooking?(phone: string, reference: string, quoteId: string, sessionHash: string, confirm: boolean): Promise<ChangeOutcome>;
  /** Airport arrival update from the passenger (immigration / baggage / outside + door) → told to the driver. */
  arrival?(phone: string, bookingId: string, status: "landed" | "immigration" | "baggage" | "outside", door: string | null): Promise<{ status: string; door: string | null }>;
  /** The passenger's trip happening now (pickup between 3 h ago and 4 h ahead), or null. */
  currentTrip?(phone: string): Promise<CurrentTrip | null>;
  /** GPS pin for the trip → stored and sent to the driver. */
  passengerPin?(phone: string, bookingId: string, lat: number, lng: number, place: string | null): Promise<{ driverTold: boolean }>;
  /** Scanned pickup-point QR code (sent from WhatsApp) → "I'm here" for the current trip. */
  atPoint?(phone: string, code: string): Promise<{ place: string | null; driverTold: boolean }>;
  /** Free questions (rides, bookings, policies) answered by AI from the facts and this number's memory. */
  assistant?: Assistant | null;
  customerContext?(phone: string): Promise<CustomerContext | null>;
  /** Published WhatsApp Flow with a calendar + hour/minute pickers. Absent → date buttons and typed time. */
  dateFlowId?: string | null;
  /** Google Maps address check (GOOGLE_MAPS_API_KEY). Absent → addresses are taken as typed. */
  geocoder?: Geocoder | null;
  /** Flights on WhatsApp: find my flight, any flight's status, tickets (demo). Absent → only the parts that need no data. */
  flights?: FlightDeps | null;
}

export interface EngineResult {
  replies: Outbound[];
  step: Step;
  draft: Draft;
  locale: Locale;
  needsStaff?: boolean;
  bookingId?: string;
}

const FIELD_ORDER = ["direction", "airport", "zoneCode", "placeText", "dropoffText", "date", "time", "flight", "passengers", "largeBags", "carryOn"] as const;
/** City trips (no airport): pickup, drop-off, day and time, people and bags. */
const CITY_ORDER: readonly (typeof FIELD_ORDER)[number][] = ["direction", "placeText", "dropoffText", "date", "time", "passengers", "largeBags", "carryOn"];
const QUOTE_FIELDS: (keyof Draft)[] = ["direction", "airport", "zoneCode", "placeText", "dropoffText", "lat", "lng", "date", "time", "flight", "passengers", "largeBags", "carryOn", "vehicleClass"];
/** "pago online", "efectivo", "tarjeta", "1"… → one of the allowed payment modes, or null. */
export function typedPayment(text: string, allowed: readonly string[]): PaymentMode | null {
  const p = strip(text);
  const num = /^\s*([1-3])\s*$/.exec(p);
  if (num) return (allowed[+num[1] - 1] as PaymentMode) ?? null;
  const want: PaymentMode | null =
    /(online|on line|link|mercado ?pago|\bmp\b|internet|web|transfer|prepa)/.test(p) ? "prepaid" as PaymentMode
    : /(efectivo|cash|plata|pesos|dolares|dollars)/.test(p) ? "pay_on_pickup_cash" as PaymentMode
    : /(tarjeta|card|debito|credito|posnet)/.test(p) ? "pay_on_pickup_card" as PaymentMode
    : null;
  if (want && allowed.includes(want)) return want;
  if (want === "pay_on_pickup_card" && allowed.includes("prepaid")) return "prepaid" as PaymentMode;   // "tarjeta" with no card-to-driver option
  return null;
}

const YES = /^(si|sí|s|yes|y|ok|okay|dale|confirmo|confirmar|confirm|listo|perfecto|correcto|de una)[!. ]*$/;

export async function handleMessage(conv: ConversationState, msg: InboundMessage, deps: EngineDeps): Promise<EngineResult> {
  const ctx = new Turn(conv, msg, deps);
  try {
    if (conv.kind === "driver") await ctx.driver();
    else await ctx.passenger();
  } catch (e) {
    console.error(JSON.stringify({ level: "error", where: "wa-engine", conv: conv.id, error: String((e as Error)?.message ?? e).slice(0, 300) }));
    ctx.replies = [{ type: "text", text: say(ctx.locale, "error") }];
  }
  return { replies: ctx.replies, step: ctx.step, draft: ctx.draft, locale: ctx.locale, needsStaff: ctx.needsStaff, bookingId: ctx.bookingId };
}

class Turn {
  replies: Outbound[] = [];
  step: Step;
  draft: Draft;
  locale: Locale;
  needsStaff?: boolean;
  bookingId?: string;
  today: string;
  text: string;
  id: string;

  constructor(private conv: ConversationState, private msg: InboundMessage, private deps: EngineDeps) {
    this.step = conv.step;
    this.draft = { ...conv.draft };
    this.locale = conv.locale;
    this.today = utcToLocalDate(deps.now, deps.cfg.timezone);
    this.text = msg.type === "text" ? (msg.text ?? "").trim() : "";
    this.id = msg.type === "reply" ? (msg.replyId ?? "") : "";
  }

  private t(key: Parameters<typeof say>[1], vars: Record<string, string | number> = {}) { return say(this.locale, key, vars); }
  private textOut(text: string) { this.replies.push({ type: "text", text }); }
  private get phone() { return `+${this.conv.waId}`; }

  // ------------------------------------------------------------------------------- drivers
  async driver() {
    const m = /^offer:([0-9a-f-]{36}):(a|d)$/.exec(this.id);
    const app = `${this.deps.publicAppUrl.replace(/\/$/, "")}/chofer`;
    if (m && this.conv.driverId && this.deps.driverRespond) {
      try {
        const r = await this.deps.driverRespond(this.conv.driverId, m[1], m[2] === "a");
        if (r.outcome === "accepted") {
          this.replies.push({ type: "cta", text: this.t("offerAccepted", { ref: r.reference ?? "" }),
            button: this.locale === "en" ? "Open the app" : "Abrir la app", url: app });
          return;
        }
        this.textOut(r.outcome === "declined" ? this.t("offerDeclined")
          : r.outcome === "expired" ? this.t("offerExpired") : this.t("offerTaken"));
      } catch (e) {
        this.textOut(this.t("offerError", { reason: e instanceof ApiError ? e.code : "error" }));
      }
      return;
    }
    this.textOut(this.t("driverHello", { name: this.conv.profileName ?? "", url: app }));
  }

  // ------------------------------------------------------------------------------- passengers
  async passenger() {
    const plain = strip(this.text);

    // Language switch
    if (/^(en|english|ingles)$/.test(plain) || this.id === "lang:en") { this.locale = "en"; return this.resume(); }
    if (/^(es|espanol|castellano)$/.test(plain) || this.id === "lang:es") { this.locale = "es-AR"; return this.resume(); }

    // Airport arrival updates (buttons on the "your flight landed" message), then the door they came out of.
    const am = /^arr:([0-9a-f-]{36}):(immigration|baggage|outside)$/.exec(this.id);
    if (am && this.deps.arrival) return this.arrival(am[1], am[2] as "immigration" | "baggage" | "outside", null);
    if (this.step === "arrival_door" && this.text && this.draft.arrivalBooking && this.deps.arrival && !wantsStaff(this.text)) {
      const unknown = /^(no s[eé]|nose|no lo s[eé]|ni idea|don'?t know|dont know|no idea|skip)\.?$/i.test(this.text.trim());
      return this.arrival(this.draft.arrivalBooking, "outside", unknown ? null : this.text.trim().slice(0, 40));
    }

    // "I'm here" for a trip happening now: typed "aterricé", a scanned pickup-point QR, or a GPS pin.
    if (!this.id && this.deps.currentTrip) {
      const inBooking = !["menu", "done", "handoff", "rate_comment", "arrival_door"].includes(this.step);
      const pm = POINT_RE.exec(this.text);
      if (pm && this.deps.atPoint) return this.atPoint(pm[1].toLowerCase());
      const landed = !!this.text && LANDED_RE.test(strip(this.text));
      const pin = this.msg.type === "location" && this.msg.location && !inBooking;
      if (landed || pin) {
        const trip = await this.deps.currentTrip(this.phone).catch(() => null);
        if (trip && pin && this.deps.passengerPin) return this.pin(trip);
        if (trip && landed && trip.direction === "from_airport" && this.deps.arrival) return this.landed(trip);
        if (landed && !trip) { this.textOut(this.t("noCurrentTrip")); return; }
      }
    }

    // Right after booking: "vuelta" / "return" starts the return trip.
    if (!this.id && this.step === "done" && this.draft.retSeed && /\b(vuelta|regreso|volver|return|way back|go back)\b/.test(strip(this.text))) {
      return this.startReturn(this.draft.retSeed.ref);
    }

    // Ratings and self-service cancellation
    const rm = /^rate:([0-9a-f-]{36}):([1-5])$/.exec(this.id);
    if (rm && this.deps.rate) return this.rate(rm[1], +rm[2], null);
    if (this.step === "rate_comment" && this.text && this.draft.rateBooking && this.deps.rate && !wantsStaff(this.text)) {
      return this.rate(this.draft.rateBooking, this.draft.rateScore ?? 1, this.text);
    }
    const cm = /^bk:(cancel|cancelok|keep):([A-Z0-9-]{4,20})$/.exec(this.id);
    if (cm && this.deps.cancelBooking) return this.selfCancel(cm[2], cm[1]);
    const chg = /^bk:change:([A-Z0-9-]{4,20})$/.exec(this.id);
    if (chg && this.canAmend()) return this.startAmend(chg[1], null);
    if (this.id === "amend:keep") return this.endAmend(true);

    // Global commands
    if (this.id === "menu:staff" || this.id === "review:staff" || (this.text && wantsStaff(this.text))) return this.handoff("staffOn");
    if (!this.id && this.text && wantsCancel(this.text) && this.step === "done" && this.draft.lastRef && this.deps.cancelBooking) {
      return this.selfCancel(this.draft.lastRef, "cancel");
    }
    if (this.draft.amendRef && ["amend", "review", "change"].includes(this.step) && (this.id === "change:cancel" || (this.text && wantsCancel(this.text)))) return this.endAmend(true);
    if (this.id === "change:cancel" || (this.text && wantsCancel(this.text))) {
      this.resetDraft();
      this.textOut(this.t("cancelled"));
      return this.menu(false);
    }
    // Flights: find my flight (arrivals), a flight's status, tickets (demo).
    if (this.msg.type === "text" || this.msg.type === "reply") {
      const turn = this;
      const fc = {
        get step() { return turn.step; }, set step(v: string) { turn.step = v as Step; },
        get draft() { return turn.draft; },
        get locale() { return turn.locale; }, set locale(v: Locale) { turn.locale = v; }, replies: this.replies, text: this.text, id: this.id, today: this.today, cfg: this.deps.cfg,
        flights: this.deps.flights ?? undefined, profileName: this.conv.profileName, phone: this.phone,
        next: () => turn.next(), resetDraft: () => turn.resetDraft(),
      };
      if (await flightChat(fc)) return;
    }

    if (this.id === "menu:check" || (this.text && wantsStatus(this.text) && ["menu", "done", "handoff"].includes(this.step)
        && !(this.canAmend() && AMEND_WORDS.test(strip(this.text))))) return this.listBookings();
    if (this.step === "handoff" && !this.id.startsWith("menu:") && !wantsMenu(this.text)) {
      if (!this.draft.staffNotified) { this.draft.staffNotified = true; this.textOut(this.t("staffWait")); }
      return;
    }
    if (this.id === "menu:book") { this.resetDraft(); this.step = "direction"; return this.next(); }
    // Typed menu choices work like the buttons: "1"/"2"/"3", or plain words.
    if (!this.id && ["menu", "done"].includes(this.step)) {
      if (/^\s*1\s*$/.test(this.text)) { this.resetDraft(); this.step = "direction"; return this.next(); }
      if (/^\s*2\s*$/.test(this.text)) return this.listBookings();
      if (/^\s*3\s*$/.test(this.text)) return this.handoff("staffOn");
    }

    // Date & time picked in the WhatsApp form.
    if (this.msg.type === "flow") return this.applyDateTimeForm();

    // Button / list replies carry exact values.
    if (this.id) return this.applyReply();

    if (this.msg.type === "location" && this.msg.location) return this.applyLocation();
    if (this.msg.type === "other") { this.textOut(this.t("unsupported")); return; }
    if (this.msg.type === "audio") { this.textOut(this.t("voiceFailed")); return; }   // voice note we couldn't transcribe

    // A question in the middle of a booking: answer it, then repeat the pending question.
    // …but a message that carries trip details ("¿qué tal? llego mañana a las seis al hotel…") is booking data, not a question.
    if (this.deps.assistant && !["menu", "done", "handoff", "review"].includes(this.step) && looksLikeQuestion(this.text)
        && !hasTripDetails(extractAll(this.text, this.deps.cfg.zones, this.today, this.locale))) {
      const a = await this.askAssistant(this.step);
      if (a === "staff") return;                     // handed to a person: no menu, no repeated question after it
      if (a === "handled") return this.next();
    }

    // Outside a booking, the assistant reads the message first (an existing ride vs. a new trip).
    let wantsNewTrip = false;
    if (this.deps.assistant && ["menu", "done"].includes(this.step) && !wantsMenu(this.text) && this.text.trim().length >= 3) {
      const r = await this.askAssistant("none");
      if (r === "handled" || r === "staff") return;
      wantsNewTrip = r === "book";
    }

    // Free text
    const extracted = await this.understand();
    // Reply in the passenger's language: at the start, or whenever they write/speak a full sentence in the other one.
    if (extracted.language && ((["menu", "done"].includes(this.step) && !this.hasAnyField())
      || this.text.split(/\s+/).filter(Boolean).length >= 6)) this.locale = extracted.language;
    // Changing a booking already made ("somos 2", "cambiá la hora a las 8", "cambiar la dirección a…"), typed or
    // said in a voice note, outside a booking in progress.
    if (this.step === "amend") return this.amendWith(extracted);
    if (["menu", "done"].includes(this.step) && this.canAmend() && !wantsNewTrip && looksLikeAmend(this.text, extracted, !!this.draft.lastRef)) {
      return this.startAmend(null, extracted);
    }
    // A whole new route (pickup AND drop-off, or airport AND address) different from the open trip is a NEW trip:
    // nothing of the old one (day, time, people, flight) is kept. If the message says it's a change ("cambiá…",
    // "en vez de…"), ask. After tapping ✏️ Cambiar → route the old route was already cleared, so this doesn't apply.
    if (!["name", "payment"].includes(this.step) && !this.draft.amendRef) {
      const now = routeKeyOf(extracted), before = routeKeyOf(this.draft);
      // An unfinished trip (only part of its route known) that the new whole trip contradicts — another kind of trip,
      // or another address — is replaced too (1 Dec 10:37: an Ezeiza arrival to Hotel Madero kept Santa Fe 3200 and a
      // carry-on from an unfinished city trip whose destination wasn't found).
      const d0 = this.draft;
      const clashes = !!now && !before && (
        (!!d0.direction && d0.direction !== extracted.direction)
        || (!!d0.placeText && !!extracted.placeText && strip(d0.placeText) !== strip(extracted.placeText)));
      if (clashes) { this.resetDraft(); this.step = "direction"; }
      // The same whole route sent again ("…otra vez desde Córdoba 1280 hasta el Teatro Colón"): look the addresses
      // up and price it again, instead of showing the saved quote (1 Dec 10:20: a Sarandí quote kept coming back
      // after the address fix was live). A shared 📍 location is kept: it isn't a typed address.
      if (now && now === before) {
        this.clearQuote();
        if (this.draft.lat == null || this.draft.geoLabel !== this.draft.placeText) { delete this.draft.geoLabel; delete this.draft.lat; delete this.draft.lng; }
        if (this.draft.dropLat == null || this.draft.dropGeoLabel !== this.draft.dropoffText) { delete this.draft.dropGeoLabel; delete this.draft.dropLat; delete this.draft.dropLng; }
        delete this.draft.geoAsked; delete this.draft.dropGeoAsked;
      }
      if (now && before && now !== before) {
        if (EDIT_WORDS.test(strip(this.text))) {
          this.draft.pendingRoute = extracted;
          this.step = "change";
          this.replies.push({ type: "buttons", text: this.t("newOrEdit"),
            buttons: [{ id: "trip:new", title: this.t("btnNewTrip") }, { id: "trip:edit", title: this.t("btnEditTrip") }] });
          return;
        }
        this.resetDraft();
        this.step = "direction";
      }
    }
    // A fresh request in the middle of an old, unfinished booking ("Quiero reservar un taxi desde Ezeiza hasta el
    // hotel…"): start from it, so nothing from the old draft (another hotel, time or flight) is kept by mistake.
    if (!["menu", "done", "review", "name", "payment"].includes(this.step) && wantsBooking(this.text)
        && (extracted.direction || extracted.airport) && (extracted.placeText || extracted.zoneCode || extracted.date || extracted.time)) {
      this.resetDraft();
      this.step = "direction";
    }
    // "No lo tengo" to the flight question: not a wrong number. The booking goes on with the landing time they gave
    // (2 Dec: passengers without the number were asked again and again, then sent to a person); they can send the
    // number later and we track the flight from then on.
    if (this.step === "flight" && !this.id && noFlight(this.text) && !parseFlight(this.text, true) && !extracted.flight) {
      this.draft.flightPending = true;
      this.textOut(this.t("noFlightOk", { time: this.draft.time ?? "" }));
      return this.next();
    }
    const stepBefore = this.step;
    const captured = this.applyStepText(extracted);
    // Said up front ("llego a Ezeiza a las 6, no tengo el número de vuelo"): don't ask for it later (2 Dec tests).
    if (!this.id && !extracted.flight && !this.draft.flight && saysNoFlightNumber(this.text)) this.draft.flightPending = true;
    // Typed answers to the last two questions (name, payment) carry on with the booking, like the buttons do.
    if (stepBefore === "name" && captured) return this.confirm();
    if (stepBefore === "payment") {
      if (!captured && !YES.test(plain)) this.textOut(this.t("payHint"));
      return this.confirm();
    }
    const changed = this.merge(extracted);

    if (["menu", "done", "handoff"].includes(this.step) && !changed && !captured) {
      if (wantsNewTrip || (this.step !== "handoff" && wantsBooking(this.text))) { this.resetDraft(); this.step = "direction"; return this.next(); }
      if (this.step === "done" && this.draft.lastRef && !wantsMenu(this.text)) return this.menu(false);
      return this.menu(true);
    }
    if (this.step === "review" && YES.test(plain)) return this.confirm();
    if (["menu", "done", "handoff"].includes(this.step)) this.step = "direction";
    return this.next();
  }

  /** Ask the AI assistant. Returns false when it couldn't help (the classic menu takes over). */
  private async askAssistant(awaiting: string): Promise<"handled" | "book" | "staff" | "none"> {
    const memory = this.deps.customerContext ? await this.deps.customerContext(this.phone).catch(() => null) : null;
    const r = await this.deps.assistant!.reply({
      text: this.text, locale: this.locale, awaiting,
      facts: operatorFacts(this.deps.cfg, this.deps.now), customer: customerFacts(memory, this.deps.cfg, this.locale),
    });
    if (!r) return "none";
    if (r.language && ["menu", "done"].includes(this.step)) this.locale = r.language === "en" ? "en" : "es-AR";
    // A hand-off to a person is ONE message in the passenger's language: our own "someone from the team will reply"
    // (3 Dec 23:13: an English text got the AI's Spanish "te voy a conectar…", our English line AND the welcome menu).
    if (r.action === "staff") { this.handoff("staffOn"); return "staff"; }
    if (awaiting !== "none") {                       // mid-booking: only answers; the flow continues
      if (!r.reply) return "none";
      this.textOut(r.reply);
      return "handled";
    }
    switch (r.action) {
      case "answer": this.textOut(r.reply); if (this.step === "menu") this.step = "done"; return "handled";
      case "bookings": if (r.reply) this.textOut(r.reply); await this.listBookings(); return "handled";
      case "cancel":
        if (r.reference && this.deps.cancelBooking) { if (r.reply) this.textOut(r.reply); await this.selfCancel(r.reference, "cancel"); return "handled"; }
        if (r.reply) { this.textOut(r.reply); return "handled"; }
        return "none";
      case "change":
        if (this.canAmend()) { if (r.reply) this.textOut(r.reply); await this.startAmend(r.reference ?? null, await this.understand()); return "handled"; }
        if (r.reply) this.textOut(r.reply);
        this.handoff("staffOn"); return "handled";
      case "book":
        // Only a short lead-in with no question: the flow asks the next question itself (3 Dec 23:42: the AI's
        // "¿…a las 16:00, ¿correcto? ¿Es así?" came 2 s before the flight question, two questions at once).
        if (r.reply && !r.reply.includes("?") && r.reply.length <= 160) this.textOut(r.reply);
        return "book";                             // the guided flow takes the trip details from the same message
    }
    return "none";
  }

  private hasAnyField() { return FIELD_ORDER.some((f) => this.draft[f] !== undefined); }

  private resetDraft() {
    this.draft = { name: this.draft.name, lastRef: this.draft.lastRef, lastUrl: this.draft.lastUrl };
  }

  /** A "city" trip that turns out to start or end at one of our airports becomes an airport trip. */
  private cityToAirport(direction: "to_airport" | "from_airport", airport: string): boolean {
    const d = this.draft;
    d.direction = direction; d.airport = airport;
    delete d.dropoffText; delete d.dropGeoLabel; delete d.dropLat; delete d.dropLng; delete d.dropArea; delete d.dropTyped;
    if (direction === "from_airport") { delete d.placeText; delete d.geoLabel; delete d.lat; delete d.lng; delete d.zoneCode; delete d.placeArea; }
    delete d.zoneLooked;
    this.clearQuote();
    return true;
  }

  private clearQuote() {
    delete this.draft.quoteId; delete this.draft.quoteExpiresAt; delete this.draft.options;
  }

  /** Re-ask the current question in the new language, or show the menu. */
  private async resume() {
    if (["menu", "done", "handoff"].includes(this.step) || !this.hasAnyField()) return this.menu(true);
    return this.next();
  }

  private menu(withWelcome: boolean) {
    this.step = "menu";
    const name = this.conv.profileName ? ` ${this.conv.profileName.split(/\s+/)[0]}` : "";
    this.replies.push({
      type: "buttons",
      text: withWelcome ? this.t("welcome", { name, airports: airportsSentence(this.deps.cfg, this.locale === "en" ? "en" : "es") }) : this.t("menuShort"),
      footer: this.t("langHint"),
      buttons: [
        { id: "menu:book", title: this.t("menuBook") },
        { id: "menu:check", title: this.t("menuCheck") },
        { id: "menu:staff", title: this.t("menuStaff") },
      ],
    });
  }

  private handoff(key: "staffOn" | "manual" | "noVehicle" | "twoCars" | "wheelchairStaff" | "noFlightStaff", vars: Record<string, string | number> = {}) {
    this.step = "handoff";
    this.needsStaff = true;
    this.draft.staffNotified = true;
    this.textOut(this.t(key, vars));
  }

  private statusUrl(reference: string, token: string) {
    return `${this.deps.publicAppUrl.replace(/\/$/, "")}/reserva/${reference}?t=${token}`;
  }

  private async listBookings() {
    const list = await this.deps.bookingsForPhone(this.phone);
    if (!list.length) { this.textOut(this.t("noBookings")); return this.menu(false); }
    const lines = await Promise.all(list.map(async (b) => {
      const token = await deriveStatusToken(this.deps.statusTokenSecret, this.deps.cfg.operatorId, b.idempotencyKey);
      return this.t("bookingLine", {
        ref: b.reference, when: this.when(b.pickupAt),
        route: b.direction === "from_airport" ? `${b.airport} → ${b.zone ?? ""}` : `${b.zone ?? ""} → ${b.airport}`,
        state: this.t(`state_${b.state}` as never) || b.state, url: this.statusUrl(b.reference, token),
      });
    }));
    this.textOut(`${this.t("bookingsHeader")}\n\n${lines.join("\n\n")}`);
    const open = list.filter((b) => !["cancelled", "closed"].includes(b.state)).slice(0, 3);
    if (this.deps.cancelBooking && open.length) {
      this.replies.push({ type: "buttons", text: this.t("menuShort"),
        buttons: open.map((b) => ({ id: `bk:cancel:${b.reference}`, title: this.t("btnCancelRef", { ref: b.reference }) })) });
    }
    if (this.step !== "handoff") this.step = "done";
  }

  private money(minor: number, currency: string | null) {
    return currency ? formatMoney(minor, currency, this.locale) : String(minor);
  }

  private async selfCancel(reference: string, action: string) {
    this.step = "done";
    if (action === "keep") { this.textOut(this.t("cancelKept")); return; }
    try {
      const t = await this.deps.cancelBooking!(this.phone, reference, action === "cancelok");
      if (!t.allowed && !t.cancelled) {
        this.textOut(this.t("cancelRefused", { ref: reference, why: this.t(`why_${t.reason}` as never) || String(t.reason) }));
        return;
      }
      if (t.cancelled) {
        this.textOut(t.refundMinor > 0 ? this.t("cancelDoneRefund", { ref: reference, amount: this.money(t.refundMinor, t.currency) })
          : this.t("cancelDone", { ref: reference }));
        return;
      }
      const hours = t.freeUntilHoursBefore;
      const refund = t.paidMinor <= 0 ? (t.refundPercent === 100 || t.paymentMode !== "prepaid" ? this.t("cancelFree") : this.t("cancelNoRefund", { hours }))
        : t.refundMinor <= 0 ? this.t("cancelNoRefund", { hours })
        : t.refundPercent === 100 ? this.t("cancelRefundFull", { amount: this.money(t.refundMinor, t.currency) })
        : this.t("cancelRefundPart", { hours, pct: t.refundPercent, amount: this.money(t.refundMinor, t.currency) });
      this.replies.push({ type: "buttons", text: this.t("cancelAsk", { ref: reference, when: this.when(t.pickupAt), refund }),
        buttons: [{ id: `bk:cancelok:${reference}`, title: this.t("btnCancelYes") }, { id: `bk:keep:${reference}`, title: this.t("btnCancelNo") }] });
    } catch (e) {
      const code = e instanceof ApiError ? e.code : "error";
      this.textOut(this.t("cancelRefused", { ref: reference, why: this.t(`why_${code}` as never) || code }));
    }
  }

  private async landed(trip: CurrentTrip) {
    const driver = trip.driverName ?? (this.locale === "en" ? "your driver" : "tu chofer");
    try {
      await this.deps.arrival!(this.phone, trip.bookingId, "landed", null);
      this.replies.push({ type: "buttons", text: this.t("landedThanks", { driver, ref: trip.reference }),
        buttons: (["immigration", "baggage", "outside"] as const).map((st) => ({ id: `arr:${trip.bookingId}:${st}`, title: this.t(`arr_${st}`) })) });
      this.step = "done";
    } catch (e) {
      this.textOut(this.t("arrError", { reason: e instanceof ApiError ? e.code : "error" }));
    }
  }

  private async pin(trip: CurrentTrip) {
    const { lat, lng, name, address } = this.msg.location!;
    const place = [name, address].filter(Boolean).join(", ").slice(0, 160) || null;
    try {
      const r = await this.deps.passengerPin!(this.phone, trip.bookingId, lat, lng, place);
      this.textOut(this.t(r.driverTold ? "pinSent" : "pinSaved", { driver: trip.driverName ?? (this.locale === "en" ? "your driver" : "tu chofer"), ref: trip.reference }));
      this.step = "done";
    } catch (e) {
      this.textOut(this.t("arrError", { reason: e instanceof ApiError ? e.code : "error" }));
    }
  }

  private async atPoint(code: string) {
    try {
      const r = await this.deps.atPoint!(this.phone, code);
      this.textOut(this.t(r.driverTold ? "pointSent" : "pointSaved", { place: r.place ?? "" }));
      this.step = "done";
    } catch (e) {
      const c = e instanceof ApiError ? e.code : "error";
      this.textOut(c === "no_current_trip" ? this.t("noCurrentTrip") : c === "point_not_found" ? this.t("pointUnknown") : this.t("arrError", { reason: c }));
    }
  }

  private async arrival(bookingId: string, status: "immigration" | "baggage" | "outside", door: string | null) {
    const driver = this.locale === "en" ? "your driver" : "tu chofer";
    try {
      await this.deps.arrival!(this.phone, bookingId, status, door);
      if (door) { this.textOut(this.t("arrDoorThanks", { door })); this.step = "done"; delete this.draft.arrivalBooking; return; }
      if (this.step === "arrival_door") { this.textOut(this.t("arrThanks_outside", { driver })); this.step = "done"; delete this.draft.arrivalBooking; return; }
      this.textOut(this.t(`arrThanks_${status}`, { driver }));
      if (status === "outside") { this.textOut(this.t("arrAskDoor")); this.step = "arrival_door"; this.draft.arrivalBooking = bookingId; }
    } catch (e) {
      this.textOut(this.t("arrError", { reason: e instanceof ApiError ? e.code : "error" }));
      this.step = "done"; delete this.draft.arrivalBooking;
    }
  }

  private async rate(bookingId: string, score: number, comment: string | null) {
    try {
      await this.deps.rate!(this.phone, bookingId, score, comment);
      if (comment) { this.textOut(this.t("rateCommentThanks")); this.step = "done"; delete this.draft.rateBooking; delete this.draft.rateScore; }
      else if (score <= 2) { this.textOut(this.t("rateAskComment")); this.step = "rate_comment"; this.draft.rateBooking = bookingId; this.draft.rateScore = score; }
      else { this.textOut(this.t("rateThanks")); this.step = "done"; }
    } catch (e) {
      this.textOut(this.t("rateError", { reason: e instanceof ApiError ? e.code : "error" }));
      this.step = "done"; delete this.draft.rateBooking;
    }
  }

  // ------------------------------------------------------------------------------- understanding
  private async understand(): Promise<Extracted> {
    const cfg = this.deps.cfg;
    const e = extractAll(this.text, cfg.zones, this.today, this.locale, cfg.airports);
    const words = this.text.split(/\s+/).filter(Boolean).length;
    // Short answers to the question asked stay with the parser; a long message (a whole new request in a voice note)
    // is read by the AI whatever the bot was asking.
    const useAi = this.deps.ai && words >= 4 && this.step !== "name"
      && (words >= 8 || !["address", "time"].includes(this.step))
      && !(this.step === "flight" && parseFlight(this.text, true));
    if (!useAi) return e;
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone: cfg.timezone, weekday: "long" }).format(this.deps.now);
    const ai = await this.deps.ai!.extract(this.text, {
      today: this.today, weekday, locale: this.locale, awaiting: this.step,
      zones: cfg.zones.filter((z) => z.active).map((z) => ({ code: z.code, name: z.name, city: cityOfZone(z) })),
      airports: offeredAirports(cfg).map((a) => ({ code: a.iata, name: a.name, city: cityOfAirport(a) })),
    });
    if (!ai) return e;
    // Deterministic parsers win on conflicts; AI values are re-validated before use.
    if (!e.direction && (ai.direction === "from_airport" || ai.direction === "to_airport")) e.direction = ai.direction;
    if (!e.airport && ai.airport && offeredAirports(cfg).some((a) => a.iata === String(ai.airport).toUpperCase())) e.airport = String(ai.airport).toUpperCase();
    if (!e.zoneCode && ai.zone && cfg.zones.some((z) => z.active && z.code === ai.zone)) e.zoneCode = ai.zone;
    // The AI must say which words each place came from: a place it can't point to in the message, or whose house
    // number differs from those words, is dropped (it never invents or "fixes" an address).
    const grounded = (v: unknown, quote: unknown) => {
      const val = typeof v === "string" ? v.trim() : "", q = typeof quote === "string" && quote.trim() ? quote.trim() : val;
      if (val.length < 3 || q.length < 3 || !strip(this.text).includes(strip(q))) return "";
      const nums = (x: string) => (x.match(/\d+/g) ?? []).join(",");
      return nums(val) === nums(q) ? val : "";
    };
    // The AI's address wins when it's the fuller version of what the parser read ("Hotel Fierro, Soler 5862" vs "Hotel Fierro").
    const aiAddr = grounded(ai.address, ai.address_quote);
    if (aiAddr.length >= 3 && (!e.placeText || (aiAddr.length > e.placeText.length && strip(aiAddr).includes(strip(e.placeText))))) e.placeText = aiAddr.slice(0, 200);
    // The AI may fill in today when no day was said: only take its date when the message mentions a day.
    if (!e.date && !e.dateOptions && ai.date && mentionsDay(this.text) && parseDate(String(ai.date), this.today, "es-AR")?.date) e.date = parseDate(String(ai.date), this.today, "es-AR")!.date;
    if (!e.time && ai.time) { const tm = parseTime(String(ai.time)); if (tm) e.time = tm; }
    if (!e.flight && ai.flight) { const f = parseFlight(String(ai.flight)); if (f) e.flight = f; }
    const n = (v: unknown, max: number) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max ? (v as number) : undefined);
    if (e.passengers === undefined && n(ai.passengers, 60)) e.passengers = n(ai.passengers, 60);
    if (e.largeBags === undefined && n(ai.large_bags, 60) !== undefined) e.largeBags = n(ai.large_bags, 60);
    if (e.carryOn === undefined && n(ai.carry_on, 60) !== undefined) e.carryOn = n(ai.carry_on, 60);
    if (!e.language && (ai.language === "en" || ai.language === "es")) e.language = ai.language === "en" ? "en" : "es-AR";
    if (ai.wants_staff === true) e.wantsStaff = true;
    // City trip the parser missed ("…y de ahí me llevás hasta lo de mi tía en Caballito 1234").
    const aiDrop = grounded(ai.dropoff, ai.dropoff_quote);
    if (!e.direction && !e.airport && ai.direction === "city" && aiAddr && aiDrop) { e.direction = "city"; e.placeText = aiAddr.slice(0, 200); e.dropoffText = aiDrop.slice(0, 200); delete e.zoneCode; }
    else if (!e.dropoffText && aiDrop && (e.direction ?? "") === "city") e.dropoffText = aiDrop.slice(0, 200);
    // Special requests: the parser's reading wins; the AI fills what it missed.
    if (!e.asap && ai.asap === true && !e.time) e.asap = true;
    if (!e.wheelchair && ai.wheelchair === true) e.wheelchair = {
      ...(typeof ai.wheelchair_folding === "boolean" ? { folding: ai.wheelchair_folding } : {}),
      ...(typeof ai.wheelchair_transfer === "boolean" ? { transfer: ai.wheelchair_transfer } : {}) };
    if (!e.childSeat && ai.child_seat === true) e.childSeat = true;
    if (e.vehicles === undefined && n(ai.vehicles, 6) && (ai.vehicles as number) >= 2) e.vehicles = ai.vehicles as number;
    if (!e.split && Array.isArray(ai.split) && ai.split.length >= 2 && ai.split.every((x) => n(x, 20) && x >= 1)) e.split = ai.split as number[];
    return e;
  }

  /** Text that answers exactly the question being asked (a bare number, an address, a name…). */
  private applyStepText(e: Extracted): boolean {
    const t = this.text;
    switch (this.step) {
      case "address":
        // City trip picked up at one of our airports ("en Aeroparque"): a trip FROM the airport; then where to.
        if (this.draft.direction === "city" && e.airport && !e.placeText && offeredAirports(this.deps.cfg).some((a) => a.iata === e.airport)) {
          return this.cityToAirport("from_airport", e.airport);
        }
        if (this.draft.placeArea && t.length >= 3 && !hasTripDetails({ ...e, placeText: undefined, zoneCode: undefined })) {
          const area = this.draft.placeArea; delete this.draft.placeArea;
          this.draft.placeText = (strip(t).includes(strip(area)) ? t : `${t}, ${area}`).slice(0, 200);
          delete this.draft.geoLabel; delete this.draft.lat; delete this.draft.lng; this.clearQuote();
          return true;
        }
        // The address alone ("Honduras 5600, depto 3B") is taken as written; a sentence with other trip details
        // ("…desde el hotel familiar Gorriti hasta Ezeiza, somos tres…") gives only the place it names.
        if (e.placeText && hasTripDetails({ ...e, placeText: undefined })) { this.draft.placeText = e.placeText; this.clearQuote(); return true; }
        // "Honduras 5600, Palermo": a street and number with the neighbourhood is the address, not "just a zone"
        // (found in the 2 Dec tests: a city trip asked "¿Dónde te buscamos?" again).
        const onlyArea = !!e.zoneCode && !hasTripDetails({ ...e, zoneCode: undefined, placeText: undefined });
        if (!e.placeText && onlyArea && /\d/.test(t) && t.length >= 5) { this.draft.placeText = t.slice(0, 200); this.clearQuote(); return true; }
        if (hasTripDetails(e) && !e.placeText) return false;
        if (t.length >= 3) { this.draft.placeText = t.slice(0, 200); this.clearQuote(); return true; }
        return false;
      case "pick": {
        // Typed instead of choosing: that's the address for the side being asked (checked on the map again).
        if (t.length < 3 || hasTripDetails({ ...e, placeText: undefined, dropoffText: undefined, zoneCode: undefined })) return false;
        const side = this.draft.choiceSide;
        delete this.draft.choices; delete this.draft.choiceSide; this.clearQuote();
        if (side === "dropoff") { this.draft.dropoffText = t.slice(0, 200); this.draft.dropGeoAsked = true; delete this.draft.dropLat; delete this.draft.dropLng; delete this.draft.dropGeoLabel; }
        else { this.draft.placeText = t.slice(0, 200); this.draft.geoAsked = true; delete this.draft.lat; delete this.draft.lng; delete this.draft.geoLabel; }
        return true;
      }
      case "dropoff":
        // A city trip whose destination is one of our airports ("aeropuerto ezeiza", 2 Dec log: asked again) is a
        // trip TO the airport: the pickup stays, the zone comes from it.
        if (this.draft.direction === "city" && e.airport && !e.dropoffText && offeredAirports(this.deps.cfg).some((a) => a.iata === e.airport)) {
          return this.cityToAirport("to_airport", e.airport);
        }
        // Where to on a city trip: a sentence gives the place it names, a short answer is taken as written.
        if (this.draft.dropArea && t.length >= 3 && !hasTripDetails({ ...e, placeText: undefined, zoneCode: undefined })) {
          const area = this.draft.dropArea; delete this.draft.dropArea;
          this.draft.dropoffText = (strip(t).includes(strip(area)) ? t : `${t}, ${area}`).slice(0, 200);
          delete this.draft.dropGeoLabel; delete this.draft.dropLat; delete this.draft.dropLng; this.clearQuote();
          return true;
        }
        if (e.dropoffText) { this.draft.dropoffText = e.dropoffText; delete this.draft.dropGeoLabel; delete this.draft.dropLat; delete this.draft.dropLng; this.clearQuote(); return true; }
        if (e.placeText && hasTripDetails({ ...e, placeText: undefined, zoneCode: undefined })) { this.draft.dropoffText = e.placeText; this.clearQuote(); return true; }
        if (t.length >= 3 && !hasTripDetails({ ...e, placeText: undefined, zoneCode: undefined })) { this.draft.dropoffText = t.slice(0, 200); delete this.draft.dropGeoLabel; delete this.draft.dropLat; delete this.draft.dropLng; this.clearQuote(); return true; }
        return false;
      case "name":
        if (t.length >= 2) { this.draft.name = t.slice(0, 120); return true; }
        return false;
      case "payment": {
        const m = typedPayment(t, this.deps.cfg.policy.config.allowed_payment_modes);
        if (m) { this.draft.paymentMode = m; return true; }
        return false;
      }
      case "passengers": case "bags": case "carry": {
        const num = /^\s*(\d{1,2})\s*$/.exec(t);
        const key = this.step === "passengers" ? "passengers" : this.step === "bags" ? "largeBags" : "carryOn";
        const v = num ? +num[1] : parseCount(t, this.step === "passengers" ? "passengers" : this.step === "bags" ? "large" : "carry");
        if (v !== null && (this.step !== "passengers" || v >= 1)) { (this.draft as Record<string, unknown>)[key] = v; this.clearQuote(); return true; }
        return false;
      }
      case "time": {
        const tm = parseTime(t);
        if (tm) { this.draft.time = tm; this.clearQuote(); return true; }
        if (!e.date && !e.flight) this.textOut(this.t("badTime"));
        return false;
      }
      case "flight": {
        const f = parseFlight(t, true) ?? e.flight ?? null;
        if (f) { this.draft.flight = f; this.clearQuote(); return true; }
        // A voice note or message with other trip details (a new request, the time, the hotel…) isn't a wrong
        // flight number: take those details and ask for the flight again, without the "not valid" warning.
        const other = e.direction || e.airport || e.zoneCode || e.placeText || e.date || e.time
          || e.passengers !== undefined || e.largeBags !== undefined || e.carryOn !== undefined || e.wantsStaff;
        if (!other) this.textOut(this.t("badFlight"));
        return false;
      }
      case "date": case "date_pick": {
        if (!e.date && !e.dateOptions) { this.textOut(this.t("badDate")); }
        return false;
      }
      default:
        return false;
    }
  }

  /** Merge extracted details; the passenger's latest statement wins. Returns true if anything changed. */
  private merge(e: Extracted): boolean {
    let changed = false;
    const set = <K extends keyof Draft>(k: K, v: Draft[K] | undefined) => {
      if (v === undefined || this.draft[k] === v) return;
      this.draft[k] = v;
      changed = true;
      if (QUOTE_FIELDS.includes(k)) this.clearQuote();
    };
    set("direction", e.direction);
    set("airport", e.airport);
    // City trips find the zone from the pickup on the map; a neighbourhood name in a message is just a place.
    const city = (e.direction ?? this.draft.direction) === "city";
    if (!city && e.zoneCode && e.zoneCode !== this.draft.zoneCode) { delete this.draft.lat; delete this.draft.lng; }
    if (!city) set("zoneCode", e.zoneCode);
    if (e.placeText && this.step !== "address" && this.step !== "dropoff") set("placeText", e.placeText);
    if (e.dropoffText && this.step !== "dropoff" && e.dropoffText !== this.draft.dropoffText) { set("dropoffText", e.dropoffText); delete this.draft.dropGeoLabel; delete this.draft.dropLat; delete this.draft.dropLng; }
    if (e.direction === "city") { delete this.draft.airport; delete this.draft.flight; delete this.draft.zoneCode; }
    if (e.dateOptions) { this.draft.dateOptions = e.dateOptions; changed = true; }
    set("date", e.date);
    // Arrivals: "pasanos a buscar a las 8:15" is the pickup, not the landing time.
    const arriving = (e.direction ?? this.draft.direction) === "from_airport";
    if (e.pickupTime && arriving) { if (this.draft.pickupTime !== e.pickupTime) { this.draft.pickupTime = e.pickupTime; changed = true; this.clearQuote(); } }
    // 3 Dec: an earlier message saved "taxi a las 16" as the LANDING; said again, it is the pickup, and the landing is
    // asked (a landing at the exact minute of the pickup asked for is that old reading, not a time they gave).
    if (e.pickupTime && arriving && !e.flight && this.draft.time === e.pickupTime && (!e.time || e.time === e.pickupTime)) {
      delete this.draft.time; changed = true; this.clearQuote();
    }
    if (!(arriving && e.pickupTime && e.time === e.pickupTime)) set("time", e.time);
    if (e.flightDeparts) { this.draft.flightDeparts = e.flightDeparts; changed = true; }
    set("flight", e.flight);
    set("passengers", e.passengers);
    set("largeBags", e.largeBags);
    set("carryOn", e.carryOn);
    if (e.wantsStaff) { this.needsStaff = true; }
    if (e.time) delete this.draft.asap;
    else if (e.asap && !this.draft.time) { this.draft.asap = true; changed = true; }
    if (e.wheelchair || e.childSeat) {
      const n = this.draft.needs ?? {};
      if (e.wheelchair) n.wheelchair = { ...n.wheelchair, ...e.wheelchair };
      if (e.childSeat) n.childSeat = true;
      this.draft.needs = n; changed = true;
    }
    if (e.vehicles) { this.draft.vehicles = e.vehicles; changed = true; }
    if (e.split) { this.draft.split = e.split; changed = true; }
    return changed;
  }

  private applyLocation() {
    const { lat, lng, name, address } = this.msg.location!;
    const label = [name, address].filter(Boolean).join(", ").slice(0, 200) || (this.locale === "en" ? "📍 Shared location" : "📍 Ubicación enviada");
    if (this.draft.direction === "city") {
      // City trip: the location answers the question asked (destination when asking where to, else the pickup).
      if (this.step === "dropoff") { this.draft.dropoffText = label; this.draft.dropLat = lat; this.draft.dropLng = lng; this.draft.dropGeoLabel = label; }
      else { this.draft.placeText = label; this.draft.lat = lat; this.draft.lng = lng; this.draft.geoLabel = label; }
      this.clearQuote();
      return this.next();
    }
    const z = zoneFor(lng, lat, zonesForAirport(this.deps.cfg, this.draft.airport));
    if (!z) { this.textOut(this.t("outside")); this.step = "zone"; return this.next(); }
    this.draft.zoneCode = z.code;
    if (!this.draft.airport) { const ap = airportForZone(this.deps.cfg, z.code); if (ap) this.draft.airport = ap.iata; }
    this.draft.lat = lat; this.draft.lng = lng;
    this.draft.placeText = [name, address].filter(Boolean).join(", ").slice(0, 200) || (this.locale === "en" ? "📍 Shared location" : "📍 Ubicación enviada");
    this.clearQuote();
    if (["menu", "done"].includes(this.step)) this.step = "direction";
    return this.next();
  }

  private async applyReply() {
    const [kind, val] = [this.id.split(":")[0], this.id.slice(this.id.indexOf(":") + 1)];
    const cfg = this.deps.cfg;
    switch (kind) {
      case "dir":
        if (val === "from_airport" || val === "to_airport" || val === "city") {
          if (val === "city") { delete this.draft.airport; delete this.draft.flight; delete this.draft.zoneCode; } else delete this.draft.dropoffText;
          this.draft.direction = val; this.clearQuote();
        }
        break;
      case "ap": if (cfg.airports.some((a) => a.active && a.iata === val)) { this.draft.airport = val; this.clearQuote(); } break;
      case "zone":
        if (cfg.zones.some((z) => z.active && z.code === val)) {
          if (this.draft.zoneCode !== val) { delete this.draft.lat; delete this.draft.lng; delete this.draft.placeText; }
          this.draft.zoneCode = val; this.clearQuote();
        }
        break;
      case "date":
        this.draft.date = val === "today" ? this.today : val === "tomorrow" ? addDaysLocal(this.today, 1) : val;
        delete this.draft.dateOptions; this.clearQuote();
        break;
      case "pax": if (val === "more") { this.step = "passengers"; this.textOut(this.t("askPassengers")); return; }
        this.draft.passengers = +val; this.clearQuote(); break;
      case "bags": this.draft.largeBags = +val; this.clearQuote(); break;
      case "carry": this.draft.carryOn = +val; this.clearQuote(); break;
      case "ret":
        if (val.startsWith("add:")) return this.startReturn(val.slice(4));
        break;
      case "pick": {
        const d = this.draft, side = d.choiceSide;
        const c = val === "other" ? undefined : d.choices?.[Number(val)];
        if (c) { this.takeChoice(c); break; }
        // ✏️ Otra dirección: asked once more; that answer is taken as typed if Google still can't place it.
        delete d.choices; delete d.choiceSide; this.clearQuote();
        if (side === "dropoff") { d.dropGeoAsked = true; delete d.dropoffText; delete d.dropLat; delete d.dropLng; this.step = "dropoff"; this.textOut(this.t("askDropoff")); return; }
        d.geoAsked = true; delete d.placeText; delete d.lat; delete d.lng; this.step = "address";
        this.textOut(d.direction === "city" ? this.t("askPickupCity") : this.t("addrNotFound"));
        return;
      }
      case "trip": {
        // Answer to "¿Es un viaje nuevo o querés cambiar el anterior?".
        const pending = this.draft.pendingRoute;
        delete this.draft.pendingRoute;
        if (!pending) break;
        if (val === "new") { this.resetDraft(); this.step = "direction"; }
        else for (const k of ["direction", "airport", "zoneCode", "placeText", "lat", "lng", "dropoffText", "dropGeoLabel", "dropLat", "dropLng", "geoLabel", "geoAsked", "dropGeoAsked", "flight"] as const) delete this.draft[k];
        this.merge(pending);
        this.clearQuote();
        if (["menu", "done", "change"].includes(this.step)) this.step = "direction";
        return this.next();
      }
      case "review":
        if (val === "confirm") return this.confirm();
        if (val === "change") return this.askChange();
        break;
      case "change":
        if (val === "route") { for (const k of ["direction", "airport", "zoneCode", "placeText", "lat", "lng", "flight", "dropoffText", "dropGeoLabel", "dropGeoAsked", "geoAsked", "dropLat", "dropLng"] as const) delete this.draft[k]; }
        if (val === "when") { delete this.draft.date; delete this.draft.time; delete this.draft.pickupTime; this.draft.previewed = this.routeKey(); }   // 📅 → straight to the picker
        if (val === "flight") { delete this.draft.flight; delete this.draft.flightPending; }
        if (val === "people") { delete this.draft.passengers; delete this.draft.largeBags; delete this.draft.carryOn; delete this.draft.vehicleClass; }
        if (val === "vehicle") return this.askVehicle();
        this.clearQuote();
        break;
      case "veh":
        this.draft.vehicleClass = val; this.clearQuote(); break;
      case "name":
        if (val === "profile" && this.conv.profileName) this.draft.name = this.conv.profileName.slice(0, 120);
        return this.confirm();
      case "pay":
        if (cfg.policy.config.allowed_payment_modes.includes(val as PaymentMode)) this.draft.paymentMode = val as PaymentMode;
        return this.confirm();
      default:
        return this.menu(true);
    }
    if (["menu", "done"].includes(this.step)) this.step = "direction";
    return this.next();
  }

  // ------------------------------------------------------------------------------- asking
  private validateDate(): boolean {
    const d = this.draft.date;
    if (!d) return true;
    if (d < this.today) { delete this.draft.date; this.textOut(this.t("pastDate")); return false; }
    if (d > addDaysLocal(this.today, this.deps.cfg.policy.config.max_advance_days)) {
      delete this.draft.date; this.textOut(this.t("tooFar", { days: this.deps.cfg.policy.config.max_advance_days })); return false;
    }
    return true;
  }

  private async next(): Promise<void> {
    const d = this.draft;
    this.validateDate();
    // Two or more cars, or a wheelchair that doesn't fold / a passenger who can't move to the seat: a person
    // arranges it (the bot books one ordinary car). Everything said so far is in the chat for them.
    if (!d.staffNotified && (d.vehicles ?? 1) >= 2) {
      const split = d.split && d.split.length === d.vehicles ? ` (${d.split.join(" + ")})` : "";
      return this.handoff("twoCars", { n: d.vehicles!, split });
    }
    if (!d.staffNotified && needsAdaptedVehicle(d.needs)) return this.handoff("wheelchairStaff");
    // "Para ahora": the earliest time we can take (now + the booking notice, rounded up to 5 minutes).
    if (d.asap && !d.time) {
      const cfg = this.deps.cfg, lead = cfg.policy.config.lead_time_minutes;
      Object.assign(d, earliestPickup(this.deps.now, lead, cfg.timezone)); delete d.asap;
      const day = d.date === this.today ? "" : this.t("asapTomorrow");
      this.textOut(lead > 60 ? this.t("asapLater", { time: d.time!, day, hours: Math.round(lead / 60) }) : this.t("asapNow", { time: d.time!, day }));
    }
    if (d.dateOptions?.length && !d.date) {
      const max = addDaysLocal(this.today, this.deps.cfg.policy.config.max_advance_days);
      const ok = d.dateOptions.filter((o) => o >= this.today && o <= max);
      if (ok.length === 1) { d.date = ok[0]; delete d.dateOptions; }
      else if (ok.length === 0) { delete d.dateOptions; this.textOut(this.t("badDate")); return this.ask("date"); }
      else { d.dateOptions = ok; return this.askDatePick(); }
    }
    // The hotel or address is known but not its zone ("…hasta el hotel familiar Gorriti"): find the zone on the
    // map instead of asking. Only a place at the same house number counts; otherwise the zone question stays.
    if (d.direction !== "city" && !d.zoneCode && d.placeText && this.deps.geocoder && d.zoneLooked !== d.placeText) {
      d.zoneLooked = d.placeText;
      const hit = await this.deps.geocoder.find(d.placeText, nearAirport(this.deps.cfg, d.airport)).catch(() => null);
      const z = hit && !hit.differs ? zoneFor(hit.lng, hit.lat, zonesForAirport(this.deps.cfg, d.airport)) : undefined;
      if (z) d.zoneCode = z.code;
    }
    // Other cities: a zone named or found tells the airport when its city has only one (Godoy Cruz → Mendoza); a
    // zone of another city than the chosen airport is asked again from that airport's own zones.
    if (d.direction !== "city" && d.zoneCode) {
      const zone = this.deps.cfg.zones.find((z) => z.code === d.zoneCode);
      if (!d.airport) { const ap = airportForZone(this.deps.cfg, d.zoneCode); if (ap) d.airport = ap.iata; }
      const ap = offeredAirports(this.deps.cfg).find((a) => a.iata === d.airport);
      if (zone && ap && cityOfZone(zone) !== cityOfAirport(ap)) { delete d.zoneCode; delete d.lat; delete d.lng; delete d.geoLabel; this.clearQuote(); }
    }
    // Price first (like the BCU chat): once the route is known, show the fixed fare with a 📅 button; the passenger
    // picks the day and time after. Fares don't depend on the time, so the price shown is the price booked.
    if (d.direction !== "city" && !d.date && !d.dateOptions && d.direction && d.airport && d.zoneCode && d.placeText
        && d.previewed !== this.routeKey() && await this.preview()) return;
    for (const f of d.direction === "city" ? CITY_ORDER : FIELD_ORDER) {
      if (f === "flight" && (d.direction !== "from_airport" || d.flightPending)) continue;
      if (f === "dropoffText" && d.direction !== "city") continue;
      if (d[f] === undefined || d[f] === "") return this.ask(f);
    }
    if (!d.quoteId || this.quoteExpired()) return this.quote(!!d.quoteId);
    return this.showReview();
  }

  private quoteExpired() { return !this.draft.quoteExpiresAt || new Date(this.draft.quoteExpiresAt) <= this.deps.now; }

  private ask(f: (typeof FIELD_ORDER)[number]) {
    const cfg = this.deps.cfg, d = this.draft;
    const n = (prefix: string, from: number, to: number, more?: boolean) =>
      Array.from({ length: to - from + 1 }, (_, i) => ({ id: `${prefix}:${from + i}`, title: String(from + i) }))
        .concat(more ? [{ id: `${prefix}:more`, title: "10+" }] : []);
    switch (f) {
      case "direction":
        this.step = "direction";
        this.replies.push({ type: "buttons", text: this.t("askDirection"), buttons: [
          { id: "dir:from_airport", title: this.t("btnFrom") }, { id: "dir:to_airport", title: this.t("btnTo") }, { id: "dir:city", title: this.t("btnCity") }] });
        return;
      case "airport":
        this.step = "airport";
        {
          // Up to 3 airports fit as buttons; more go in a list (WhatsApp allows 10 rows). Buenos Aires first.
          const airports = offeredAirports(cfg);
          if (airports.length <= 3) {
            this.replies.push({ type: "buttons", text: this.t("askAirport"),
              buttons: airports.map((a) => ({ id: `ap:${a.iata}`, title: a.iata === "EZE" ? this.t("btnEZE") : a.iata === "AEP" ? this.t("btnAEP") : airportButton(a) })) });
          } else {
            this.replies.push({ type: "list", text: this.t("askAirport"), button: this.t("airportButton"),
              rows: airports.slice(0, 10).map((a) => ({ id: `ap:${a.iata}`, title: a.iata === "EZE" ? this.t("btnEZE") : a.iata === "AEP" ? this.t("btnAEP") : airportButton(a),
                description: cityOfAirport(a) })) });
          }
        }
        return;
      case "zoneCode":
        this.step = "zone";
        this.replies.push({ type: "list", text: this.t("askZone", { endpoint: this.t(d.direction === "to_airport" ? "endpointTo" : "endpointFrom") }),
          button: this.t("zoneButton"), rows: zonesForAirport(cfg, d.airport).slice(0, 10).map((z) => ({ id: `zone:${z.code}`, title: z.name.slice(0, 24) })) });
        return;
      case "placeText":
        this.step = "address";
        this.textOut(d.direction === "city" ? this.t("askPickupCity") : this.t("askAddress", { zone: cfg.zones.find((z) => z.code === d.zoneCode)?.name ?? "" }));
        return;
      case "dropoffText":
        this.step = "dropoff";
        this.textOut(this.t("askDropoff"));
        return;
      case "date":
        this.step = "date";
        if (this.deps.dateFlowId && !d.time) return this.askDateTimeForm();
        this.replies.push({ type: "buttons", text: `${this.t("askDate", { what: this.t(d.direction === "to_airport" ? "dateTo" : "dateFrom") })}\n${this.t("dateHint")}`,
          buttons: [{ id: "date:today", title: this.t("btnToday") }, { id: "date:tomorrow", title: this.t("btnTomorrow") }] });
        return;
      case "time":
        this.step = "time";
        if (d.direction === "to_airport" && d.flightDeparts) {
          // They told us when the flight leaves: suggest leaving the airport's lead time before (Ezeiza 3 h, Aeroparque 2 h).
          const [h, m] = d.flightDeparts.split(":").map(Number);
          const back = departureLeadMinutes(offeredAirports(cfg).find((a) => a.iata === d.airport)), mins = ((h * 60 + m - back) % 1440 + 1440) % 1440;
          const sug = `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
          this.textOut(this.t("askTimeFlight", { departs: d.flightDeparts, suggest: sug, hours: String(back / 60) }));
          return;
        }
        this.textOut(this.t(d.direction === "to_airport" ? "askTimeTo" : "askTimeFrom"));
        return;
      case "flight":
        this.step = "flight";
        // 🔎 Find my flight (2 Dec): the passenger who doesn't know the number picks it from that day's arrivals.
        this.replies.push({ type: "buttons", text: this.t("askFlight"), buttons: [
          { id: "fl:search", title: this.locale === "en" ? "🔎 Find my flight" : "🔎 Buscar mi vuelo" },
          { id: "fl:none", title: this.locale === "en" ? "I don't have it" : "No lo tengo" }] });
        return;
      case "passengers":
        this.step = "passengers";
        this.replies.push({ type: "list", text: this.t("askPassengers"), button: this.t("paxButton"), rows: n("pax", 1, 9, true) });
        return;
      case "largeBags":
        this.step = "bags";
        this.replies.push({ type: "list", text: this.t("askBags"), button: this.t("bagsButton"), rows: n("bags", 0, 9) });
        return;
      case "carryOn":
        this.step = "carry";
        this.replies.push({ type: "list", text: this.t("askCarry"), button: this.t("carryButton"), rows: n("carry", 0, 9) });
        return;
    }
  }

  /** One message with a "Pick date & time" button that opens the calendar form (typed answers still work). */
  private askDateTimeForm() {
    const cfg = this.deps.cfg, d = this.draft, to = d.direction === "to_airport";
    this.replies.push({
      type: "flow", flowId: this.deps.dateFlowId!, screen: "WHEN", token: `dt:${this.conv.id}`,
      cta: this.t("flowCta"),
      text: `${this.t("askDate", { what: this.t(to ? "dateTo" : "dateFrom") })}\n${this.t("flowHint")}`,
      data: {
        intro: this.t(to ? "flowIntroTo" : "flowIntroFrom"),
        min_date: this.today, max_date: addDaysLocal(this.today, cfg.policy.config.max_advance_days),
        date_label: this.t("flowDate"), hour_label: this.t(to ? "flowHourTo" : "flowHourFrom"), minute_label: this.t("flowMinute"),
      },
    });
  }

  private applyDateTimeForm() {
    const f = this.msg.flow ?? {};
    const date = /^\d{4}-\d{2}-\d{2}$/.test(f.date ?? "") ? f.date : (Number.isFinite(Number(f.date)) && f.date ? new Date(Number(f.date)).toISOString().slice(0, 10) : null);
    const hh = /^\d{1,2}$/.test(f.hour ?? "") ? f.hour!.padStart(2, "0") : null;
    const mm = /^\d{1,2}$/.test(f.minute ?? "") ? f.minute!.padStart(2, "0") : "00";
    if (date) this.draft.date = date;
    if (hh && +hh < 24 && +mm < 60) this.draft.time = `${hh}:${mm}`;
    delete this.draft.dateOptions;
    this.clearQuote();
    if (["menu", "done", "handoff"].includes(this.step)) this.step = "direction";
    return this.next();
  }

  private askDatePick() {
    this.step = "date_pick";
    this.replies.push({ type: "buttons", text: this.t("askDateWhich"),
      buttons: this.draft.dateOptions!.slice(0, 3).map((o) => ({ id: `date:${o}`, title: this.longDate(o) })) });
  }

  private askChange() {
    this.step = "change";
    const rows = [
      { id: "change:route", title: this.t("chRoute") }, { id: "change:when", title: this.t("chWhen") },
      ...(this.draft.direction === "from_airport" ? [{ id: "change:flight", title: this.t("chFlight") }] : []),
      { id: "change:people", title: this.t("chPeople") },
      ...((this.draft.options ?? []).filter((o) => o.eligible && o.amountMinor !== null).length > 1 ? [{ id: "change:vehicle", title: this.t("chVehicle") }] : []),
      { id: "change:cancel", title: this.t("chCancel") },
    ];
    this.replies.push({ type: "list", text: this.t("askChange"), button: this.t("changeButton"), rows });
  }

  private askVehicle() {
    this.step = "vehicle";
    const rows = (this.draft.options ?? []).filter((o) => o.eligible && o.amountMinor !== null).map((o) => ({
      id: `veh:${o.code}`, title: this.vehicleLabel(o.code), description: formatMoney(o.amountMinor!, o.currency!, this.locale),
    }));
    this.replies.push({ type: "list", text: this.t("askVehicle"), button: this.t("vehButton"), rows });
  }

  // ------------------------------------------------------------------------------- quote & review
  private async quote(repriced: boolean) {
    const d = this.draft, cfg = this.deps.cfg;
    if (d.direction === "city") return this.quoteCityTrip(repriced);
    const input = {
      direction: d.direction!, airport: d.airport!, zoneCode: d.zoneCode!, place: { text: d.placeText!, lat: d.lat ?? null, lng: d.lng ?? null },
      date: d.date!, time: d.time!, flightDesignator: d.direction === "from_airport" ? d.flight : null,
      pickupTime: d.direction === "from_airport" ? d.pickupTime ?? null : null,
      passengers: d.passengers!, largeBags: d.largeBags!, carryOn: d.carryOn!, vehicleClass: d.vehicleClass ?? null, locale: this.locale,
    };
    // A shared location already has its point; a typed address is checked on Google Maps (when configured).
    delete d.geoLabel;
    const geo = d.lat != null ? null : this.deps.geocoder ?? null;
    const placed = await quoteWithPlace(input, cfg, { now: this.deps.now }, geo, cfg.zones.find((z) => z.code === d.zoneCode)?.name);
    if (geo && !placed.found && !d.geoAsked) {
      // Not on the map, or Google means another place: offer its options; else ask once for street and number (or
      // the hotel's name); the second answer is taken as typed.
      if (await this.offerChoices("pickup", d.placeText!)) return;
      d.geoAsked = true; delete d.placeText;
      this.textOut(this.t("addrNotFound"));
      return this.next();
    }
    if (placed.found) {
      d.geoLabel = placed.found.label;
      if (placed.zoneChangedTo && placed.zoneChangedTo !== d.zoneCode) {
        d.zoneCode = placed.zoneChangedTo;
        this.textOut(this.t("zoneMoved", { zone: cfg.zones.find((z) => z.code === placed.zoneChangedTo)?.name ?? placed.zoneChangedTo }));
      }
    }
    const r = placed.result;

    if (r.kind === "invalid") {
      const e = r.errors[0];
      if (e.field === "time" || e.field === "date") {
        delete d.time;
        if (e.code === "too_far_ahead") { delete d.date; this.textOut(this.t("tooFar", { days: cfg.policy.config.max_advance_days })); }
        else this.textOut((cfg.policy.config.lead_time_minutes > 0 ? this.t("tooSoon", { hours: Math.round(cfg.policy.config.lead_time_minutes / 60) }) : this.t("timePassed")));
      } else if (e.field === "flightDesignator") { delete d.flight; this.textOut(this.t("badFlight")); }
      else if (e.field === "vehicleClass") { delete d.vehicleClass; }
      else if (e.field.startsWith("place")) { delete d.placeText; delete d.lat; delete d.lng; this.textOut(this.t("outside")); }
      else if (e.field === "zoneCode") { delete d.zoneCode; }
      else if (["passengers", "largeBags", "carryOn"].includes(e.field)) { delete (d as Record<string, unknown>)[e.field]; }
      else return this.handoff("staffOn");
      return this.next();
    }
    if (r.kind === "manual") {
      return r.reasons.includes("no_vehicle_fits") ? this.handoff("noVehicle", { pax: d.passengers! }) : this.handoff("manual");
    }

    this.stampTyped(r.journey);
    const expiresAt = addMinutes(this.deps.now, cfg.policy.config.quote_expiry_minutes).toISOString();
    const { id } = await this.deps.store.insertQuote({
      operatorId: cfg.operatorId, sessionHash: await sessionHash(`wa:${this.conv.waId}`), source: "whatsapp", kind: "priced",
      journey: r.journey, vehicleClass: r.vehicleClass, fare: r.fare, policyId: cfg.policy.id, manualReasons: [], expiresAt,
    });
    d.quoteId = id; d.quoteExpiresAt = expiresAt; d.vehicleClass = r.vehicleClass; d.options = r.options;
    (d as Record<string, unknown>).fare = { total: r.fare.totalMinor, currency: r.fare.currency, demo: r.fare.isDemo };
    (d as Record<string, unknown>).pickupAt = r.journey.pickupAt;
    (d as Record<string, unknown>).buffer = r.journey.flight?.bufferMinutes ?? null;
    if (repriced) this.textOut(this.t("repriced"));
    // A pickup time asked for that the quote couldn't use (before landing or > 6 h after): say so, never drop it silently.
    if (d.direction === "from_airport" && d.pickupTime && d.time && this.when(r.journey.pickupAt).slice(-5) !== d.pickupTime) {
      this.textOut(this.t("pickupAskedOff", { asked: d.pickupTime, landing: d.time, at: this.when(r.journey.pickupAt).slice(-5) }));
    }
    return this.showReview();
  }

  /** A place chosen from the list keeps the passenger's own words on the booking (learned when the trip completes). */
  private stampTyped(journey: { direction: string; pickup: { originalText?: string; label?: string }; dropoff: { originalText?: string; label?: string } }) {
    const d = this.draft;
    const placeSide = journey.direction === "from_airport" ? journey.dropoff : journey.pickup;
    if (d.placeTyped && d.geoLabel && d.geoLabel === d.placeText) placeSide.originalText = d.placeTyped;
    if (d.dropTyped && d.dropGeoLabel && d.dropGeoLabel === d.dropoffText && journey.direction === "city") journey.dropoff.originalText = d.dropTyped;
  }

  /** "¿Es alguno de estos?": up to 3 places Google offers for an address it couldn't confirm, plus "Otra dirección". */
  private async offerChoices(side: "pickup" | "dropoff", typed: string): Promise<boolean> {
    const geo = this.deps.geocoder;
    if (!geo?.candidates || !typed) return false;
    const near = this.draft.direction !== "city" ? nearAirport(this.deps.cfg, this.draft.airport) : undefined;
    const cands = (await geo.candidates(typed, near).catch(() => [])).filter((c) => c.label && Number.isFinite(c.lat));
    if (!cands.length) return false;
    this.draft.choices = cands.map((c) => ({ label: c.label.slice(0, 200), lat: c.lat, lng: c.lng }));
    this.draft.choiceSide = side;
    this.step = "pick";
    const cut = (x: string, n: number) => (x.length > n ? x.slice(0, n - 1) + "…" : x);
    this.replies.push({
      type: "list", text: this.t("pickWhich", { typed: cut(typed, 60) }), button: this.t("pickButton"),
      rows: [...this.draft.choices.map((c, i) => {
        const [name, ...rest] = c.label.split(", ");
        return { id: `pick:${i}`, title: cut(name, 24), description: cut(rest.join(", "), 72) };
      }), { id: "pick:other", title: this.t("pickOther") }],
    });
    return true;
  }

  /** The passenger chose one of Google's places (or typed another address) for the side being asked. */
  private takeChoice(c: { label: string; lat: number; lng: number }) {
    const d = this.draft;
    if (d.choiceSide === "dropoff") { d.dropTyped = d.dropoffText; d.dropoffText = c.label; d.dropLat = c.lat; d.dropLng = c.lng; d.dropGeoLabel = c.label; }
    else {
      d.placeTyped = d.placeText;
      d.placeText = c.label; d.lat = c.lat; d.lng = c.lng; d.geoLabel = c.label;
      if (d.direction !== "city") { const z = zoneFor(c.lng, c.lat, zonesForAirport(this.deps.cfg, d.airport)); if (z) d.zoneCode = z.code; }
    }
    delete d.choices; delete d.choiceSide;
    this.clearQuote();
  }

  /** City trip: both addresses on the map (each asked again once if not found), priced by road distance. */
  private async quoteCityTrip(repriced: boolean) {
    const d = this.draft, cfg = this.deps.cfg;
    // A pickup that is only a neighbourhood ("de Palermo"): the car needs a door, so ask where in it before any price.
    // A drop-off neighbourhood is enough (owner, 1 Dec): priced to its centre.
    for (const side of ["pickup"] as const) {
      const text = side === "pickup" ? d.placeText : d.dropoffText;
      const hasPoint = side === "pickup" ? d.lat != null : d.dropLat != null;
      const area = !hasPoint && text ? areaOnly(text, cfg.zones.map((z) => z.name)) : null;
      if (area) {
        if (side === "pickup") { d.placeArea = area; delete d.placeText; this.step = "address"; }
        else { d.dropArea = area; delete d.dropoffText; this.step = "dropoff"; }
        this.textOut(this.t(side === "pickup" ? "askExactFrom" : "askExactIn", { area }));
        return;
      }
    }
    const geo = this.deps.geocoder ?? null;
    delete d.geoLabel; delete d.dropGeoLabel;
    const placed = await quoteCity({
      direction: "city", airport: "", zoneCode: "", place: { text: d.placeText!, lat: d.lat ?? null, lng: d.lng ?? null },
      dropoff: { text: d.dropoffText!, lat: d.dropLat ?? null, lng: d.dropLng ?? null }, date: d.date!, time: d.time!, passengers: d.passengers!, largeBags: d.largeBags!,
      carryOn: d.carryOn!, vehicleClass: d.vehicleClass ?? null, locale: this.locale,
    }, cfg, { now: this.deps.now }, geo, !!d.geoAsked && !!d.dropGeoAsked);
    if (geo && !placed.found && !d.geoAsked) {
      if (await this.offerChoices("pickup", d.placeText!)) return;
      d.geoAsked = true; delete d.placeText; this.textOut(this.t("addrNotFound")); return this.next();
    }
    if (geo && !placed.dropoffFound && !d.dropGeoAsked) {
      if (await this.offerChoices("dropoff", d.dropoffText!)) return;
      d.dropGeoAsked = true; delete d.dropoffText; this.textOut(this.t("addrNotFoundDrop")); return this.next();
    }
    if (placed.found) d.geoLabel = placed.found.label;
    if (placed.dropoffFound) d.dropGeoLabel = placed.dropoffFound.label;
    const r = placed.result;
    if (r.kind === "invalid") {
      const e = r.errors[0];
      if (e.field === "time" || e.field === "date") {
        delete d.time;
        if (e.code === "too_far_ahead") { delete d.date; this.textOut(this.t("tooFar", { days: cfg.policy.config.max_advance_days })); }
        else this.textOut(cfg.policy.config.lead_time_minutes > 0 ? this.t("tooSoon", { hours: Math.round(cfg.policy.config.lead_time_minutes / 60) }) : this.t("timePassed"));
      } else if (e.field.startsWith("dropoff")) { delete d.dropoffText; this.textOut(this.t("outside")); }
      else if (e.field.startsWith("place")) { delete d.placeText; delete d.lat; delete d.lng; this.textOut(this.t("outside")); }
      else if (e.field === "vehicleClass") { delete d.vehicleClass; }
      else if (["passengers", "largeBags", "carryOn"].includes(e.field)) { delete (d as Record<string, unknown>)[e.field]; }
      else return this.handoff("staffOn");
      return this.next();
    }
    if (r.kind === "manual") return r.reasons.includes("no_vehicle_fits") ? this.handoff("noVehicle", { pax: d.passengers! }) : this.handoff("manual");
    this.stampTyped(r.journey);
    const expiresAt = addMinutes(this.deps.now, cfg.policy.config.quote_expiry_minutes).toISOString();
    const { id } = await this.deps.store.insertQuote({
      operatorId: cfg.operatorId, sessionHash: await sessionHash(`wa:${this.conv.waId}`), source: "whatsapp", kind: "priced",
      journey: r.journey, vehicleClass: r.vehicleClass, fare: r.fare, policyId: cfg.policy.id, manualReasons: [], expiresAt,
    });
    d.quoteId = id; d.quoteExpiresAt = expiresAt; d.vehicleClass = r.vehicleClass; d.options = r.options;
    (d as Record<string, unknown>).fare = { total: r.fare.totalMinor, currency: r.fare.currency, demo: r.fare.isDemo };
    (d as Record<string, unknown>).pickupAt = r.journey.pickupAt;
    (d as Record<string, unknown>).buffer = null;
    if (repriced) this.textOut(this.t("repriced"));
    return this.showReview();
  }

  private routeKey() {
    const d = this.draft;
    return [d.direction, d.airport, d.zoneCode, d.placeText, d.dropoffText ?? "", d.passengers ?? "", d.largeBags ?? ""].join("|");
  }

  /** The price card before the day and time. False if it can't be priced yet (the normal questions go on). */
  private async preview(): Promise<boolean> {
    const d = this.draft, cfg = this.deps.cfg;
    d.previewed = this.routeKey();
    const pax = d.passengers ?? 1, bags = d.largeBags ?? 1, carry = d.carryOn ?? 0;
    const input = {
      direction: d.direction!, airport: d.airport!, zoneCode: d.zoneCode!, place: { text: d.placeText!, lat: d.lat ?? null, lng: d.lng ?? null },
      date: addDaysLocal(this.today, 1), time: "12:00", flightDesignator: null,       // any day: the fare doesn't change with it
      passengers: pax, largeBags: bags, carryOn: carry, vehicleClass: d.vehicleClass ?? null, locale: this.locale,
    };
    const geo = d.lat != null ? null : this.deps.geocoder ?? null;
    const placed = await quoteWithPlace(input, cfg, { now: this.deps.now, allowMissingFlight: true }, geo,
      cfg.zones.find((z) => z.code === d.zoneCode)?.name).catch(() => null);
    if (!placed || placed.result.kind !== "priced") return false;
    if (placed.found) {
      d.geoLabel = placed.found.label;
      if (placed.zoneChangedTo && placed.zoneChangedTo !== d.zoneCode) d.zoneCode = placed.zoneChangedTo;
    }
    const r = placed.result;
    const { from, to } = this.places();
    const brand = cfg.name || "SoyTuTaxi";
    this.step = "date";                         // the card is the date question: typing "mañana 06:00" works too
    this.replies.push({
      type: "buttons",
      ...(this.deps.reviewImage ? { headerImage: this.deps.reviewImage } : {}),
      text: this.t("preview", {
        brand, from, to,
        people: d.passengers !== undefined ? this.t("previewPeople", { pax, bags }) : this.t("previewPeopleGuess", { pax, bags }),
        vehicle: this.vehicleLabel(r.vehicleClass), price: formatMoney(r.fare.totalMinor, r.fare.currency, this.locale),
        demo: r.fare.isDemo ? this.t("demo") : "",
      }),
      footer: this.t("reviewFooter", { brand }),
      buttons: [{ id: "change:when", title: this.t("btnWhen") }, { id: "review:change", title: this.t("btnChange") }, { id: "review:staff", title: this.t("btnStaff") }],
    });
    return true;
  }

  /** Origen / Destino lines for the summary cards, with ✅ when the map confirmed the place. */
  private places() {
    const d = this.draft, cfg = this.deps.cfg;
    const zone = cfg.zones.find((z) => z.code === d.zoneCode)?.name ?? "";
    const typed = d.geoLabel ?? d.placeText ?? "";
    const checked = !!d.geoLabel || d.lat != null;
    // City trips show the address as found (the zone is only an airport-fare area, and may be left from an old chat).
    const place = `${typed}${zone && d.direction !== "city" && !typed.includes(zone) ? ` (${zone})` : ""} ${checked ? "✅" : this.t("unverified")}`;
    if (d.direction === "city") {
      const to = d.dropGeoLabel ?? d.dropoffText ?? "";
      return { from: place, to: `${to} ${d.dropGeoLabel ? "✅" : this.t("unverified")}` };
    }
    const ap = cfg.airports.find((a) => a.iata === d.airport);
    const airport = `${ap?.name ?? d.airport} (${d.airport}) ✅`;
    const [from, to] = d.direction === "from_airport" ? [airport, place] : [place, airport];
    return { from, to };
  }

  private showReview() {
    const d = this.draft as Draft & { fare?: { total: number; currency: string; demo: boolean }; pickupAt?: string; buffer?: number | null };
    const cfg = this.deps.cfg;
    // ✅ when Google confirmed the address (or the passenger shared their location), as on the 247 CarZ summary.
    const { from, to } = this.places();
    const modes = cfg.policy.config.allowed_payment_modes
      .filter((m) => ["prepaid", "pay_on_pickup_cash", "pay_on_pickup_card"].includes(m))
      .map((m) => this.t(`payMode_${m}` as Parameters<typeof say>[1]));
    const pay = modes.length ? this.t("reviewPay", { modes: modes.join(this.t("reviewPayOr")) }) : "";
    const mins = Math.max(1, Math.round((new Date(d.quoteExpiresAt!).getTime() - this.deps.now.getTime()) / 60000));
    const brand = cfg.name || "SoyTuTaxi";
    this.step = "review";
    const amend = d.amendRef ? this.t("amendHeader", { ref: d.amendRef, was: d.amendOld ? this.when(d.amendOld.pickupAt) : "" }) : "";
    this.replies.push({
      type: "buttons",
      ...(this.deps.reviewImage && !amend ? { headerImage: this.deps.reviewImage } : {}),
      text: amend + this.t("review", {
        brand, from, to, when: this.when(d.pickupAt!),
        flight: d.flight ? this.t("reviewFlight", { flight: d.flight, time: d.time! })
          : d.direction === "from_airport" && d.flightPending ? this.t("reviewFlightPending", { time: d.time! }) : "",
        people: this.t("reviewPeople", { pax: d.passengers!, bags: d.largeBags!, carry: d.carryOn! }),
        vehicle: this.vehicleLabel(d.vehicleClass!), price: formatMoney(d.fare!.total, d.fare!.currency, this.locale),
        demo: d.fare!.demo ? this.t("demo") : "", mins, pay,
      }) + (d.buffer ? this.t("pickupNote", { buffer: d.buffer }) : "") + this.needsLine() + this.t("reviewStaff"),
      footer: this.t("reviewFooter", { brand }),
      // WhatsApp allows 3 buttons: 📅 opens the date & time picker straight away; a person is one word away ("staff").
      buttons: amend
        ? [{ id: "review:confirm", title: this.t("btnConfirmChange") }, { id: "review:change", title: this.t("btnChange") }, { id: "amend:keep", title: this.t("btnKeepBooking") }]
        : [{ id: "review:confirm", title: this.t("btnConfirm") }, { id: "change:when", title: this.t("btnWhen") }, { id: "review:change", title: this.t("btnChange") }],
    });
  }

  // ------------------------------------------------------------------------------- changing a booking
  private canAmend() { return !!(this.deps.changeBooking && this.deps.bookingForChange); }

  /** Start changing a booking: which one (named, the last one, or the only one), load it, apply what they said. */
  private async startAmend(reference: string | null, extracted: Extracted | null): Promise<void> {
    const now = this.deps.now.getTime();
    const open = (await this.deps.bookingsForPhone(this.phone).catch(() => [] as BookingSummary[]))
      .filter((b) => ["needs_driver", "held", "confirmed", "requested"].includes(b.state) && new Date(b.pickupAt).getTime() > now);
    const named = reference ?? /\b(STT-[A-Z0-9]{4,10})\b/i.exec(this.text)?.[1]?.toUpperCase() ?? null;
    const ref = named ?? open.find((b) => b.reference === this.draft.lastRef)?.reference ?? (open.length === 1 ? open[0].reference : null);
    if (!open.length && !named) { this.textOut(this.t("amendNone")); return this.menu(false); }
    if (!ref) {
      this.step = "done";
      this.replies.push({ type: "buttons", text: this.t("amendWhich"),
        buttons: open.slice(0, 3).map((b) => ({ id: `bk:change:${b.reference}`, title: `✏️ ${b.reference}` })) });
      return;
    }
    const seed = await this.deps.bookingForChange!(this.phone, ref).catch(() => null);
    if (!seed) { this.textOut(this.t("amendNone")); return this.menu(false); }
    const place = seed.direction === "from_airport" ? seed.dropoff : seed.pickup;
    const drop = seed.direction === "city" ? seed.dropoff : null;
    const keep = { name: this.draft.name ?? seed.name ?? undefined, lastRef: this.draft.lastRef, lastUrl: this.draft.lastUrl };
    this.draft = {
      ...keep, amendRef: seed.reference, amendOld: { pickupAt: seed.pickupAt, amountMinor: seed.amountMinor, currency: seed.currency },
      direction: seed.direction, airport: seed.airport ?? undefined, zoneCode: seed.zoneCode ?? undefined,
      placeText: place?.label ?? undefined, lat: place?.lat ?? undefined, lng: place?.lng ?? undefined, geoLabel: place?.label ?? undefined,
      ...(drop ? { dropoffText: drop.label, dropLat: drop.lat ?? undefined, dropLng: drop.lng ?? undefined, dropGeoLabel: drop.label } : {}),
      date: seed.date, time: seed.time, flight: seed.flight ?? undefined,
      passengers: seed.passengers, largeBags: seed.largeBags, carryOn: seed.carryOn, vehicleClass: seed.vehicleClass ?? undefined,
      paymentMode: seed.paymentMode as Draft["paymentMode"],
    };
    this.draft.previewed = this.routeKey();
    if (extracted && this.applyAmendChanges(extracted)) return this.next();
    this.step = "amend";
    this.textOut(this.t("amendWhat", { ref: seed.reference, when: this.when(seed.pickupAt) }));
  }

  /** The passenger's words on the booking being changed. Returns true if anything changed. */
  private applyAmendChanges(e: Extracted): boolean {
    const d = this.draft;
    const before = JSON.stringify([d.placeText, d.dropoffText, d.date, d.time, d.pickupTime, d.flight, d.passengers, d.largeBags, d.carryOn]);
    // Only what can change on the same booking: not the kind of trip or the airport.
    const e2: Extracted = { ...e, direction: undefined, airport: undefined, wantsStaff: e.wantsStaff };
    // "la dirección es Gorriti 4000", "nueva dirección: …", or just "Gorriti 4000" while we wait for the change.
    if (!e2.placeText && !e2.dropoffText) {
      const m = /\b(?:direcci[oó]n|domicilio|address|hotel)\b(?:\s+(?:nueva|new))?(?:\s+(?:es|is|ahora es|now is|:|a|to|por))?\s*:?\s+(.{3,120})$/i.exec(this.text.trim());
      const bare = this.step === "amend" && /^[a-záéíóúñü .'-]{3,40}\s+\d{1,5}\b.{0,60}$/i.test(this.text.trim()) ? this.text.trim() : null;
      const typed = (m?.[1] ?? bare)?.replace(/[.!]+$/, "").trim();
      if (typed && !/^\d+$/.test(typed)) e2.placeText = typed;
    }
    if (e2.placeText && strip(e2.placeText) === strip(d.placeText ?? "")) delete e2.placeText;
    if (e2.placeText) { delete d.lat; delete d.lng; delete d.geoLabel; delete d.geoAsked; }
    if (e2.dropoffText && d.direction !== "city") { e2.placeText ??= e2.dropoffText; delete e2.dropoffText; }
    this.merge(e2);
    const after = JSON.stringify([d.placeText, d.dropoffText, d.date, d.time, d.pickupTime, d.flight, d.passengers, d.largeBags, d.carryOn]);
    if (before === after) return false;
    if (e.passengers !== undefined || e.largeBags !== undefined || e.carryOn !== undefined) delete d.vehicleClass;   // re-pick the car
    this.clearQuote();
    return true;
  }

  private async amendWith(e: Extracted): Promise<void> {
    if (this.applyAmendChanges(e)) return this.next();
    if (!this.draft.amendAsked) { this.draft.amendAsked = true; this.textOut(this.t("amendWhatAgain")); return; }
    return this.handoff("staffOn");
  }

  /** Apply the new quote to the same booking (wa_passenger_change, via WhatsApp). */
  private async applyAmend(): Promise<void> {
    const d = this.draft, ref = d.amendRef!;
    try {
      const r = await this.deps.changeBooking!(this.phone, ref, d.quoteId!, await sessionHash(`wa:${this.conv.waId}`), true);
      const price = r.new.amountMinor != null && r.new.currency ? formatMoney(r.new.amountMinor, r.new.currency, this.locale) : "";
      this.textOut(this.t("amendDone", { ref, when: this.when(r.new.pickupAt), price }) + (r.driverAssigned ? this.t("amendDriverAgain") : ""));
      return this.endAmend(false);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.code === "quote_expired") return this.quote(true);
      if (e.code === "pickup_too_soon") { delete d.time; this.clearQuote(); this.textOut(this.t("timePassed")); return this.next(); }
      const WHY: Record<string, [string, string]> = {
        driver_on_the_way: ["el chofer ya está en camino", "the driver is already on the way"], trip_started: ["el viaje ya empezó", "the trip has started"],
        already_cancelled: ["la reserva está cancelada", "the booking is cancelled"], already_closed: ["el viaje ya terminó", "the trip has finished"],
        booking_not_found: ["no encuentro esa reserva para tu número", "I can't find that booking for your number"],
        paid_price_change: ["ya está pagada online y el precio cambia", "it's paid online and the price changes"],
        manual_quote_required: ["ese viaje lo cotiza una persona", "a person has to price that trip"],
        flight_required: ["falta el número de vuelo", "the flight number is missing"],
      };
      const why = (WHY[e.code] ?? ["no se pudo hacer el cambio", "the change couldn't be made"])[this.locale === "en" ? 1 : 0];
      this.textOut(this.t("amendFailed", { ref, why }));
      if (["paid_price_change", "manual_quote_required", "flight_required"].includes(e.code)) return this.handoff("staffOn");
      return this.endAmend(false);
    }
  }

  private endAmend(kept: boolean) {
    const ref = this.draft.amendRef;
    if (kept && ref) this.textOut(this.t("amendKept", { ref }));
    this.draft = { name: this.draft.name, lastRef: this.draft.lastRef ?? ref, lastUrl: this.draft.lastUrl };
    this.step = "done";
  }

  /** Special requests in words, for the summary and the booking notes the driver sees. */
  private needsText(lang: "es" | "en" = this.locale === "en" ? "en" : "es"): string {
    return needsText(this.draft.needs, lang);
  }

  private needsLine() {
    const txt = this.needsText();
    return txt ? this.t("reviewNeeds", { needs: txt }) : "";
  }

  // ------------------------------------------------------------------------------- booking
  private async confirm(): Promise<void> {
    const d = this.draft, cfg = this.deps.cfg;
    if (!d.quoteId && this.step === "done" && d.lastRef) {   // a second tap on an old "Confirm" button
      this.textOut(this.t("booked", { ref: d.lastRef, url: d.lastUrl ?? "" }));
      return;
    }
    if (!d.quoteId) return this.next();
    if (this.quoteExpired()) return this.quote(true);
    if (d.amendRef) return this.applyAmend();
    if (!d.name) {
      this.step = "name";
      if (this.conv.profileName) {
        this.replies.push({ type: "buttons", text: this.t("askName"), buttons: [{ id: "name:profile", title: this.t("btnUseName", { name: this.conv.profileName.slice(0, 10) }) }] });
      } else this.textOut(this.t("askName"));
      return;
    }
    const modes = cfg.policy.config.allowed_payment_modes;
    if (!d.paymentMode) {
      if (modes.length === 1) d.paymentMode = modes[0];
      else {
        this.step = "payment";
        this.replies.push({ type: "buttons", text: `${this.t("askPay")}\n_${this.t("payNote")}_`,
          buttons: modes.slice(0, 3).map((m) => ({ id: `pay:${m}`, title: this.t(`pay_${m}` as never) })) });
        return;
      }
    }
    return this.book();
  }

  /** Return trip: same airport, address, people, bags, vehicle, name and payment, the other way round. Asks only date, time (and flight). */
  private startReturn(ref: string) {
    const seed = this.draft.retSeed;
    if (!seed || seed.ref !== ref) { this.textOut(this.t("returnExpired")); return this.menu(false); }
    this.draft = {
      name: this.draft.name, lastRef: this.draft.lastRef, lastUrl: this.draft.lastUrl,
      direction: seed.direction === "from_airport" ? "to_airport" : "from_airport", airport: seed.airport, zoneCode: seed.zoneCode,
      placeText: seed.placeText, lat: seed.lat, lng: seed.lng, passengers: seed.passengers, largeBags: seed.largeBags, carryOn: seed.carryOn,
      vehicleClass: seed.vehicleClass, paymentMode: seed.paymentMode, returnOf: seed.ref, returnOfKey: seed.key,
    };
    const place = seed.placeText.split(",")[0];
    this.textOut(this.t(this.draft.direction === "to_airport" ? "returnStartTo" : "returnStartFrom", { place, airport: seed.airport, ref: seed.ref }));
    this.step = "direction";
    return this.next();
  }

  private async book(): Promise<void> {
    const d = this.draft, cfg = this.deps.cfg;
    const idempotencyKey = `wa:${this.msg.id}`;
    const contact = { name: d.name!, phone: this.phone, email: null, locale: this.locale };
    const token = await deriveStatusToken(this.deps.statusTokenSecret, cfg.operatorId, idempotencyKey);
    // Drivers read Spanish: special requests go into the notes in Spanish, after "Vuelta de …" for a return.
    const notes = [d.returnOf ? `Vuelta de ${d.returnOf}` : "", this.needsText("es")].filter(Boolean).join(" · ") || null;
    try {
      const r = await this.deps.store.createBooking({
        operatorId: cfg.operatorId, quoteId: d.quoteId!, sessionHash: await sessionHash(`wa:${this.conv.waId}`),
        idempotencyKey, requestHash: await sha256Hex(canonicalJson({ quoteId: d.quoteId, contact, paymentMode: d.paymentMode, notes, flightExceptionReason: null })),
        contact, paymentMode: d.paymentMode!, notes, statusTokenHash: await sha256Hex(token),
        actorId: null, flightExceptionReason: null, requestId: `wa-${this.msg.id}`,
      });
      const url = this.statusUrl(r.reference, token);
      if (d.returnOf && d.returnOfKey && r.bookingId && this.deps.store.linkReturn) {
        const outTok = await deriveStatusToken(this.deps.statusTokenSecret, cfg.operatorId, d.returnOfKey);
        await this.deps.store.linkReturn(r.bookingId, d.returnOf, await sha256Hex(outTok)).catch(() => false);
      }
      // Right after booking: add the return trip, cancel (policy first, then confirm), or see the booking.
      const isReturn = !!d.returnOf;
      this.replies.push({ type: "buttons", text: isReturn ? this.t("bookedReturn", { ref: r.reference, out: d.returnOf!, url }) : this.t("booked", { ref: r.reference, url }),
        footer: isReturn ? this.t("bookedFooter") : this.t("bookedFooterReturn"),
        buttons: [...(isReturn ? [] : [{ id: `ret:add:${r.reference}`, title: this.t("btnAddReturn") }]),
          { id: `bk:cancel:${r.reference}`, title: this.t("btnCancelBooking") },
          this.canAmend() ? { id: `bk:change:${r.reference}`, title: this.t("btnChangeBooking") } : { id: "menu:check", title: this.t("menuCheck") }] });
      this.bookingId = r.bookingId;
      this.draft = { name: d.name, lastRef: r.reference, lastUrl: url,
        ...(isReturn ? {} : { retSeed: { ref: r.reference, key: idempotencyKey, direction: d.direction!, airport: d.airport!, zoneCode: d.zoneCode!, placeText: d.placeText!,
          lat: d.lat, lng: d.lng, passengers: d.passengers!, largeBags: d.largeBags!, carryOn: d.carryOn!, vehicleClass: d.vehicleClass, paymentMode: d.paymentMode } }) };
      this.step = "done";
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.code === "quote_expired") return this.quote(true);
      if (e.code === "pickup_too_soon") {
        delete d.time; this.clearQuote();
        this.textOut((cfg.policy.config.lead_time_minutes > 0 ? this.t("tooSoon", { hours: Math.round(cfg.policy.config.lead_time_minutes / 60) }) : this.t("timePassed")));
        return this.next();
      }
      if (e.code === "quote_already_used" && d.lastRef) { this.textOut(this.t("booked", { ref: d.lastRef, url: d.lastUrl ?? "" })); this.step = "done"; return; }
      if (e.code === "quote_already_used" || e.code === "quote_not_found") { this.clearQuote(); return this.next(); }
      return this.handoff("staffOn");
    }
  }

  // ------------------------------------------------------------------------------- formatting
  private vehicleLabel(code: string) {
    const v = this.deps.cfg.vehicleClasses.find((x) => x.code === code);
    return v ? (this.locale === "en" ? v.labelEn : v.labelEs) : code;
  }

  private when(iso: string) {
    const lc = this.locale === "en" ? "en-GB" : "es-AR";
    const tz = this.deps.cfg.timezone;
    const day = new Intl.DateTimeFormat(lc, { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(new Date(iso));
    const time = new Intl.DateTimeFormat(lc, { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
    return `${day} · ${time}`;
  }

  private longDate(date: string) {
    const [y, m, dd] = date.split("-").map(Number);
    return new Intl.DateTimeFormat(this.locale === "en" ? "en-GB" : "es-AR", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" })
      .format(new Date(Date.UTC(y, m - 1, dd, 12)));
  }
}

/** "¿Cuántas valijas entran?", "do you have child seats", "donde me espera el chofer" … */
/** Small-talk questions that open a message ("Hola, ¿qué tal?", "how are you?") don't make it a question. */
const SMALL_TALK = /[¿]?\s*(que tal|qué tal|como estas|cómo estás|como esta|cómo está|como va|cómo va|todo bien|como andas|cómo andás|cómo andas|how are you|how's it going)\s*[?]?/gi;

/** "Cambiá el destino…", "en vez de…": the passenger is changing the open trip, not asking for another one. */
const AMEND_WORDS = /\b(cambi\w*|modific\w*|corregi\w*|correccion|al final|en vez de|en lugar de|agreg\w*|sum(a|o|ar)\w* (una|un|dos|otra|otro)|me equivoque|change|amend|modify|update my|instead of)\b/;

/** A message about a booking already made: change words ("cambiar", "modificar", "al final somos…"), or — right
 *  after booking — just new people/bags ("somos 2", "son 3 valijas") with no new trip in it. */
export function looksLikeAmend(text: string, e: Extracted, justBooked: boolean): boolean {
  const p = strip(text);
  if (/\b(otro viaje|otra reserva|nueva reserva|nuevo viaje|another (trip|booking)|new (trip|booking)|tambien (quiero|necesito)|ademas)\b/.test(p)) return false;
  if (wantsCancel(text)) return false;
  const fields = e.passengers !== undefined || e.largeBags !== undefined || e.carryOn !== undefined || !!e.date || !!e.time || !!e.pickupTime
    || !!e.flight || !!e.placeText || !!e.dropoffText;
  if (AMEND_WORDS.test(p)
      && /\b(reserva|viaje|traslado|booking|trip|hora|horario|fecha|dia|direccion|domicilio|hotel|pasajero|persona|somos|valija|equipaje|maleta|bolso|vuelo|address|time|date|passenger|bag|flight|stt-)\w*/.test(p)) return true;
  if (/\b(cambi\w*|modific\w*|al final|ahora somos|en realidad somos)\b/.test(p) && fields) return true;
  return justBooked && !routeKeyOf(e) && !e.direction && !e.airport && (e.passengers !== undefined || e.largeBags !== undefined || e.carryOn !== undefined)
    && !e.date && !e.time && !e.placeText;
}

const EDIT_WORDS = /\b(cambi\w*|modific\w*|en vez de|en lugar de|corregi\w*|change|instead of|modify)\b/;

/** The route of a message or a draft, when it is complete: city pickup + drop-off, or airport + direction + address. */
export function routeKeyOf(x: { direction?: string; airport?: string; placeText?: string; dropoffText?: string }): string | null {
  if (x.direction === "city" && x.placeText && x.dropoffText) return `city|${strip(x.placeText)}|${strip(x.dropoffText)}`;
  if ((x.direction === "from_airport" || x.direction === "to_airport") && x.airport && x.placeText)
    return `${x.direction}|${x.airport}|${strip(x.placeText)}`;
  return null;
}

export function hasTripDetails(e: Extracted): boolean {
  return !!(e.direction || e.airport || e.zoneCode || e.placeText || e.date || e.dateOptions || e.time || e.flight)
    || e.passengers !== undefined || e.largeBags !== undefined || e.carryOn !== undefined;
}

export function looksLikeQuestion(text: string) {
  const t = text.replace(SMALL_TALK, " ").replace(/^[\s,.!]*(hola|buenas|buen dia|buenos dias|buenas tardes|buenas noches|hi|hello|hey)[\s,.!]*/i, "").trim().toLowerCase();
  if (/[?¿]/.test(t)) return true;
  return /^(como|cómo|cuanto|cuánto|cuanta|cuánta|cuantos|cuántos|donde|dónde|cuando|cuándo|puedo|pueden|aceptan|tienen|hay|incluye|es posible|se puede|how|what|where|when|can i|can you|do you|does|is it|is there|are there|will)\b/.test(t)
    && t.split(/\s+/).length >= 3;
}
