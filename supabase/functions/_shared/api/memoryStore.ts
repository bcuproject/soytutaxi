// In-memory Store for DEMO MODE and unit tests. Mirrors the rules of
// public.create_booking_from_quote (authoritative implementation lives in PostgreSQL).

import { DEMO_BOOKINGS, DEMO_DRIVERS, DEMO_STAFF, DEMO_VEHICLES, demoOperatorConfig } from "../domain/fixtures.ts";
import { computeQuote, FLIGHT_PENDING } from "../domain/quote.ts";
import { addDaysLocal, addMinutes, utcToLocalDate } from "../domain/time.ts";
import type {
  BookingState, CollectionState, ContactInput, Driver, MemberRole, NormalizedJourney, OperatorConfig, PaymentMode,
  Vehicle, BookingSource, AssignmentState, TripStage,
} from "../domain/types.ts";
import {
  ApiError, type Actor, type BookingStatusView, type CancelTerms, type PassengerTrip, type PassengerArrival, type ArrivalStep, type PickupPoint, type CreateBookingArgs, type CreateBookingResult, type QuoteRow, type Store,
} from "./store.ts";

interface MemQuote extends QuoteRow {
  id: string;
  consumedBookingId: string | null;
}

export interface MemBooking {
  id: string;
  referralCode?: string | null;   // hotel QR code it was booked from (demo)
  reference: string;
  source: BookingSource;
  quoteId: string;
  journey: NormalizedJourney;
  vehicleClass: string;
  contact: ContactInput;
  paymentMode: PaymentMode;
  collectionState: CollectionState;
  amountMinor: number | null;
  currency: string | null;
  estDurationMin: number;
  state: BookingState;
  notes: string | null;
  idempotencyKey: string;
  requestHash: string;
  statusTokenHash: string;
  flightExceptionReason: string | null;
  version: number;
  createdAt: string;
  cancelledReason: string | null;
}

export interface MemAssignment {
  id: string;
  bookingId: string;
  driverId: string;
  vehicleId: string;
  state: AssignmentState;
  tripStage: TripStage;
  holdExpiresAt: string | null;
  occupiedFrom: string;
  occupiedTo: string;
}

export interface MemEvent {
  bookingId: string;
  kind: string;
  fromValue: string | null;
  toValue: string | null;
  actor: string;
  at: string;
  payload: Record<string, unknown>;
}

/** Row shape of public.dispatch_booking_rows (camelCased). */
export interface DispatchRow {
  id: string;
  reference: string;
  source: BookingSource;
  state: BookingState;
  direction: "from_airport" | "to_airport" | "city";
  airport: string;
  zoneName: string | null;
  pickupPlace: { label: string; originalText?: string };
  dropoffPlace: { label: string; originalText?: string };
  agreedPickupAt: string;
  proposedPickupAt: string | null;
  estDurationMin: number;
  pickupLocalDate: string;
  passengers: number;
  largeBags: number;
  carryOn: number;
  vehicleClass: string;
  flightDesignator: string | null;
  flightLocalArrivalDate: string | null;
  flightExceptionReason: string | null;
  paymentMode: PaymentMode;
  collectionState: CollectionState;
  amountMinor: number | null;
  currency: string | null;
  version: number;
  notes: string | null;
  createdAt: string;
  passengerName: string;
  passengerPhone: string | null;
  passengerEmail: string | null;
  locale: string;
  assignmentId: string | null;
  assignmentState: AssignmentState | null;
  tripStage: TripStage | null;
  holdExpiresAt: string | null;
  driverId: string | null;
  driverName: string | null;
  vehicleId: string | null;
  vehiclePlate: string | null;
  boardHold: boolean;
  boardClosedAt: string | null;
  autoDispatch: boolean;
  autoRounds: number;
  onBoard: boolean;
  claimSource: "staff" | "offer" | "board" | null;
  openOffers: number;
  deskHold: boolean;
  deskReleasedAt: string | null;
  deskMethod: "auto" | "board" | "manual" | null;
  flightStatus: string | null;
  flightEstimatedArrivalAt: string | null;
  flightEstimateKind: "gate" | "runway_plus_taxi" | "scheduled" | null;
  flightCheckedAt: string | null;
  flightReviewReason: string | null;
  paidMinor: number;
  paidCurrency: string | null;
  refundedMinor: number;
  paymentReview: boolean;
  accountId?: string | null;
  accountName?: string | null;
  accountRef?: string | null;
}

