import type {
  BookingSource, ContactInput, MemberRole, NormalizedJourney, OperatorConfig, PaymentMode, FareBreakdown,
} from "../domain/types.ts";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
    public fields?: { field: string; code: string }[],
    public extra?: Record<string, unknown>,
  ) {
    super(message ?? code);
  }
}

export interface Actor {
  userId: string;
  roles: MemberRole[];
}

export interface QuoteRow {
  operatorId: string;
  sessionHash: string;
  source: BookingSource;
  kind: "priced" | "manual";
  journey: NormalizedJourney;
  vehicleClass: string | null;
  fare: FareBreakdown | null;
  policyId: string;
  manualReasons: string[];
  expiresAt: string;
}

export interface CreateBookingArgs {
  operatorId: string;
  quoteId: string;
  sessionHash: string;
  idempotencyKey: string;
  requestHash: string;
  contact: ContactInput;
  paymentMode: PaymentMode;
  notes: string | null;
  statusTokenHash: string;
  actorId: string | null;
  flightExceptionReason: string | null;
  requestId: string;
}

export interface CreateBookingResult {
  bookingId: string;
  reference: string;
  state: string;
  replay: boolean;
}

export interface BookingStatusView {
  reference: string;
  bookingState: string;
  direction: string;
  airport: string;
  airportName: string;
  meetingPoint: { es: string; en: string };
  pickup: unknown;
  dropoff: unknown;
  agreedPickupAt: string;
  proposedPickupAt: string | null;
  passengers: number;
  largeBags: number;
  carryOn: number;
  vehicleClass: string;
  flight: null | { designator: string; localArrivalDate: string };
  amountMinor: number | null;
  currency: string | null;
  paymentMode: string;
  collectionState: string;
  locale: string;
  driverAssigned: boolean;
  allowedActions: string[];
  rating?: number | null;
  createdAt: string;
  /** Confirmed driver and live tracking (driver position only while on the way / at the pickup). */
  trip?: PassengerTrip | null;
  /** Airport pickups: passenger's arrival updates and where the driver waits. */
  arrival?: PassengerArrival | null;
}

export interface PickupPoint {
  code: string; kind: "airport_bay" | "hotel" | "public"; name: string; detail: string | null;
  lat: number | null; lng: number | null; zoneCode: string | null; airport: string | null;
}

export type ArrivalStep = "immigration" | "baggage" | "outside";
export interface PassengerArrival {
  status: "landed" | ArrivalStep | null; door: string | null; updatedAt: string | null;
  driverSpot: string | null; flightStatus: string | null; flightEta: string | null;
}

export interface PassengerTrip {
  stage: "scheduled" | "en_route" | "at_pickup" | "onboard" | "complete" | "no_show";
  driverName: string; vehicle: string; plate: string;
  pickupPoint: { lat: number; lng: number } | null;
  startedAt: string | null;
  driver: { lat: number; lng: number; heading: number | null; at: string } | null;
  etaMin: number | null;
}

/**
 * Persistence port. The Supabase implementation delegates the transactional work to PostgreSQL
 * functions (see migrations); the memory implementation mirrors those rules for demo mode/tests.
 */
export interface Store {
  loadConfig(operatorSlug: string): Promise<OperatorConfig | null>;
  insertQuote(row: QuoteRow): Promise<{ id: string }>;
  createBooking(args: CreateBookingArgs): Promise<CreateBookingResult>;
  getBookingStatus(reference: string, statusTokenHash: string): Promise<BookingStatusView | null>;
  /** Passenger self-service (status-link token). */
  cancelTerms(reference: string, statusTokenHash: string): Promise<CancelTerms>;
  cancelBooking(reference: string, statusTokenHash: string, reason: string | null): Promise<CancelTerms & { cancelled: true }>;
  rateBooking(reference: string, statusTokenHash: string, score: number, comment: string | null): Promise<{ score: number }>;
  /** Passenger arrival update from the status page (told to the driver). */
  /** Pickup-point / hotel QR code → public info, or null. */
  pointByCode?(code: string): Promise<PickupPoint | null>;
  /** "I'm here" from a scanned QR, with the booking's status link. */
  atPoint?(reference: string, statusTokenHash: string, code: string): Promise<{ place: string | null; driverTold: boolean }>;
  arrivalUpdate?(reference: string, statusTokenHash: string, status: ArrivalStep, door: string | null): Promise<{ status: string; door: string | null }>;
  /** Resolve a bearer token to a staff actor for the operator, or null. */
  resolveActor(bearer: string, operatorId: string): Promise<Actor | null>;
  /** Hotel QR code → what the booking page shows (name, address, zone, point), or null. */
  hotelByCode?(code: string): Promise<HotelInfo | null>;
  /** Tag a just-made booking with the hotel whose QR code it came from (the guest still pays). */
  tagReferral?(bookingId: string, code: string): Promise<boolean>;
  /** Link a just-made return booking to its outbound booking (proved by the outbound's status token). */
  linkReturn?(bookingId: string, outboundReference: string, outboundTokenHash: string): Promise<boolean>;
}

export interface HotelInfo {
  code: string; name: string; kind: string; address: string | null; zoneCode: string | null; lat: number | null; lng: number | null;
}

export interface CancelTerms {
  allowed: boolean; reason: string | null; refundPercent: number; freeUntilHoursBefore: number; freeUntil: string;
  paidMinor: number; refundMinor: number; currency: string | null; reference: string; pickupAt: string; paymentMode: string;
}