/** Demo hotel for the QR booking page (/h/demohotel1). */
export const DEMO_HOTELS = [{ code: "demohotel1", name: "Hotel Alvear (demo)", kind: "hotel", address: "Av. Alvear 1891, Recoleta",
  zoneCode: "recoleta", lat: -34.5875, lng: -58.3895 }];

/** Demo pickup points (/p/<code>): an arrivals bay at Ezeiza and a public spot in Palermo. */
export const DEMO_POINTS: PickupPoint[] = [
  { code: "ezebaya3", kind: "airport_bay", name: "Bahía A3 · Ezeiza", detail: "Terminal A, salida de Arribos, puerta 5", lat: -34.8155, lng: -58.5348, zoneCode: null, airport: "EZE" },
  { code: "plazaserrano", kind: "public", name: "Plaza Serrano", detail: "Esquina Borges y Honduras", lat: -34.5886, lng: -58.4302, zoneCode: "palermo", airport: null },
];

let seq = 0;
const uuid = () => (typeof globalThis.crypto?.randomUUID === "function" ? crypto.randomUUID() : `00000000-0000-4000-8000-${(++seq).toString(16).padStart(12, "0")}`);
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";

export class MemoryStore implements Store {
  cfg: OperatorConfig;
  quotes = new Map<string, MemQuote>();
  bookings = new Map<string, MemBooking>();
  assignments: MemAssignment[] = [];
  events: MemEvent[] = [];
  outbox: { kind: string; dedupeKey: string }[] = [];
  drivers: Driver[] = DEMO_DRIVERS;
  vehicles: Vehicle[] = DEMO_VEHICLES;
  /** bearer token → actor, for demo staff sign-in. */
  actors = new Map<string, Actor>();

  constructor(private clock: () => Date = () => new Date(), cfg: OperatorConfig = demoOperatorConfig()) {
    this.cfg = cfg;
    for (const s of DEMO_STAFF) this.actors.set(`demo-${s.role}`, { userId: s.userId, roles: [s.role as MemberRole] });
  }

  async loadConfig(slug: string) {
    return slug === this.cfg.slug ? this.cfg : null;
  }

  async insertQuote(row: QuoteRow) {
    const id = uuid();
    this.quotes.set(id, { ...row, id, consumedBookingId: null });
    return { id };
  }

  async createBooking(a: CreateBookingArgs): Promise<CreateBookingResult> {
    const now = this.clock();
    const q = this.quotes.get(a.quoteId);
    const existing = [...this.bookings.values()].find((b) => b.idempotencyKey === a.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== a.requestHash) throw new ApiError(409, "idempotency_conflict", "This idempotency key was used with a different request.");
      return { bookingId: existing.id, reference: existing.reference, state: existing.state, replay: true };
    }
    if (!q || q.operatorId !== a.operatorId || q.sessionHash !== a.sessionHash) throw new ApiError(404, "quote_not_found");
    if (q.kind !== "priced" || !q.fare || !q.vehicleClass) throw new ApiError(422, "manual_quote_required", "This journey needs a manual quote from staff.");
    if (q.consumedBookingId) throw new ApiError(409, "quote_already_used");
    if (new Date(q.expiresAt) <= now) throw new ApiError(422, "quote_expired", "The quote has expired. Request a new quote.");
    const pol = this.cfg.policy.config;
    if (!pol.allowed_payment_modes.includes(a.paymentMode)) throw new ApiError(422, "payment_mode_not_allowed");
    if (new Date(q.journey.pickupAt) < addMinutes(now, pol.lead_time_minutes)) throw new ApiError(422, "pickup_too_soon", "Pickup is inside the minimum booking lead time.");
    if (!a.contact.name.trim()) throw new ApiError(422, "contact_name_required");
    if (!a.contact.phone && !a.contact.email) throw new ApiError(422, "contact_unreachable");
    // Arrival without a flight number: booked as "flight pending" (the passenger sends it later); any other written
    // reason is a staff exception (admin/dispatcher only). Same rule as create_booking_from_quote.
    let flightReason: string | null = null;
    if (q.journey.direction === "from_airport" && !q.journey.flight) {
      flightReason = a.flightExceptionReason && a.flightExceptionReason !== FLIGHT_PENDING ? a.flightExceptionReason : FLIGHT_PENDING;
      if (flightReason !== FLIGHT_PENDING) {
        const actor = [...this.actors.values()].find((x) => x.userId === a.actorId);
        if (!actor || !actor.roles.some((r) => r === "admin" || r === "dispatcher")) throw new ApiError(403, "flight_exception_not_permitted");
      }
    }

    let reference: string;
    do {
      reference = "STT-" + Array.from({ length: 6 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join("");
    } while ([...this.bookings.values()].some((b) => b.reference === reference));

    const b: MemBooking = {
      id: uuid(), reference, source: q.source, quoteId: q.id, journey: q.journey, vehicleClass: q.vehicleClass,
      contact: a.contact, paymentMode: a.paymentMode,
      collectionState: a.paymentMode === "prepaid" ? "awaiting_payment" : "pending_collection",
      amountMinor: q.fare.totalMinor, currency: q.fare.currency, estDurationMin: q.fare.estDurationMin,
      state: "needs_driver", notes: a.notes, idempotencyKey: a.idempotencyKey, requestHash: a.requestHash,
      statusTokenHash: a.statusTokenHash, flightExceptionReason: flightReason, version: 1,
      createdAt: now.toISOString(), cancelledReason: null,
    };
    this.bookings.set(b.id, b);
    q.consumedBookingId = b.id;
    this.events.push({ bookingId: b.id, kind: "booking.created", fromValue: null, toValue: "needs_driver", actor: a.actorId ? "staff" : "passenger", at: now.toISOString(), payload: { source: q.source, paymentMode: a.paymentMode } });
    this.outbox.push({ kind: "notify.passenger.booking_received", dedupeKey: `booking:${b.id}:received` });
    this.outbox.push({ kind: "dispatch.needs_driver", dedupeKey: `booking:${b.id}:needs_driver:v1` });
    return { bookingId: b.id, reference, state: b.state, replay: false };
  }

  async getBookingStatus(reference: string, tokenHash: string): Promise<BookingStatusView | null> {
    const b = [...this.bookings.values()].find((x) => x.reference === reference && x.statusTokenHash === tokenHash);
    if (!b) return null;
    const airport = this.cfg.airports.find((x) => x.iata === b.journey.airportIata)!;
    return {
      reference: b.reference, bookingState: b.state, direction: b.journey.direction, airport: airport.iata,
      airportName: airport.name, meetingPoint: { es: airport.meetingPointEs, en: airport.meetingPointEn },
      pickup: b.journey.pickup, dropoff: b.journey.dropoff, agreedPickupAt: b.journey.pickupAt, proposedPickupAt: null,
      passengers: b.journey.passengers, largeBags: b.journey.largeBags, carryOn: b.journey.carryOn,
      vehicleClass: b.vehicleClass,
      flight: b.journey.flight ? { designator: b.journey.flight.designator, localArrivalDate: b.journey.flight.localArrivalDate } : null,
      amountMinor: b.amountMinor, currency: b.currency, paymentMode: b.paymentMode, collectionState: b.collectionState,
      locale: b.contact.locale,
      driverAssigned: this.assignments.some((s) => s.bookingId === b.id && s.state === "confirmed"),
      allowedActions: b.state === "closed" ? (this.ratings.has(b.id) ? [] : ["rate"])
        : b.state === "cancelled" ? [] : this.terms(b).allowed ? ["contact_staff", "request_change", "cancel"] : ["contact_staff", "request_change"],
      rating: this.ratings.get(b.id) ?? null,
      createdAt: b.createdAt,
      trip: b.state === "confirmed" ? this.demoTrip(b) : null,
      arrival: b.journey.direction === "from_airport" ? { status: null, door: null, updatedAt: null, driverSpot: null, flightStatus: null, flightEta: null, ...this.arrivals.get(b.id) } : null,
    };
  }

  // --- demo tracking: the car drives in a straight line to the pickup over 10 minutes ------------
  private demoStarted = new Map<string, number>();
  private demoTrip(b: MemBooking): PassengerTrip | null {
    const s = this.assignments.find((x) => x.bookingId === b.id && x.state === "confirmed");
    if (!s) return null;
    const d = this.drivers.find((x) => x.id === s.driverId);
    const v = this.vehicles.find((x) => x.id === s.vehicleId);
    const AP: Record<string, { lat: number; lng: number }> = { EZE: { lat: -34.8222, lng: -58.5358 }, AEP: { lat: -34.5592, lng: -58.4156 } };
    const place = b.journey.pickup as { lat?: number; lng?: number } | null;
    const pick = b.journey.direction === "from_airport" ? AP[b.journey.airportIata] ?? AP.EZE
      : typeof place?.lat === "number" && typeof place?.lng === "number" ? { lat: place.lat, lng: place.lng } : { lat: -34.5875, lng: -58.43 };
    const started = this.demoStarted.get(b.id) ?? null;
    let driver: PassengerTrip["driver"] = null, eta: number | null = null;
    if (started !== null && (s.tripStage === "en_route" || s.tripStage === "at_pickup")) {
      const TRIP_MS = 10 * 60_000;
      const f = Math.min(1, (this.clock().getTime() - started) / TRIP_MS);
      if (f >= 1 && s.tripStage === "en_route") s.tripStage = "at_pickup";
      const from = { lat: pick.lat + 0.035, lng: pick.lng + 0.04 };
      const k = s.tripStage === "at_pickup" ? 1 : f;
      driver = { lat: from.lat + (pick.lat - from.lat) * k, lng: from.lng + (pick.lng - from.lng) * k,
        heading: (Math.atan2(pick.lng - from.lng, pick.lat - from.lat) * 180 / Math.PI + 360) % 360, at: this.clock().toISOString() };
      eta = s.tripStage === "en_route" ? Math.max(1, Math.ceil((1 - f) * 10)) : null;
    }
    return { stage: s.tripStage, driverName: (d?.fullName ?? "").split(" ")[0], vehicle: v?.description ?? v?.vehicleClass ?? "", plate: v?.plate ?? "",
      pickupPoint: pick, startedAt: started !== null ? new Date(started).toISOString() : null, driver, etaMin: eta };
  }
  private arrivals = new Map<string, Partial<PassengerArrival>>();
  async pointByCode(code: string): Promise<PickupPoint | null> {
    const c = code.toLowerCase();
    const p = DEMO_POINTS.find((x) => x.code === c);
    if (p) return p;
    const h = DEMO_HOTELS.find((x) => x.code === c);
    return h ? { code: h.code, kind: "hotel", name: h.name, detail: h.address, lat: h.lat, lng: h.lng, zoneCode: h.zoneCode, airport: null } : null;
  }
  async atPoint(reference: string, tokenHash: string, code: string) {
    const b = this.byToken(reference, tokenHash);
    const p = await this.pointByCode(code);
    if (!p) throw new ApiError(404, "point_not_found");
    const place = [p.name, p.detail].filter(Boolean).join(" · ");
    if (b.journey.direction === "from_airport") {
      const cur = this.arrivals.get(b.id) ?? {};
      this.arrivals.set(b.id, { ...cur, status: "outside", door: place.slice(0, 40), updatedAt: this.clock().toISOString() });
      if (!cur.driverSpot) setTimeout(() => { this.arrivals.set(b.id, { ...this.arrivals.get(b.id), driverSpot: `${p.name} · cartel con tu nombre` }); }, 3000);
    }
    this.events.push({ bookingId: b.id, kind: "passenger.pin", fromValue: null, toValue: place, actor: "passenger", at: this.clock().toISOString(), payload: { lat: p.lat, lng: p.lng, via: "qr" } });
    return { place, driverTold: this.assignments.some((s) => s.bookingId === b.id && s.state === "confirmed") };
  }
  async arrivalUpdate(reference: string, tokenHash: string, status: ArrivalStep, door: string | null) {
    const b = this.byToken(reference, tokenHash);
    if (b.journey.direction !== "from_airport") throw new ApiError(422, "not_airport_pickup");
    if (!["needs_driver", "held", "confirmed"].includes(b.state)) throw new ApiError(409, "booking_not_active");
    const cur = this.arrivals.get(b.id) ?? {};
    const next = { ...cur, status, door: door ?? cur.door ?? null, updatedAt: this.clock().toISOString() };
    this.arrivals.set(b.id, next);
    this.events.push({ bookingId: b.id, kind: "arrival.updated", fromValue: null, toValue: status, actor: "passenger", at: next.updatedAt, payload: { door: next.door } });
    // Demo: the driver answers with where they're waiting once the passenger is out.
    if (status === "outside" && !cur.driverSpot) setTimeout(() => { this.arrivals.set(b.id, { ...this.arrivals.get(b.id), driverSpot: "Puerta 5 · frente a la salida de Aduana" }); }, 3000);
    return { status, door: next.door };
  }
  /** Demo: the driver taps "Salgo para buscar" for this booking. */
  demoDriverStart(reference: string, tokenHash: string): boolean {
    const b = [...this.bookings.values()].find((x) => x.reference === reference && x.statusTokenHash === tokenHash);
    const s = b && this.assignments.find((x) => x.bookingId === b.id && x.state === "confirmed");
    if (!b || !s || s.tripStage !== "scheduled") return false;
    s.tripStage = "en_route";
    this.demoStarted.set(b.id, this.clock().getTime());
    if (b.journey.direction === "from_airport" && !this.arrivals.get(b.id)?.status)       // demo: the flight "lands" too
      this.arrivals.set(b.id, { ...this.arrivals.get(b.id), status: "landed", updatedAt: this.clock().toISOString(), flightStatus: "landed" });
    this.events.push({ bookingId: b.id, kind: "trip.stage_changed", fromValue: "scheduled", toValue: "en_route", actor: "driver", at: this.clock().toISOString(), payload: {} });
    return true;
  }

  private ratings = new Map<string, number>();
  private terms(b: MemBooking): CancelTerms {
    const cfg = this.cfg.policy.config.cancellation;
    const ms = new Date(b.journey.pickupAt).getTime() - this.clock().getTime();
    const s = this.assignments.find((x) => x.bookingId === b.id && x.state !== "released");
    const reason = b.state === "cancelled" || b.state === "closed" ? `already_${b.state}` : ms <= 0 ? "trip_started"
      : s && s.tripStage && s.tripStage !== "scheduled" ? "driver_on_the_way" : null;
    const pct = ms >= cfg.free_until_hours_before * 3600_000 ? 100 : cfg.refund_percent_after;
    const paid = b.collectionState === "collected" && b.paymentMode === "prepaid" ? b.amountMinor ?? 0 : 0;
    return { allowed: !reason, reason, refundPercent: pct, freeUntilHoursBefore: cfg.free_until_hours_before,
      freeUntil: new Date(new Date(b.journey.pickupAt).getTime() - cfg.free_until_hours_before * 3600_000).toISOString(),
      paidMinor: paid, refundMinor: Math.floor((paid * pct) / 100), currency: b.currency, reference: b.reference, pickupAt: b.journey.pickupAt, paymentMode: b.paymentMode };
  }
  private byToken(reference: string, tokenHash: string) {
    const b = [...this.bookings.values()].find((x) => x.reference === reference && x.statusTokenHash === tokenHash);
    if (!b) throw new ApiError(404, "booking_not_found");
    return b;
  }
  async cancelTerms(reference: string, tokenHash: string) { return this.terms(this.byToken(reference, tokenHash)); }
  async cancelBooking(reference: string, tokenHash: string) {
    const b = this.byToken(reference, tokenHash);
    const t = this.terms(b);
    if (!t.allowed) throw new ApiError(409, t.reason!);
    for (const s of this.assignments) if (s.bookingId === b.id && s.state !== "released") s.state = "released";
    b.state = "cancelled";
    return { ...t, cancelled: true as const };
  }
  async rateBooking(reference: string, tokenHash: string, score: number) {
    const b = this.byToken(reference, tokenHash);
    if (b.state !== "closed") throw new ApiError(409, "not_completed");
    if (!Number.isInteger(score) || score < 1 || score > 5) throw new ApiError(422, "invalid_score");
    this.ratings.set(b.id, score);
    return { score };
  }

  async resolveActor(bearer: string) {
    return this.actors.get(bearer) ?? null;
  }

  async hotelByCode(code: string) {
    return DEMO_HOTELS.find((h) => h.code === code.toLowerCase()) ?? null;
  }

  async linkReturn(bookingId: string, outboundReference: string, outboundTokenHash: string) {
    const r = this.bookings.get(bookingId);
    const o = [...this.bookings.values()].find((x) => x.reference === outboundReference && x.statusTokenHash === outboundTokenHash);
    if (!r || !o || r.id === o.id) return false;
    const at = this.clock().toISOString();
    this.events.push({ bookingId: r.id, kind: "booking.return_linked", fromValue: null, toValue: o.reference, actor: "system", at, payload: { role: "return", other: o.reference } });
    this.events.push({ bookingId: o.id, kind: "booking.return_linked", fromValue: null, toValue: r.reference, actor: "system", at, payload: { role: "outbound", other: r.reference } });
    return true;
  }

  async tagReferral(bookingId: string, code: string) {
    const b = this.bookings.get(bookingId);
    if (!b || !DEMO_HOTELS.some((h) => h.code === code.toLowerCase())) return false;
    b.referralCode = code.toLowerCase();
    return true;
  }

  // --- demo-only read model -------------------------------------------------------------------
  dispatchRows(): DispatchRow[] {
    return [...this.bookings.values()].map((b) => {
      const s = this.assignments.find((x) => x.bookingId === b.id && x.state !== "released");
      const d = s ? this.drivers.find((x) => x.id === s.driverId) : undefined;
      const v = s ? this.vehicles.find((x) => x.id === s.vehicleId) : undefined;
      const zone = this.cfg.zones.find((z) => z.id === b.journey.zoneId);
      return {
        id: b.id, reference: b.reference, source: b.source, state: b.state, direction: b.journey.direction,
        airport: b.journey.airportIata, zoneName: zone?.name ?? null,
        pickupPlace: b.journey.pickup, dropoffPlace: b.journey.dropoff,
        agreedPickupAt: b.journey.pickupAt, proposedPickupAt: null, estDurationMin: b.estDurationMin,
        pickupLocalDate: utcToLocalDate(new Date(b.journey.pickupAt), this.cfg.timezone),
        passengers: b.journey.passengers, largeBags: b.journey.largeBags, carryOn: b.journey.carryOn,
        vehicleClass: b.vehicleClass, flightDesignator: b.journey.flight?.designator ?? null,
        flightLocalArrivalDate: b.journey.flight?.localArrivalDate ?? null, flightExceptionReason: b.flightExceptionReason,
        paymentMode: b.paymentMode, collectionState: b.collectionState, amountMinor: b.amountMinor, currency: b.currency,
        version: b.version, notes: b.notes, createdAt: b.createdAt,
        passengerName: b.contact.name, passengerPhone: b.contact.phone ?? null, passengerEmail: b.contact.email ?? null,
        locale: b.contact.locale,
        assignmentId: s?.id ?? null, assignmentState: s?.state ?? null, tripStage: s?.tripStage ?? null,
        holdExpiresAt: s?.holdExpiresAt ?? null, driverId: d?.id ?? null, driverName: d?.fullName ?? null,
        vehicleId: v?.id ?? null, vehiclePlate: v?.plate ?? null,
        boardHold: false, boardClosedAt: null, autoDispatch: false, autoRounds: 0,
        // Demo approximation of app.on_board(): needs a driver and pickup more than 12 h away.
        onBoard: b.state === "needs_driver" && new Date(b.journey.pickupAt).getTime() > this.clock().getTime() + 12 * 3600_000,
        claimSource: s ? ("staff" as const) : null, openOffers: 0,
        deskHold: false, deskReleasedAt: null, deskMethod: null,
        flightStatus: null, flightEstimatedArrivalAt: null, flightEstimateKind: null, flightCheckedAt: null, flightReviewReason: null,
        paidMinor: b.collectionState === "collected" && b.amountMinor ? b.amountMinor : 0, paidCurrency: b.collectionState === "collected" ? b.currency : null,
        refundedMinor: 0, paymentReview: false,
      };
    }).sort((a, b) => a.agreedPickupAt.localeCompare(b.agreedPickupAt));
  }

  eventsFor(bookingId: string): MemEvent[] {
    return this.events.filter((e) => e.bookingId === bookingId);
  }

  // --- demo payments (test checkout, no money) ---------------------------------------------------
  private demoAttempts = new Map<string, { bookingId: string; amountMinor: number; currency: string; state: "created" | "approved" | "failed" }>();
  /** Demo of instant dispatch: the nearest free driver of the right class reserves a new prepaid booking. */
  demoReserve(reference: string): boolean {
    const b = [...this.bookings.values()].find((x) => x.reference === reference);
    if (!b || b.state !== "needs_driver") return false;
    const veh = this.vehicles.find((v) => v.vehicleClass === b.vehicleClass) ?? this.vehicles[0];
    const driver = this.drivers.find((d) => d.vehicleId === veh.id) ?? this.drivers[0];
    const now = this.clock();
    const start = new Date(b.journey.pickupAt);
    const prepaid = b.paymentMode === "prepaid" && b.collectionState !== "collected";
    this.assignments.push({ id: uuid(), bookingId: b.id, driverId: driver.id, vehicleId: driver.vehicleId ?? veh.id,
      state: prepaid ? "reserving" : "confirmed", tripStage: "scheduled",
      holdExpiresAt: prepaid ? addMinutes(now, this.cfg.policy.config.hold_minutes ?? 15).toISOString() : null,
      occupiedFrom: start.toISOString(), occupiedTo: addMinutes(start, (b.estDurationMin ?? 60) + this.cfg.policy.config.turnaround_minutes).toISOString() });
    const to = prepaid ? "held" : "confirmed";
    b.state = to; b.version++;
    this.events.push({ bookingId: b.id, kind: "booking.state_changed", fromValue: "needs_driver", toValue: to, actor: "system", at: now.toISOString(), payload: { driver: driver.fullName, reason: "offer_accepted" } });
    return true;
  }
  async demoCheckout(reference: string, tokenHash: string) {
    const b = this.byToken(reference.toUpperCase(), tokenHash);
    if (b.paymentMode !== "prepaid") throw new ApiError(409, "not_prepaid");
    if (b.collectionState === "collected") throw new ApiError(409, "already_paid");
    if (!["held", "confirmed", "needs_driver"].includes(b.state)) throw new ApiError(409, "not_payable");
    const rate = b.currency === "ARS" ? 1 : 1450;              // demo USD→ARS test rate
    const amountMinor = Math.ceil((b.amountMinor ?? 0) * rate);
    const live = [...this.demoAttempts.entries()].find(([, a]) => a.bookingId === b.id && a.state === "created");
    const attemptId = live?.[0] ?? uuid();
    if (!live) this.demoAttempts.set(attemptId, { bookingId: b.id, amountMinor, currency: "ARS", state: "created" });
    return { reference: b.reference, attemptId, amountMinor, currency: "ARS" };
  }
  async demoPay(reference: string, tokenHash: string, attemptId: string, approve: boolean) {
    const b = this.byToken(reference.toUpperCase(), tokenHash);
    const a = this.demoAttempts.get(attemptId);
    if (!a || a.bookingId !== b.id || a.state !== "created") throw new ApiError(409, "attempt_expired");
    if (b.collectionState === "collected") throw new ApiError(409, "already_paid");
    const now = this.clock().toISOString();
    if (!approve) { a.state = "failed"; return { outcome: "rejected" }; }
    a.state = "approved"; b.collectionState = "collected"; b.version++;
    this.events.push({ bookingId: b.id, kind: "payment.approved", fromValue: null, toValue: `${a.amountMinor / 100} ${a.currency}`, actor: "system", at: now, payload: { test: true } });
    if (b.state !== "held") return { outcome: "paid" };
    const s = this.assignments.find((x) => x.bookingId === b.id && x.state === "reserving");
    if (s) { s.state = "confirmed"; s.holdExpiresAt = null; }
    b.state = "confirmed";
    this.events.push({ bookingId: b.id, kind: "booking.state_changed", fromValue: "held", toValue: "confirmed", actor: "system", at: now, payload: { reason: "payment_approved" } });
    return { outcome: "confirmed" };
  }

  /** Load DEMO_BOOKINGS relative to today in Buenos Aires (bypasses lead-time checks, like the SQL seed). */
  seedDemoBookings(): void {
    const now = this.clock();
    const today = utcToLocalDate(now, this.cfg.timezone);
    // Seed as if quoted a week ago so lead-time/advance rules don't reject near-term demo trips.
    const quoteClock = addMinutes(now, -7 * 24 * 60);
    const relaxed: OperatorConfig = { ...this.cfg, policy: { ...this.cfg.policy, config: { ...this.cfg.policy.config, lead_time_minutes: 0 } } };
    for (const d of DEMO_BOOKINGS) {
      const r = computeQuote({
        direction: d.direction, airport: d.airport, zoneCode: d.zoneCode, place: { text: d.placeText },
        date: addDaysLocal(today, d.dayOffset), time: d.time, flightDesignator: d.flight,
        passengers: d.passengers, largeBags: d.largeBags, carryOn: d.carryOn, vehicleClass: d.vehicleClass,
        locale: d.passenger.locale,
      }, relaxed, { now: quoteClock });
      if (r.kind !== "priced") throw new Error(`demo booking ${d.reference} not priced: ${JSON.stringify(r)}`);
      const id = uuid();
      const createdAt = addMinutes(now, -60 * (DEMO_BOOKINGS.indexOf(d) + 2)).toISOString();
      this.bookings.set(id, {
        id, reference: d.reference, source: "web", quoteId: uuid(), journey: r.journey, vehicleClass: r.vehicleClass,
        contact: { name: d.passenger.name, phone: d.passenger.phone, email: null, locale: d.passenger.locale },
        paymentMode: d.paymentMode,
        collectionState: d.paymentMode === "prepaid" ? (d.state === "confirmed" ? "collected" : "awaiting_payment") : "pending_collection",
        amountMinor: r.fare.totalMinor, currency: r.fare.currency, estDurationMin: r.fare.estDurationMin,
        state: d.state, notes: d.notes ?? null, idempotencyKey: `demo-${d.reference}`, requestHash: "demo",
        statusTokenHash: "demo", flightExceptionReason: null, version: 1, createdAt,
        cancelledReason: d.state === "cancelled" ? "Cancelado por el pasajero (demo)" : null,
      });
      this.events.push({ bookingId: id, kind: "booking.created", fromValue: null, toValue: "needs_driver", actor: "passenger", at: createdAt, payload: { source: "web" } });
      if (d.driverIndex !== undefined && d.state !== "cancelled") {
        const driver = this.drivers[d.driverIndex];
        const start = new Date(r.journey.pickupAt);
        const end = addMinutes(start, r.fare.estDurationMin + this.cfg.policy.config.turnaround_minutes);
        this.assignments.push({
          id: uuid(), bookingId: id, driverId: driver.id, vehicleId: driver.vehicleId!,
          state: d.state === "held" ? "reserving" : "confirmed", tripStage: "scheduled",
          holdExpiresAt: d.state === "held" ? addMinutes(now, 12).toISOString() : null,
          occupiedFrom: start.toISOString(), occupiedTo: end.toISOString(),
        });
        this.events.push({ bookingId: id, kind: "booking.state_changed", fromValue: "needs_driver", toValue: d.state, actor: "dispatcher", at: addMinutes(new Date(createdAt), 20).toISOString(), payload: { driver: driver.fullName } });
      }
      if (d.state === "cancelled") {
        this.events.push({ bookingId: id, kind: "booking.state_changed", fromValue: "needs_driver", toValue: "cancelled", actor: "dispatcher", at: addMinutes(new Date(createdAt), 30).toISOString(), payload: { reason: "Cancelado por el pasajero (demo)" } });
      }
    }
  }
}
