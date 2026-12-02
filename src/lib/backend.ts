// Front-end backend port. DEMO mode runs the real API handler in the browser against MemoryStore;
// LIVE mode calls the `api` Edge Function and reads dispatch data through Supabase with RLS.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { handle } from "@shared/api/handler.ts";
import { DEMO_POINTS, MemoryStore, type DispatchRow, type MemEvent } from "@shared/api/memoryStore.ts";
import { DEMO_DRIVERS, DEMO_VEHICLES } from "@shared/domain/fixtures.ts";
import { addDaysLocal } from "@shared/domain/time.ts";
import { sha256Hex } from "@shared/domain/crypto.ts";
import type { BookingStatusView } from "@shared/api/store.ts";
import type { Driver, TripStage } from "@shared/domain/types.ts";

export type { DispatchRow, MemEvent as TripEvent };

export interface ApiErrorBody {
  code: string;
  message: string;
  requestId: string;
  fields?: { field: string; code: string }[];
  vehicleOptions?: unknown[];
}

export class ApiFailure extends Error {
  constructor(public status: number, public body: ApiErrorBody) {
    super(body.message);
  }
}

export interface StaffSession {
  email: string;
  label: string;
}

export interface WaConversation {
  id: string; waId: string; phone: string; name: string | null; kind: "passenger" | "driver"; locale: string; step: string;
  needsStaff: boolean; handoffOwner: string | null; handledByMe: boolean; windowOpen: boolean; version: number;
  lastBookingRef: string | null; lastPreview: string | null; lastDirection: "in" | "out" | null; lastAt: string | null; updatedAt: string;
}
export interface WaMessage {
  id: string; direction: "in" | "out"; kind: string; preview: string; status: string; error: string | null; staff: boolean; at: string;
}

export type DeskMode = "auto" | "manual";
export type DeskMethod = "auto" | "board" | "manual";
export interface WaCall {
  id: string; status: "ringing" | "answering" | "active" | "ended" | "missed" | "rejected" | "failed";
  phone: string; waId: string; name: string | null; offerSdp: string | null; answeredBy: string | null; answeredByMe: boolean;
  startedAt: string; connectedAt: string | null; endedAt: string | null; durationS: number | null; bookingRef: string | null; conversationId: string | null;
  handledBy: "desk" | "bot"; wantsCallback: boolean; botNote: string | null; callbackDoneAt: string | null;
  /** Sofía asked for a person: a desk agent can take over the call live. */
  transferRequestedAt?: string | null; transferReason?: string | null; transferTakenAt?: string | null; transferTakenByMe?: boolean; transferFailedAt?: string | null;
}
/** desk = calls ring staff · smart = staff first, Sofía if everyone is busy or nobody answers in time · bot = Sofía takes every call. */
export type CallMode = "desk" | "smart" | "bot";
export interface CallSettings { mode: CallMode; voiceId: string | null; ringSeconds: number }

export type FlightStatus = "scheduled" | "delayed" | "boarding" | "departed" | "en_route" | "approaching" | "landed" | "cancelled" | "diverted" | "unknown";
export interface BoardFlight {
  number: string; airline: string; other: { iata: string | null; city: string };
  scheduled: string; estimated: string | null; actual: string | null; status: FlightStatus;
  terminal: string | null; gate: string | null; belt: string | null;
}
export interface FlightBoard { airport: string; direction: "arr" | "dep"; fetchedAt: string | null; stale: boolean; flights: BoardFlight[]; error?: string }
export interface MyFlight {
  reference: string; airport: string; pickupAt: string; flight: string; flightDate: string;
  info: (BoardFlight & { airport: string; date: string }) | null; fetchedAt: string | null; error?: string; shiftMinutes: number | null;
}

// ---- Driver registration
export type ApprovalStatus = "pending" | "approved" | "suspended" | "rejected";
export interface AdminDriver {
  id: string; fullName: string; whatsapp: string | null; email: string | null; status: ApprovalStatus; active: boolean;
  source: "staff" | "signup" | "whatsapp"; hasLogin: boolean; whatsappVerified: boolean; createdAt: string; reviewedAt: string | null;
  reviewNote: string | null; inviteOpen: boolean;
  vehicle: { id: string; vehicleClass: string; plate: string; description: string | null; maxPassengers: number | null; maxLargeBags: number | null } | null;
}
export interface DriverInput { id?: string | null; fullName: string; whatsapp: string; vehicleClass: string; plate: string; vehicleDesc?: string | null; active?: boolean }
export interface VehicleClassOption { code: string; nameEs: string; nameEn: string; maxPassengers: number; maxLargeBags: number }
export interface DriverSignupInput { name: string; whatsapp: string; email: string; password: string; vehicleClass: string; plate: string; vehicleDesc?: string }

export interface Backend {
  mode: "demo" | "live";
  api<T>(method: "GET" | "POST", path: string, body?: unknown, headers?: Record<string, string>): Promise<T>;
  dispatchRows(fromIso: string, toIso: string): Promise<DispatchRow[]>;
  tripEvents(bookingId: string): Promise<MemEvent[]>;
  drivers(): Promise<Driver[]>;
  staffSession(): Promise<StaffSession | null>;
  signIn(email: string, password: string): Promise<StaffSession>;
  signInDemo(): Promise<StaffSession>;
  signOut(): Promise<void>;
  /** Authorization header for staff-originated API calls, if signed in. */
  staffAuthHeader(): Promise<Record<string, string>>;

  // --- Phase 2: dispatch operations ------------------------------------------------------------
  driverBoard(): Promise<BoardRow[]>;
  assign(bookingId: string, driverId: string, version: number, reason?: string): Promise<void>;
  offer(bookingId: string, version: number, groupSize: number, driverIds?: string[]): Promise<{ offered: number; expires_at: string }>;
  release(bookingId: string, version: number, reason: string): Promise<void>;
  cancel(bookingId: string, version: number, reason: string): Promise<void>;
  /** Live updates (locations, bookings, assignments, offers). Returns an unsubscribe function. */
  subscribe(onChange: (table: string) => void): () => void;

  // --- Phase 2: driver app ---------------------------------------------------------------------
  driverMe(): Promise<DriverMe>;
  setShift(on: boolean): Promise<void>;
  reportLocation(p: { lat: number; lng: number; accuracy?: number | null; heading?: number | null; speed?: number | null; at: string }): Promise<void>;
  adminDrivers(): Promise<AdminDriver[]>;
  saveDriver(d: DriverInput): Promise<{ id: string }>;
  setDriverApproval(id: string, status: ApprovalStatus, note?: string | null): Promise<void>;
  /** One-time invitation link token for a driver without a login (7 days). */
  driverInvite(id: string): Promise<{ token: string; name: string; whatsapp: string | null }>;
  /** Send the driver their invitation / approval on WhatsApp. */
  notifyDriver(id: string, kind: "invite" | "approved", link: string): Promise<{ mode: "text" | "template" }>;
  vehicleClassOptions(): Promise<VehicleClassOption[]>;
  /** Invitation link: peek (who it's for) or set up the login. */
  driverClaim(token: string, login?: { email: string; password: string }): Promise<{ name: string }>;
  driverSignup(d: DriverSignupInput): Promise<void>;
  /** Signed-in user's driver application (any status), or null. */
  driverApplication(): Promise<{ status: ApprovalStatus; active: boolean; fullName: string; note: string | null } | null>;
  /** Live session for the Android driver app (it reports GPS and checks offers in the background). Live mode only. */
  watchSession?(cb: (s: { url: string; anonKey: string; accessToken: string; expiresAt: number } | null) => void): () => void;
  driverOffers(): Promise<DriverOffer[]>;
  respondOffer(offerId: string, accept: boolean): Promise<{ outcome: string }>;
  driverJobs(): Promise<DriverJob[]>;
  /** Airport pickups: passenger's arrival news for my jobs, keyed by assignment id. */
  driverArrivals(): Promise<Record<string, DriverArrival>>;
  /** Tell the passenger where I'm waiting (door, bay, parking level). */
  setDriverSpot(assignmentId: string, spot: string): Promise<void>;
  /** Despacho: pickup-point QR codes (airport bays, hotel doors, public spots). */
  pickupPoints(): Promise<PickupPointRow[]>;
  savePickupPoint(p: Partial<PickupPointRow> & { kind: PickupPointRow["kind"]; name: string; lat: number; lng: number }): Promise<{ id: string; code: string }>;
  /** Despacho: arrival news for today's airport pickups, keyed by booking id. */
  dispatchArrivals(): Promise<Record<string, { status: string | null; door: string | null; updatedAt: string | null; spot: string | null; pin?: DriverArrival["pin"] }>>;
  /** Despacho: enter an arrival update for the passenger (e.g. after a phone call). */
  dispatchArrival(bookingId: string, status: "immigration" | "baggage" | "outside", door: string | null): Promise<void>;
  progress(assignmentId: string, stage: TripStage, version: number): Promise<void>;
  jobBoard(): Promise<JobBoard>;
  claim(bookingId: string): Promise<{ outcome: string }>;
  giveBack(assignmentId: string, reason?: string): Promise<{ outcome: string; on_board: boolean }>;
  boardAction(bookingId: string, action: "hold" | "publish" | "auto", version: number): Promise<void>;

  // --- Walkie-talkie -----------------------------------------------------------------------------
  radioToken(): Promise<{ url: string; token: string; room: string; name: string }>;

  // --- WhatsApp inbox ----------------------------------------------------------------------------
  waConversations(): Promise<WaConversation[]>;
  waMessages(conversationId: string): Promise<WaMessage[]>;
  waTakeover(conversationId: string, take: boolean): Promise<void>;
  waSend(conversationId: string, text: string): Promise<void>;
  /** Staff → a booking's passenger on WhatsApp (normal message inside 24 h, approved template otherwise). */
  waMessageBooking(bookingId: string, text: string): Promise<{ conversationId: string; mode: "text" | "template" }>;

  // --- Booking desk (Central de reservas) ---------------------------------------------------------
  deskMode(): Promise<DeskMode>;
  setDeskMode(mode: DeskMode): Promise<void>;
  /** Bookings waiting at the desk plus everything received in the last 48 h (any pickup date). */
  deskRows(): Promise<DispatchRow[]>;
  deskRelease(bookingId: string, version: number, method: DeskMethod): Promise<{ note?: string | null }>;
  callerHistory(phone: string): Promise<DispatchRow[]>;
  waCalls(): Promise<WaCall[]>;
  callAction(callId: string, action: "accept" | "reject" | "terminate", sdp?: string): Promise<void>;
  linkCallBooking(callId: string, reference: string): Promise<void>;
  callMode(): Promise<CallSettings>;
  setCallMode(mode: CallMode, voiceId?: string | null, ringSeconds?: number): Promise<void>;
  /** WhatsApp numbers of the team that get alerts (no driver, flight problems, stalled chats). */
  alertPhones(): Promise<string[]>;
  setAlertPhones(phones: string[]): Promise<string[]>;
  callbackDone(callId: string): Promise<void>;
  flightBoard(airport: "EZE" | "AEP", dir: "arr" | "dep"): Promise<FlightBoard>;
  decidePickup(bookingId: string, version: number, approve: boolean, releaseOnConflict?: boolean): Promise<{ releasedDriver?: boolean }>;
  refund(bookingId: string, amountMinor: number, reason: string): Promise<void>;
  paymentSettings(): Promise<{ currency: string; fx: Record<string, number> }>;
  /** Test mode for online payments (dummy checkout) and whether Mercado Pago keys are loaded. */
  paymentTestMode(): Promise<PaymentMode>;
  setMpEnvironment(env: "live" | "test"): Promise<PaymentMode>;
  setPaymentTestMode(on: boolean): Promise<{ testMode: boolean; mercadoPagoReady: boolean }>;
  setPaymentSettings(currency: string, fx: Record<string, number>): Promise<void>;
  /** Passenger status page: Mercado Pago checkout URL for this booking. */
  payCheckout(reference: string, token: string): Promise<string>;
  /** Test mode only: approve or reject a test checkout (no money moves). */
  paySimulate(reference: string, token: string, attemptId: string, approve: boolean): Promise<{ outcome: string }>;
  /** Demo only: pretend the driver tapped "Salgo para buscar". */
  demoDriverStart?(reference: string, token: string): Promise<boolean>;
  myFlights(): Promise<{ flights: MyFlight[]; configured: boolean }>;

  // --- Drivers: documents, pay, reports ----------------------------------------------------------
  compliance(): Promise<Compliance>;
  setDocument(d: { id?: string | null; driverId?: string | null; vehicleId?: string | null; kind: DocKind; number?: string; expiresOn: string; note?: string }): Promise<void>;
  setCompliance(enforce: boolean, warnDays: number): Promise<void>;
  financeOverview(): Promise<FinanceRow[]>;
  financeStatement(driverId: string, batchId?: string | null): Promise<Statement>;
  financeAdjust(driverId: string, amountMinor: number, currency: string, note: string): Promise<void>;
  financeSettle(driverId: string, note: string): Promise<void>;
  driverStatement(batchId?: string | null): Promise<DriverStatement>;
  report(from: string, to: string): Promise<Report>;
  /** translate: start with the English ↔ Spanish interpreter on (the "Traducir" switch). */
  joinTransfer(callId: string, translate?: boolean): Promise<{ url: string; token: string }>;
  /** Previous calls from this number (who answered, Sofía's note and transcript). */
  callerCalls(phone: string): Promise<PastCall[]>;
  /** WhatsApp connection setup (admin): runs on the server with the stored token. */
  waSetup(action: string, args?: Record<string, unknown>): Promise<Record<string, any>>;
  /** /conexion: first admin from a one-time setup code; write-only integration keys (Vault). */
  bootstrapAdmin(code: string, email: string, password: string): Promise<void>;
  secretStatus(): Promise<SecretStatus[]>;
  setSecrets(values: Record<string, string>, clear?: string[]): Promise<SecretStatus[]>;
  accounts(): Promise<Account[]>;
  driverPrivate(): Promise<DriverPrivate>;
  /** A driver's timetable: their own (no id) or, for staff, any driver's. */
  timetable(driverId?: string): Promise<Timetable>;
  saveTimetable(t: Timetable, driverId?: string): Promise<Timetable>;
  timetables(): Promise<Record<string, Timetable>>;
  whoWorks(at: string, minutes: number): Promise<WhoWorks[]>;
  saveDriverPrivate(p: DriverPrivate): Promise<DriverPrivate>;
  adminDriverPrivate(driverId: string): Promise<DriverPrivate>;
  adminSaveDriverPrivate(driverId: string, p: DriverPrivate): Promise<DriverPrivate>;
  morningCandidates(bookingId: string): Promise<MorningInfo>;
  hotelQrList(): Promise<HotelQr[]>;
  hotelQrSet(accountId: string, zoneCode: string | null, lat: number | null, lng: number | null, renew?: boolean): Promise<{ qrCode: string }>;
  saveAccount(a: Partial<Account> & { name: string }): Promise<string>;
  setBookingAccount(bookingId: string, version: number, accountId: string | null, ref?: string | null): Promise<void>;
  generateInvoice(accountId: string, month: string): Promise<string[]>;
  setInvoiceState(invoiceId: string, state: "issued" | "paid" | "void"): Promise<void>;
  invoice(invoiceId: string): Promise<InvoiceDoc>;
  /** Demo only: make a fake WhatsApp call ring. */
  simulateCall?(): void;
}

/** Driver's home (their morning start point) and next of kin: admins and the driver only. */
export interface DriverPrivate {
  homeAddress?: string | null; homeLat?: number | null; homeLng?: number | null; homeArea?: string | null;
  kinName?: string | null; kinPhone?: string | null; kinRelation?: string | null; updatedAt?: string | null;
}
/** Weekly hours (weekday 0 = Sunday; end ≤ start runs past midnight) and time off. */
export interface PickupPointRow {
  id: string; code: string; kind: "airport_bay" | "hotel" | "public"; name: string; detail: string | null;
  airport: string | null; zoneCode: string | null; lat: number; lng: number; active: boolean; scans30d: number;
}

export interface DriverArrival {
  status: "landed" | "immigration" | "baggage" | "outside" | null; door: string | null; updatedAt: string | null;
  spot: string | null; flightStatus: string | null; flightEta: string | null; meetingPoint: string | null;
  pin?: { lat: number; lng: number; place: string | null; at: string } | null;
}

export interface Timetable {
  shifts: { weekday: number; start: string; end: string }[];
  timeOff: { id?: string; from: string; to: string; note?: string | null }[];
  requireTimetable?: boolean;
}
export interface WhoWorks { driverId: string; name: string; works: boolean; hasTimetable: boolean; timeOff: boolean }

export interface MorningCandidate {
  driverId: string; name: string; start: "home" | "previous_job" | "unknown"; area: string | null; driveMin: number | null;
  readyAt: string | null; slackMin: number | null; feasible: boolean; weekJobs: number; rank: number; offered: boolean;
}
export interface MorningInfo {
  morning: boolean; enabled: boolean; managed: boolean; opensAt: string; state: "offering" | "exhausted" | null; rounds: number;
  candidates: MorningCandidate[];
}
export interface HotelQr {
  id: string; name: string; qrCode: string | null; zoneCode: string | null; lat: number | null; lng: number | null; address: string | null;
  referrals30d: number; referralsTotal: number;
}

export type DocKind = "license" | "professional_license" | "insurance" | "vtv" | "permit" | "other";
export type DocStatus = "ok" | "expiring" | "expired";
export interface DriverDoc { id: string; owner: "driver" | "vehicle"; kind: DocKind; number: string | null; expiresOn: string; note: string | null; status: DocStatus }
export interface Compliance {
  enforce: boolean; warnDays: number; today: string;
  drivers: { id: string; fullName: string; active: boolean; vehicle: { id: string; plate: string; description: string | null } | null; problem: string | null; documents: DriverDoc[] }[];
}
export interface MoneyTotal { currency: string; earningsMinor: number; cashMinor: number; netMinor: number; trips: number }
export interface FinanceRow { driverId: string; fullName: string; totals: MoneyTotal[]; lastSettlement: { id: string; at: string; netMinor: number; currency: string } | null }
export interface StatementLine { at: string; kind: "trip" | "adjustment" | "cash"; reference: string | null; earningMinor: number; cashMinor: number; currency: string; note: string }
export interface Batch { id: string; at: string; currency: string; earningsMinor: number; cashMinor: number; netMinor: number; trips: number; note?: string | null }
export interface Statement { driver: string; lines: StatementLine[]; totals: MoneyTotal[]; batches: Batch[] }
export interface DriverStatement { lines: StatementLine[]; totals: MoneyTotal[]; batches: Batch[]; documents: { kind: DocKind; expiresOn: string; status: DocStatus }[]; documentProblem: string | null }
export interface Report {
  from: string; to: string; bookings: number; completed: number; cancelled: number; cancelledByPassenger: number;
  byState: Record<string, number>; bySource: Record<string, number>; byAirport: Record<string, number>; byDirection: Record<string, number>;
  revenue: { currency: string; amountMinor: number; trips: number }[]; driverCost: { currency: string; amountMinor: number }[];
  refunds: { currency: string; amountMinor: number }[]; ratings: { count: number; average: number | null; low: number };
  daily: { day: string; bookings: number; completed: number }[]; topZones: { zone: string; bookings: number }[];
  drivers: { driverId: string; fullName: string; trips: number; earningsMinor: number; currency: string | null; rating: number | null; ratings: number; noShows: number }[];
}

export interface SecretStatus { name: string; label: string; set: boolean; updatedAt: string | null }

export interface PastCall { id: string; startedAt: string; status: string; durationS: number | null; handledBy: "desk" | "bot"; transferred: boolean;
  note: string | null; transcript: string | null; bookingRef: string | null }

export interface AccountInvoice { id: string; number: string; periodStart: string; periodEnd: string; currency: string; totalMinor: number; state: "draft" | "issued" | "paid" | "void"; dueOn: string | null; overdue: boolean }
export interface Account {
  id: string; name: string; kind: "hotel" | "agency" | "company"; taxId: string | null; email: string | null; phone: string | null; address: string | null;
  discountPercent: number; paymentTermsDays: number; active: boolean; notes: string | null;
  unbilled: { currency: string; amountMinor: number; trips: number }[]; upcoming: number;
  outstanding: { currency: string; amountMinor: number }[]; invoices: AccountInvoice[];
}
export interface InvoiceDoc {
  id: string; number: string; periodStart: string; periodEnd: string; currency: string; subtotalMinor: number; discountMinor: number; totalMinor: number;
  state: AccountInvoice["state"]; issuedAt: string | null; dueOn: string | null; paidAt: string | null; operator: string;
  account: { name: string; taxId: string | null; email: string | null; address: string | null; discountPercent: number };
  lines: { reference: string; pickupAt: string; description: string; amountMinor: number }[];
}

export interface BoardRow {
  driverId: string;
  fullName: string;
  onShift: boolean;
  lat: number | null;
  lng: number | null;
  heading: number | null;
  recordedAt: string | null;
  vehiclePlate: string | null;
  vehicleClass: string | null;
  currentReference: string | null;
  currentStage: string | null;
  mapStatus: "off" | "stale" | "free" | "to_pickup" | "onboard";
  /** Where the position came from: the driver app (live) or a location sent on the WhatsApp driver line. */
  locationSource?: "app" | "whatsapp" | null;
}

export interface DriverMe {
  id: string;
  fullName: string;
  onShift: boolean;
  vehicle: { plate: string; class: string; description: string } | null;
  earnings: { accruedMinor: number; settledMinor: number; todayMinor: number; currency: string; trips: number };
  cashToHandInMinor: number;
}

export interface DriverOffer {
  id: string; expiresAt: string; earningsMinor: number; currency: string; pickupAt: string;
  direction: "from_airport" | "to_airport" | "city"; airport: string; zone: string | null;
  passengers: number; largeBags: number; carryOn: number; vehicleClass: string; estDurationMin: number; flight: string | null;
}

export interface BoardJob {
  bookingId: string; pickupAt: string; pickupLocalDate: string; direction: "from_airport" | "to_airport" | "city";
  airport: string; zone: string | null; flight: string | null; passengers: number; largeBags: number; carryOn: number;
  vehicleClass: string; estDurationMin: number; earningsMinor: number; currency: string;
}
export interface JobBoard { maxPerDay: number; releaseUntilHours: number; escalateHours: number; claimsByDay: Record<string, number>; jobs: BoardJob[] }

export interface DriverJob {
  assignmentId: string; version: number; state: string; tripStage: TripStage; holdExpiresAt: string | null;
  reference: string; bookingState: string; direction: "from_airport" | "to_airport" | "city"; airport: string; meetingPoint: string;
  pickup: { label: string; lat?: number | null; lng?: number | null }; dropoff: { label: string; lat?: number | null; lng?: number | null };
  zone: string | null; pickupAt: string; proposedPickupAt: string | null; estDurationMin: number;
  passengers: number; largeBags: number; carryOn: number; vehicleClass: string; flight: string | null; notes: string | null;
  paymentMode: string; collectionState: string; amountMinor: number | null; currency: string | null; earningsMinor: number | null;
  claimSource: "staff" | "offer" | "board" | null; canDrop: boolean;
  passenger: { name: string; phone: string | null; locale: string };
}

/** Error from a database command: code is the machine code (e.g. stale_version, schedule_conflict). */
export class CommandError extends Error {
  constructor(public code: string, message?: string) {
    super(message ?? code);
  }
}

const LIVE_ONLY = () => new CommandError("live_only", "Disponible solo en modo en vivo (con Supabase).");

// --- guest session id (binds quotes to this browser) -------------------------------------------
export function guestSessionId(): string {
  const KEY = "stt_session";
  try {
    const existing = localStorage.getItem(KEY);
    if (existing) return existing;
  } catch { /* storage unavailable */ }
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  const id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  try { localStorage.setItem(KEY, id); } catch { /* ignore */ }
  return id;
}

async function parse<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({ error: { code: "bad_response", message: "Bad response", requestId: "" } }));
  if (!res.ok) throw new ApiFailure(res.status, body.error);
  return body as T;
}

// --- demo -------------------------------------------------------------------------------------
class DemoBackend implements Backend {
  mode = "demo" as const;
  private store = new MemoryStore();
  private staff: StaffSession | null = null;
  constructor() {
    this.store.seedDemoBookings();
  }
  async api<T>(method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = {}) {
    const req = new Request(`${location.origin}/api${path}`, {
      method,
      headers: { "content-type": "application/json", "x-session-id": guestSessionId(), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // Small artificial latency so loading states are visible in demo.
    await new Promise((r) => setTimeout(r, 250));
    const out = await parse<T>(await handle(req, {
      store: this.store, statusTokenSecret: "demo-only-secret", operatorSlug: "soytutaxi", publicAppUrl: location.origin,
    }));
    // Demo of instant dispatch: a few seconds after a booking, a driver takes it (held until paid if prepaid).
    const ref = (out as { reference?: string } | null)?.reference;
    if (method === "POST" && path === "/bookings" && ref) setTimeout(() => { if (this.store.demoReserve(ref)) this.notify("bookings"); }, 5000);
    return out;
  }
  async dispatchRows(fromIso: string, toIso: string) {
    return this.store.dispatchRows().filter((r) => r.agreedPickupAt >= fromIso && r.agreedPickupAt < toIso).map(demoFlight);
  }
  async tripEvents(id: string) {
    return this.store.eventsFor(id);
  }
  async drivers() {
    return DEMO_DRIVERS;
  }
  async staffSession() {
    return this.staff;
  }
  async signIn(): Promise<StaffSession> {
    return this.signInDemo();
  }
  async signInDemo() {
    this.staff = { email: "despacho@demo.soytutaxi.test", label: "Despacho (demo)" };
    return this.staff;
  }
  async signOut() {
    this.staff = null;
  }
  async staffAuthHeader(): Promise<Record<string, string>> {
    return this.staff ? { authorization: "Bearer demo-dispatcher" } : {};
  }

  // Demo map: drivers drift around Buenos Aires so the panel can be previewed without phones.
  private sim = new Map<string, { lat: number; lng: number; dLat: number; dLng: number }>();
  async driverBoard(): Promise<BoardRow[]> {
    const rows = this.store.dispatchRows();
    return DEMO_DRIVERS.filter((d) => d.approvalStatus === "approved").map((d, i) => {
      let p = this.sim.get(d.id);
      if (!p) {
        p = { lat: -34.6 + (i - 3) * 0.03, lng: -58.44 + ((i * 37) % 7 - 3) * 0.025, dLat: (i % 2 ? 1 : -1) * 0.0007, dLng: (i % 3 ? 1 : -1) * 0.0009 };
        this.sim.set(d.id, p);
      }
      p.lat += p.dLat; p.lng += p.dLng;
      if (Math.abs(p.lat + 34.6) > 0.06) p.dLat *= -1;
      if (Math.abs(p.lng + 58.42) > 0.07) p.dLng *= -1;
      const job = rows.find((r) => r.driverId === d.id && r.state === "confirmed");
      const status = i === 4 ? "off" : i === 1 ? "onboard" : i === 0 ? "to_pickup" : "free";
      return {
        driverId: d.id, fullName: d.fullName, onShift: status !== "off", lat: status === "off" ? null : p.lat, lng: status === "off" ? null : p.lng,
        heading: (Math.atan2(p.dLng, p.dLat) * 180 / Math.PI + 360) % 360, recordedAt: status === "off" ? null : new Date().toISOString(),
        vehiclePlate: this.store.vehicles.find((v) => v.id === d.vehicleId)?.plate ?? null, vehicleClass: this.store.vehicles.find((v) => v.id === d.vehicleId)?.vehicleClass ?? null,
        currentReference: status === "onboard" || status === "to_pickup" ? job?.reference ?? null : null, currentStage: null, mapStatus: status as BoardRow["mapStatus"],
      };
    });
  }
  async assign(): Promise<void> { throw LIVE_ONLY(); }
  async offer(): Promise<{ offered: number; expires_at: string }> { throw LIVE_ONLY(); }
  async release(): Promise<void> { throw LIVE_ONLY(); }
  async cancel(): Promise<void> { throw LIVE_ONLY(); }
  subscribe(onChange: (t: string) => void) {
    const i = setInterval(() => onChange("driver_locations"), 3000);
    this.listeners.add(onChange);
    return () => { clearInterval(i); this.listeners.delete(onChange); };
  }
  async driverMe(): Promise<DriverMe> { throw LIVE_ONLY(); }
  async setShift(): Promise<void> { throw LIVE_ONLY(); }
  async reportLocation(): Promise<void> { throw LIVE_ONLY(); }
  private demoDrivers: AdminDriver[] | null = null;
  async adminDrivers(): Promise<AdminDriver[]> {
    if (!this.demoDrivers) {
      const ds = await this.drivers();
      this.demoDrivers = ds.map((d, i) => ({ id: d.id, fullName: d.fullName, whatsapp: d.whatsappE164 ?? null, email: null, status: "approved" as const,
        active: d.active, source: "staff" as const, hasLogin: true, whatsappVerified: true, createdAt: new Date().toISOString(), reviewedAt: null,
        reviewNote: null, inviteOpen: false, vehicle: { id: `v${i}`, vehicleClass: i % 3 === 1 ? "minivan" : "sedan", plate: `AB${100 + i}CD`, description: null, maxPassengers: null, maxLargeBags: null } }));
      this.demoDrivers.unshift({ id: "demo-applicant", fullName: "Ana Ruiz", whatsapp: "+5491155550201", email: "ana@chofer.test", status: "pending",
        active: true, source: "signup", hasLogin: true, whatsappVerified: false, createdAt: new Date().toISOString(), reviewedAt: null, reviewNote: null,
        inviteOpen: false, vehicle: { id: "vx", vehicleClass: "sedan", plate: "AC555TT", description: "Fiat Cronos", maxPassengers: null, maxLargeBags: null } });
    }
    return this.demoDrivers.map((d) => ({ ...d }));
  }
  async saveDriver(d: DriverInput) {
    const list = await this.adminDrivers();
    const phone = "+" + d.whatsapp.replace(/\D/g, "");
    if (d.fullName.trim().length < 3) throw new CommandError("invalid_name");
    if (!/^\+[1-9][0-9]{7,14}$/.test(phone)) throw new CommandError("invalid_phone");
    if (list.some((x) => x.whatsapp === phone && x.id !== d.id)) throw new CommandError("phone_in_use");
    const plate = d.plate.toUpperCase().replace(/\s/g, "");
    if (!/^[A-Z0-9-]{5,10}$/.test(plate)) throw new CommandError("invalid_plate");
    const vehicle = { id: `v-${plate}`, vehicleClass: d.vehicleClass, plate, description: d.vehicleDesc ?? null, maxPassengers: null, maxLargeBags: null };
    if (d.id) {
      Object.assign(this.demoDrivers!.find((x) => x.id === d.id)!, { fullName: d.fullName.trim(), whatsapp: phone, vehicle, active: d.active ?? true });
      return { id: d.id };
    }
    const id = `demo-${Date.now()}`;
    this.demoDrivers!.push({ id, fullName: d.fullName.trim(), whatsapp: phone, email: null, status: "approved", active: true, source: "staff",
      hasLogin: false, whatsappVerified: false, createdAt: new Date().toISOString(), reviewedAt: new Date().toISOString(), reviewNote: null, inviteOpen: false, vehicle });
    return { id };
  }
  async setDriverApproval(id: string, status: ApprovalStatus, note?: string | null) {
    await this.adminDrivers();
    Object.assign(this.demoDrivers!.find((x) => x.id === id)!, { status, reviewNote: note ?? null, reviewedAt: new Date().toISOString() });
  }
  async driverInvite(id: string) {
    await this.adminDrivers();
    const d = this.demoDrivers!.find((x) => x.id === id)!;
    if (d.hasLogin) throw new CommandError("driver_has_login");
    d.inviteOpen = true;
    return { token: "demo".padEnd(64, "0"), name: d.fullName, whatsapp: d.whatsapp };
  }
  async notifyDriver(): Promise<{ mode: "text" | "template" }> { return { mode: "text" }; }
  async vehicleClassOptions(): Promise<VehicleClassOption[]> {
    return [
      { code: "sedan", nameEs: "Sedán", nameEn: "Sedan", maxPassengers: 4, maxLargeBags: 2 },
      { code: "minivan", nameEs: "Minivan", nameEn: "Minivan", maxPassengers: 6, maxLargeBags: 6 },
      { code: "van", nameEs: "Van", nameEn: "Van", maxPassengers: 12, maxLargeBags: 12 },
    ];
  }
  async driverClaim(): Promise<{ name: string }> { throw LIVE_ONLY(); }
  async driverSignup(): Promise<void> { throw LIVE_ONLY(); }
  async driverApplication() { return null; }
  async driverOffers(): Promise<DriverOffer[]> { throw LIVE_ONLY(); }
  async respondOffer(): Promise<{ outcome: string }> { throw LIVE_ONLY(); }
  async driverJobs(): Promise<DriverJob[]> { throw LIVE_ONLY(); }
  async driverArrivals() { return {}; }
  private demoPoints: PickupPointRow[] = DEMO_POINTS.map((p, i) => ({ ...p, id: `demo-point-${i}`, lat: p.lat!, lng: p.lng!, active: true, scans30d: 3 + i * 4 }));
  async pickupPoints() { return this.demoPoints; }
  async savePickupPoint(p: Parameters<Backend["savePickupPoint"]>[0]) {
    const cur = p.id ? this.demoPoints.find((x) => x.id === p.id) : undefined;
    if (cur) { Object.assign(cur, p); return { id: cur.id, code: cur.code }; }
    const row: PickupPointRow = { id: `demo-point-${Date.now()}`, code: Math.random().toString(36).slice(2, 12).padEnd(10, "x"), detail: null, airport: null, zoneCode: null,
      active: true, scans30d: 0, ...p };
    this.demoPoints.push(row);
    return { id: row.id, code: row.code };
  }
  async setDriverSpot(): Promise<void> { throw LIVE_ONLY(); }
  async dispatchArrivals() { return {}; }
  async dispatchArrival(): Promise<void> { throw LIVE_ONLY(); }
  async progress(): Promise<void> { throw LIVE_ONLY(); }
  async jobBoard(): Promise<JobBoard> { throw LIVE_ONLY(); }
  async claim(): Promise<{ outcome: string }> { throw LIVE_ONLY(); }
  async giveBack(): Promise<{ outcome: string; on_board: boolean }> { throw LIVE_ONLY(); }
  async boardAction(): Promise<void> { throw LIVE_ONLY(); }
  async radioToken(): Promise<{ url: string; token: string; room: string; name: string }> { throw LIVE_ONLY(); }

  // --- desk (demo): manual mode holds bookings created after the switch
  private desk: { mode: DeskMode; held: Map<string, DeskMethod | null>; released: Map<string, DeskMethod> } = { mode: "auto", held: new Map(), released: new Map() };
  private calls: WaCall[] = [];
  private deskDecorate(r: DispatchRow): DispatchRow {
    const rel = this.desk.released.get(r.id);
    return { ...r, deskHold: this.desk.held.has(r.id), deskMethod: rel ?? null, deskReleasedAt: rel ? r.createdAt : null, boardHold: rel === "manual" ? true : r.boardHold };
  }
  async deskMode() { return this.desk.mode; }
  async setDeskMode(mode: DeskMode) {
    this.desk.mode = mode;
    if (mode === "manual") this.deskSince = new Date().toISOString(); else this.desk.held.clear();
  }
  async deskRows() {
    const cutoff = new Date(Date.now() - 48 * 3600_000).toISOString();
    if (this.desk.mode === "manual") {
      for (const r of this.store.dispatchRows()) if (r.createdAt > (this.deskSince ?? "") && !this.desk.released.has(r.id)) this.desk.held.set(r.id, null);
    }
    return this.store.dispatchRows().map((r) => this.deskDecorate(r))
      .filter((r) => r.deskHold || r.createdAt >= cutoff).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  private deskSince: string | null = null;
  async deskRelease(id: string, _v: number, method: DeskMethod) {
    this.desk.held.delete(id); this.desk.released.set(id, method);
    return { note: null };
  }
  async callerHistory(phone: string) {
    return this.store.dispatchRows().filter((r) => r.passengerPhone === phone).map((r) => this.deskDecorate(r));
  }
  async waCalls() { return [...this.calls].sort((a, b) => b.startedAt.localeCompare(a.startedAt)); }
  async callAction(id: string, action: "accept" | "reject" | "terminate") {
    const c = this.calls.find((x) => x.id === id);
    if (!c) throw new CommandError("call_not_found");
    const now = new Date().toISOString();
    if (action === "accept") Object.assign(c, { status: "active", connectedAt: now, answeredByMe: true, answeredBy: "demo", offerSdp: null });
    if (action === "reject") Object.assign(c, { status: "rejected", endedAt: now, offerSdp: null });
    if (action === "terminate") Object.assign(c, { status: "ended", endedAt: now, durationS: Math.round((Date.now() - new Date(c.connectedAt ?? now).getTime()) / 1000) });
    this.notify("wa_calls");
  }
  async linkCallBooking(id: string, ref: string) { const c = this.calls.find((x) => x.id === id); if (c) c.bookingRef = ref; }
  private callSettings: CallSettings = { mode: "desk", voiceId: null, ringSeconds: 20 };
  async callMode() { return this.callSettings; }
  private alertList: string[] = [];
  async alertPhones() { return [...this.alertList]; }
  async setAlertPhones(phones: string[]) {
    this.alertList = [...new Set(phones.map((p) => "+" + p.replace(/\D/g, "")).filter((p) => p.length >= 9 && p.length <= 16))];
    if (this.alertList.length > 5) throw new CommandError("too_many_phones");
    return [...this.alertList];
  }
  async setCallMode(mode: CallMode, voiceId?: string | null, ringSeconds?: number) {
    this.callSettings = { mode, voiceId: voiceId ?? this.callSettings.voiceId, ringSeconds: ringSeconds ?? this.callSettings.ringSeconds };
  }
  async callbackDone(id: string) { const c = this.calls.find((x) => x.id === id); if (c) c.callbackDoneAt = new Date().toISOString(); this.notify("wa_calls"); }
  simulateCall() {
    if (this.callSettings.mode === "bot") {
      // Demo of a bot-handled call: answered by Sofía, who booked nothing and asked for a callback.
      const t = Date.now();
      this.calls.push({ id: crypto.randomUUID(), status: "ended", phone: "+447700900321", waId: "447700900321", name: "Oliver Smith", offerSdp: null,
        answeredBy: null, answeredByMe: false, startedAt: new Date(t - 180_000).toISOString(), connectedAt: new Date(t - 178_000).toISOString(),
        endedAt: new Date(t).toISOString(), durationS: 178, bookingRef: null, conversationId: null, handledBy: "bot", wantsCallback: true,
        botNote: "Viaja con una silla de ruedas plegable y pregunta si entra en el auto.", callbackDoneAt: null });
      this.calls.push({ id: crypto.randomUUID(), status: "active", phone: "+5491155550006", waId: "5491155550006", name: "Lucía Martín", offerSdp: null,
        answeredBy: null, answeredByMe: false, startedAt: new Date(t - 60_000).toISOString(), connectedAt: new Date(t - 58_000).toISOString(), endedAt: null,
        durationS: null, bookingRef: null, conversationId: null, handledBy: "bot", wantsCallback: false, botNote: null, callbackDoneAt: null,
        transferRequestedAt: new Date(t - 2_000).toISOString(), transferReason: "Quiere cambiar la dirección de búsqueda de su reserva", transferTakenAt: null });
      this.notify("wa_calls");
      return;
    }
    this.calls.push({ id: crypto.randomUUID(), status: "ringing", phone: "+5491155550002", waId: "5491155550002", name: "Familia Pereyra",
      offerSdp: null, answeredBy: null, answeredByMe: false, startedAt: new Date().toISOString(), connectedAt: null, endedAt: null, durationS: null, bookingRef: null, conversationId: null,
      handledBy: "desk", wantsCallback: false, botNote: null, callbackDoneAt: null });
    this.notify("wa_calls");
  }
  async flightBoard(airport: "EZE" | "AEP", dir: "arr" | "dep"): Promise<FlightBoard> {
    return { airport, direction: dir, fetchedAt: new Date().toISOString(), stale: false, flights: demoFlights(airport, dir) };
  }
  async myFlights() { return { flights: [] as MyFlight[], configured: true }; }
  async decidePickup(): Promise<{ releasedDriver?: boolean }> { throw LIVE_ONLY(); }
  async refund(): Promise<void> { throw LIVE_ONLY(); }
  async paymentSettings() { return { currency: "ARS", fx: { USD: 1200 } }; }
  private demoTestMode = true;
  async paymentTestMode(): Promise<PaymentMode> { return { testMode: this.demoTestMode, mercadoPagoReady: false, mpEnvironment: this.demoMpEnv }; }
  async setPaymentTestMode(on: boolean) { this.demoTestMode = on; return this.paymentTestMode(); }
  private demoMpEnv: "live" | "test" = "live";
  async setMpEnvironment(env: "live" | "test") { this.demoMpEnv = env; return this.paymentTestMode(); }
  async setPaymentSettings(): Promise<void> { throw LIVE_ONLY(); }
  // Demo: the same test checkout as live test mode, against the in-memory store.
  async payCheckout(reference: string, token: string): Promise<string> {
    const c = await this.store.demoCheckout(reference, await sha256Hex(token));
    // Router paths, not full URLs: a page reload would lose the in-memory demo.
    const back = `/reserva/${c.reference}?t=${encodeURIComponent(token)}&pago=1`;
    const qs = new URLSearchParams({ a: c.attemptId, r: c.reference, t: token, amt: String(c.amountMinor), cur: c.currency, back });
    return `/pago-prueba?${qs}`;
  }
  async paySimulate(reference: string, token: string, attemptId: string, approve: boolean) {
    return this.store.demoPay(reference, await sha256Hex(token), attemptId, approve);
  }
  /** Demo only: the driver of this booking leaves for the pickup (live: the driver's own app does this). */
  async demoDriverStart(reference: string, token: string): Promise<boolean> {
    return this.store.demoDriverStart(reference, await sha256Hex(token));
  }
  private demoOps = demoOps();
  async compliance() { return this.demoOps.compliance; }
  async setDocument(d: Parameters<Backend["setDocument"]>[0]) {
    const drv = this.demoOps.compliance.drivers.find((x) => x.id === d.driverId || x.vehicle?.id === d.vehicleId);
    if (!drv) return;
    const owner = d.driverId ? "driver" : "vehicle";
    const status: DocStatus = d.expiresOn < this.demoOps.compliance.today ? "expired" : d.expiresOn < addDaysLocal(this.demoOps.compliance.today, 30) ? "expiring" : "ok";
    const ex = drv.documents.find((x) => (d.id ? x.id === d.id : x.kind === d.kind && x.owner === owner));
    if (ex) Object.assign(ex, { expiresOn: d.expiresOn, number: d.number ?? ex.number, status });
    else drv.documents.push({ id: `doc${Date.now()}`, owner, kind: d.kind, number: d.number ?? null, expiresOn: d.expiresOn, note: d.note ?? null, status });
    drv.problem = demoProblem(drv.documents, this.demoOps.compliance.today);
  }
  async setCompliance(enforce: boolean, warnDays: number) { Object.assign(this.demoOps.compliance, { enforce, warnDays }); }
  async financeOverview() { return this.demoOps.finance; }
  async financeStatement(driverId: string) {
    const r = this.demoOps.finance.find((x) => x.driverId === driverId)!;
    return { driver: r.fullName, lines: r.totals.length ? this.demoOps.lines : [], totals: r.totals, batches: [] };
  }
  async financeAdjust(): Promise<void> { throw LIVE_ONLY(); }
  async financeSettle(driverId: string) { const r = this.demoOps.finance.find((x) => x.driverId === driverId)!; r.lastSettlement = { id: "b1", at: new Date().toISOString(), netMinor: r.totals[0]?.netMinor ?? 0, currency: "ARS" }; r.totals = []; }
  async driverStatement(): Promise<DriverStatement> { throw LIVE_ONLY(); }
  async report(from: string, to: string): Promise<Report> {
    const rows = this.store.dispatchRows().filter((r) => r.pickupLocalDate >= from && r.pickupLocalDate <= to);
    const count = (f: (r: DispatchRow) => string) => rows.reduce<Record<string, number>>((m, r) => ((m[f(r)] = (m[f(r)] ?? 0) + 1), m), {});
    const days: Report["daily"] = [];
    for (let d = from; d <= to && days.length < 400; d = addDaysLocal(d, 1)) days.push({ day: d, bookings: rows.filter((r) => r.pickupLocalDate === d).length, completed: 0 });
    return { from, to, bookings: rows.length, completed: 0, cancelled: rows.filter((r) => r.state === "cancelled").length, cancelledByPassenger: 0,
      byState: count((r) => r.state), bySource: count((r) => r.source), byAirport: count((r) => r.airport), byDirection: count((r) => r.direction),
      revenue: [], driverCost: [], refunds: [], ratings: { count: 0, average: null, low: 0 }, daily: days,
      topZones: Object.entries(count((r) => r.zoneName ?? "—")).map(([zone, bookings]) => ({ zone, bookings })).sort((a, b) => b.bookings - a.bookings),
      drivers: [] };
  }
  async joinTransfer(): Promise<{ url: string; token: string }> { throw LIVE_ONLY(); }
  async waSetup(): Promise<Record<string, any>> { throw LIVE_ONLY(); }
  async bootstrapAdmin(): Promise<void> { throw LIVE_ONLY(); }
  private demoSecrets: SecretStatus[] = ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN", "LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "AI_API_KEY"]
    .map((name) => ({ name, label: name, set: false, updatedAt: null }));
  async secretStatus() { return this.demoSecrets; }
  async setSecrets(values: Record<string, string>) {
    for (const s of this.demoSecrets) if (values[s.name]?.trim()) Object.assign(s, { set: true, updatedAt: new Date().toISOString() });
    return this.demoSecrets;
  }
  async callerCalls(phone: string): Promise<PastCall[]> {
    const past = this.calls.filter((c) => c.phone === phone).map((c) => ({ id: c.id, startedAt: c.startedAt, status: c.status, durationS: c.durationS,
      handledBy: c.handledBy, transferred: !!c.transferTakenAt, note: c.botNote, transcript: null, bookingRef: c.bookingRef }));
    return [...past, { id: "demo-past", startedAt: new Date(Date.now() - 26 * 3600_000).toISOString(), status: "ended", durationS: 140,
      handledBy: "bot", transferred: false, note: "Preguntó si hay silla de bebé para su viaje del sábado.", bookingRef: null,
      transcript: "Sofía: ¡Hola! Gracias por llamar…\nCliente: Hola, viajo el sábado con un bebé, ¿tienen silla?\nSofía: Le dejo la consulta al equipo y te escriben por WhatsApp." }];
  }
  private demoAccounts: Account[] = [
    { id: "acc-1", name: "Hotel Alvear Palace (demo)", kind: "hotel", taxId: "30-12345678-9", email: "conserjeria@example.com", phone: null, address: "Av. Alvear 1891",
      discountPercent: 10, paymentTermsDays: 30, active: true, notes: null, unbilled: [{ currency: "ARS", amountMinor: 18450000, trips: 6 }], upcoming: 2,
      outstanding: [{ currency: "ARS", amountMinor: 9200000 }],
      invoices: [{ id: "inv-1", number: "CTA-202610-0001", periodStart: "2026-10-01", periodEnd: "2026-10-31", currency: "ARS", totalMinor: 9200000, state: "issued", dueOn: "2026-12-05", overdue: false }] },
    { id: "acc-2", name: "Viajes Patagonia (demo)", kind: "agency", taxId: null, email: "reservas@example.com", phone: null, address: null,
      discountPercent: 0, paymentTermsDays: 15, active: true, notes: null, unbilled: [], upcoming: 0, outstanding: [], invoices: [] },
  ];
  async accounts() { return this.demoAccounts; }
  private demoTimetables: Record<string, Timetable> = {
    me: { shifts: [1, 2, 3, 4, 5].map((w) => ({ weekday: w, start: "05:00", end: "14:00" })), timeOff: [] },
  };
  async timetable(id?: string) { return this.demoTimetables[id ?? "me"] ?? { shifts: [], timeOff: [], requireTimetable: false }; }
  async saveTimetable(t: Timetable, id?: string) {
    for (const x of t.shifts) if (x.weekday < 0 || x.weekday > 6 || !/^\d\d:\d\d$/.test(x.start) || !/^\d\d:\d\d$/.test(x.end) || x.start === x.end) throw new CommandError("invalid_timetable");
    return (this.demoTimetables[id ?? "me"] = { ...t, requireTimetable: false });
  }
  async timetables() { return this.demoTimetables; }
  async whoWorks(): Promise<WhoWorks[]> { return []; }
  private demoPrivate: Record<string, DriverPrivate> = {};
  async driverPrivate() { return this.demoPrivate.me ?? {}; }
  async saveDriverPrivate(p: DriverPrivate) { return (this.demoPrivate.me = { ...p, homeArea: p.homeLat ? "Palermo" : null, updatedAt: new Date().toISOString() }); }
  async adminDriverPrivate(id: string) { return this.demoPrivate[id] ?? {}; }
  async adminSaveDriverPrivate(id: string, p: DriverPrivate) { return (this.demoPrivate[id] = { ...p, homeArea: p.homeLat ? "Palermo" : null, updatedAt: new Date().toISOString() }); }
  async morningCandidates(): Promise<MorningInfo> {
    return { morning: true, enabled: true, managed: true, opensAt: new Date().toISOString(), state: "offering", rounds: 1, candidates: [
      { driverId: "d1", name: "Diego Romero", start: "home", area: "Recoleta", driveMin: 9, readyAt: null, slackMin: null, feasible: true, weekJobs: 1, rank: 1, offered: true },
      { driverId: "d2", name: "Javier Benítez", start: "home", area: "Belgrano", driveMin: 21, readyAt: null, slackMin: null, feasible: true, weekJobs: 0, rank: 2, offered: false },
      { driverId: "d3", name: "Martín Gómez", start: "previous_job", area: "Tigre", driveMin: 48, readyAt: new Date().toISOString(), slackMin: -12, feasible: false, weekJobs: 2, rank: 3, offered: false }] };
  }
  private demoQr: Record<string, string> = { "acc-1": "demohotel1" };
  async hotelQrList(): Promise<HotelQr[]> {
    return this.demoAccounts.map((a) => ({ id: a.id, name: a.name, qrCode: this.demoQr[a.id] ?? null, zoneCode: a.id === "acc-1" ? "recoleta" : null,
      lat: null, lng: null, address: a.address, referrals30d: a.id === "acc-1" ? 4 : 0, referralsTotal: a.id === "acc-1" ? 11 : 0 }));
  }
  async hotelQrSet(id: string, _z: string | null, _la: number | null, _ln: number | null, renew = false) {
    if (renew || !this.demoQr[id]) this.demoQr[id] = Math.random().toString(36).slice(2, 12).padEnd(10, "0");
    return { qrCode: this.demoQr[id] };
  }
  async saveAccount(a: Partial<Account> & { name: string }) {
    const ex = a.id ? this.demoAccounts.find((x) => x.id === a.id) : undefined;
    if (ex) { Object.assign(ex, a); return ex.id; }
    const id = `acc-${Date.now()}`;
    this.demoAccounts.push({ kind: "hotel", taxId: null, email: null, phone: null, address: null, discountPercent: 0, paymentTermsDays: 30, active: true, notes: null,
      unbilled: [], upcoming: 0, outstanding: [], invoices: [], ...a, id });
    return id;
  }
  async setBookingAccount(): Promise<void> { throw LIVE_ONLY(); }
  async generateInvoice(accountId: string, month: string) {
    const a = this.demoAccounts.find((x) => x.id === accountId)!;
    if (!a.unbilled.length) throw new CommandError("nothing_to_invoice");
    const m = month.slice(0, 7).replace("-", "");
    const total = Math.round(a.unbilled[0].amountMinor * (1 - a.discountPercent / 100));
    a.invoices.unshift({ id: `inv-${Date.now()}`, number: `CTA-${m}-${String(a.invoices.length + 2).padStart(4, "0")}`, periodStart: `${month.slice(0, 7)}-01`,
      periodEnd: `${month.slice(0, 7)}-28`, currency: "ARS", totalMinor: total, state: "draft", dueOn: null, overdue: false });
    a.unbilled = [];
    return [a.invoices[0].id];
  }
  async setInvoiceState(id: string, state: "issued" | "paid" | "void") {
    for (const a of this.demoAccounts) {
      const i = a.invoices.find((x) => x.id === id);
      if (i) { i.state = state; if (state === "issued") i.dueOn = addDaysLocal(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date()), a.paymentTermsDays); }
    }
  }
  async invoice(id: string): Promise<InvoiceDoc> {
    const a = this.demoAccounts.find((x) => x.invoices.some((i) => i.id === id))!;
    const i = a.invoices.find((x) => x.id === id)!;
    const sub = Math.round(i.totalMinor / (1 - a.discountPercent / 100));
    return { ...i, subtotalMinor: sub, discountMinor: sub - i.totalMinor, issuedAt: null, paidAt: null, operator: "Traslados (DEMO)",
      account: { name: a.name, taxId: a.taxId, email: a.email, address: a.address, discountPercent: a.discountPercent },
      lines: [{ reference: "STT-DEM201", pickupAt: `${i.periodStart}T13:00:00Z`, description: "EZE → Recoleta · Emma Wilson · Hab. 512", amountMinor: sub }] };
  }
  private listeners = new Set<(t: string) => void>();
  private notify(t: string) { for (const l of this.listeners) l(t); }

  private wa = demoWhatsApp();
  async waConversations() { return [...this.wa.convs].sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? "")); }
  async waMessages(id: string) { return this.wa.msgs[id] ?? []; }
  async waTakeover(id: string, take: boolean) {
    const c = this.wa.convs.find((x) => x.id === id)!;
    Object.assign(c, take ? { handoffOwner: "demo", handledByMe: true } : { handoffOwner: null, handledByMe: false, needsStaff: false, step: "menu" });
  }
  async waSend(id: string, text: string) {
    const c = this.wa.convs.find((x) => x.id === id)!;
    const at = new Date().toISOString();
    (this.wa.msgs[id] ??= []).push({ id: `m${Date.now()}`, direction: "out", kind: "text", preview: text, status: "sent", error: null, staff: true, at });
    Object.assign(c, { lastPreview: text, lastDirection: "out", lastAt: at });
  }
  async waMessageBooking(bookingId: string, text: string) {
    const r = this.store.dispatchRows().find((x) => x.id === bookingId);
    if (!r?.passengerPhone) throw new CommandError("no_phone", "La reserva no tiene teléfono.");
    let c = this.wa.convs.find((x) => x.phone === r.passengerPhone);
    if (!c) {
      const now = new Date().toISOString();
      c = { id: `c${Date.now()}`, waId: r.passengerPhone.replace(/\D/g, ""), phone: r.passengerPhone, name: r.passengerName, kind: "passenger", locale: r.locale,
        step: "menu", needsStaff: false, handoffOwner: null, handledByMe: false, windowOpen: false, version: 1,
        lastBookingRef: r.reference, lastPreview: null, lastDirection: null, lastAt: null, updatedAt: now };

      this.wa.convs.push(c!);
    }
    await this.waSend(c!.id, text);
    return { conversationId: c!.id, mode: "text" as const };
  }
}

/** Demo flight tracking: STT-DEM001's flight is late (pickup change waiting for approval), STT-DEM004 is on time. */
function demoFlight(r: DispatchRow): DispatchRow {
  const at = (min: number) => new Date(new Date(r.agreedPickupAt).getTime() + min * 60_000).toISOString();
  const checked = new Date(Date.now() - 4 * 60_000).toISOString();
  if (r.reference === "STT-DEM001") return { ...r, flightStatus: "delayed", flightEstimatedArrivalAt: at(-15), flightEstimateKind: "gate", flightCheckedAt: checked, proposedPickupAt: at(45) };
  if (r.reference === "STT-DEM004") return { ...r, flightStatus: "en_route", flightEstimatedArrivalAt: at(-60), flightEstimateKind: "gate", flightCheckedAt: checked };
  return r;
}

/** Demo airport board: plausible flights around now (not real data). */
function demoFlights(airport: "EZE" | "AEP", dir: "arr" | "dep"): BoardFlight[] {
  const now = Date.now(), H = 3600_000;
  const rows: [number, string, string, string, string, number, FlightStatus, string | null][] = airport === "EZE"
    ? (dir === "arr"
      ? [[-0.8, "IB 6845", "Iberia", "MAD", "Madrid", -12, "landed", "5"], [-0.3, "AA 997", "American Airlines", "MIA", "Miami", 0, "landed", "3"],
         [0.4, "AR 1303", "Aerolíneas Argentinas", "MDZ", "Mendoza", 25, "approaching", "2"], [0.9, "LA 8020", "LATAM", "GRU", "São Paulo", 0, "en_route", null],
         [1.5, "AF 228", "Air France", "CDG", "Paris", 40, "delayed", null], [2.2, "CM 337", "Copa Airlines", "PTY", "Panamá", 0, "en_route", null],
         [3.1, "DL 101", "Delta", "ATL", "Atlanta", 0, "scheduled", null], [4.0, "UX 41", "Air Europa", "MAD", "Madrid", -5, "scheduled", null],
         [5.2, "AR 1131", "Aerolíneas Argentinas", "MAD", "Madrid", 0, "cancelled", null]]
      : [[0.2, "AR 1140", "Aerolíneas Argentinas", "FCO", "Roma", 0, "boarding", null], [0.8, "LA 8011", "LATAM", "SCL", "Santiago", 15, "delayed", null],
         [1.6, "AA 900", "American Airlines", "MIA", "Miami", 0, "scheduled", null], [2.5, "IB 6844", "Iberia", "MAD", "Madrid", 0, "scheduled", null]])
    : (dir === "arr"
      ? [[-0.5, "AR 1855", "Aerolíneas Argentinas", "BRC", "Bariloche", 0, "landed", "1"], [0.3, "FO 5121", "Flybondi", "COR", "Córdoba", 10, "approaching", null],
         [0.7, "LA 4521", "LATAM", "IGR", "Iguazú", 0, "en_route", null], [1.4, "WJ 3041", "JetSMART", "MDZ", "Mendoza", 0, "scheduled", null]]
      : [[0.3, "AR 1880", "Aerolíneas Argentinas", "USH", "Ushuaia", 0, "boarding", null], [1.1, "FO 5200", "Flybondi", "NQN", "Neuquén", 20, "delayed", null]]);
  return rows.map(([h, number, airline, iata, city, shift, status, belt]) => {
    const scheduled = new Date(Math.round((now + h * H) / 300_000) * 300_000).toISOString();
    const moved = shift ? new Date(new Date(scheduled).getTime() + shift * 60_000).toISOString() : null;
    return { number, airline, other: { iata, city }, scheduled, estimated: status === "landed" ? null : moved,
      actual: status === "landed" ? (moved ?? scheduled) : null, status, terminal: airport === "EZE" ? "A" : null, gate: null, belt };
  });
}

function demoWhatsApp() {
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const conv = (id: string, name: string, waId: string, o: Partial<WaConversation>): WaConversation => ({
    id, waId, phone: `+${waId}`, name, kind: "passenger", locale: "es-AR", step: "done", needsStaff: false, handoffOwner: null,
    handledByMe: false, windowOpen: true, version: 1, lastBookingRef: null, lastPreview: null, lastDirection: null, lastAt: null, updatedAt: ago(0), ...o,
  });
  const m = (dir: "in" | "out", preview: string, min: number, staff = false): WaMessage =>
    ({ id: `${dir}${min}${preview.length}`, direction: dir, kind: dir === "in" ? "text" : "interactive", preview, status: dir === "in" ? "received" : "read", error: null, staff, at: ago(min) });
  const msgs: Record<string, WaMessage[]> = {
    w1: [m("in", "Hola! Llego a Ezeiza mañana 06:40 en el AR1303, voy a Palermo, somos 2 con 2 valijas", 42),
         m("out", "¿Cuál es la dirección o el hotel en *Palermo*?", 42), m("in", "Honduras 5600", 41),
         m("out", "*Revisá tu viaje* 📝\n\n🛬 EZE → Honduras 5600 (Palermo)\n🗓️ sáb 28 nov · 07:40\n💰 USD 30,00 (DEMO)\n[✅ Confirmar] [✏️ Cambiar] [👤 Hablar c/ alguien]", 41),
         m("in", "▸ ✅ Confirmar", 40), m("out", "✅ *Recibimos tu solicitud STT-DEM001*", 39)],
    w2: [m("in", "Hi, we are 9 people with lots of luggage going to AEP on Sunday", 12),
         m("out", "A team member will sort out this group and luggage — I've let them know 👤", 12), m("in", "Thanks! how much would it be?", 6)],
    w3: [m("out", "🚕 *Nueva oferta STT-DEM004*\n🛬 EZE (AA997) → Puerto Madero\n💰 Ganás *USD 24,00*\n[✅ Aceptar] [❌ Rechazar]", 20), m("in", "▸ ✅ Aceptar", 19),
         m("out", "✅ ¡El viaje STT-DEM004 es tuyo!", 19)],
  };
  const last = (id: string) => { const x = msgs[id].at(-1)!; return { lastPreview: x.preview, lastDirection: x.direction, lastAt: x.at }; };
  const convs = [
    conv("w1", "Emma Wilson", "447700900001", { lastBookingRef: "STT-DEM001", locale: "en", ...last("w1") }),
    conv("w2", "Tom Baker", "447700900777", { needsStaff: true, step: "handoff", locale: "en", ...last("w2") }),
    conv("w3", "Diego Romero", "5491100000003", { kind: "driver", ...last("w3") }),
  ];
  return { convs, msgs };
}

// --- live (Supabase) ----------------------------------------------------------------------------
const camel = (s: string) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
function camelize<T>(row: Record<string, unknown>): T {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [camel(k), v])) as T;
}

class SupabaseBackend implements Backend {
  mode = "live" as const;
  private sb: SupabaseClient;
  watchSession(cb: (s: { url: string; anonKey: string; accessToken: string; expiresAt: number } | null) => void) {
    const send = (sess: { access_token: string; expires_at?: number } | null) =>
      cb(sess ? { url: this.url, anonKey: this.anonKey, accessToken: sess.access_token, expiresAt: sess.expires_at ?? 0 } : null);
    this.sb.auth.getSession().then(({ data }) => send(data.session));
    const { data } = this.sb.auth.onAuthStateChange((_e, sess) => send(sess));
    return () => data.subscription.unsubscribe();
  }
  constructor(private url: string, private anonKey: string) {
    this.sb = createClient(url, anonKey);
  }
  async api<T>(method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`${this.url}/functions/v1/api${path}`, {
      method,
      headers: {
        "content-type": "application/json", apikey: this.anonKey, authorization: `Bearer ${this.anonKey}`,
        "x-session-id": guestSessionId(), ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return parse<T>(res);
  }
  async dispatchRows(fromIso: string, toIso: string) {
    const { data, error } = await this.sb.from("dispatch_booking_rows").select("*")
      .gte("agreed_pickup_at", fromIso).lt("agreed_pickup_at", toIso).order("agreed_pickup_at");
    if (error) throw error;
    return (data ?? []).map((r) => camelize<DispatchRow>(r));
  }
  async tripEvents(id: string) {
    const { data, error } = await this.sb.from("trip_events").select("*").eq("booking_id", id).order("created_at");
    if (error) throw error;
    return (data ?? []).map((e) => ({
      bookingId: e.booking_id, kind: e.kind, fromValue: e.from_value, toValue: e.to_value,
      actor: e.actor_id ? "staff" : (e.source ?? "system"), at: e.created_at, payload: e.payload,
    }));
  }
  async drivers() {
    const { data, error } = await this.sb.from("drivers").select("id, full_name, whatsapp_e164, approval_status, active").order("full_name");
    if (error) throw error;
    return (data ?? []).map((d) => ({ id: d.id, fullName: d.full_name, whatsappE164: d.whatsapp_e164, approvalStatus: d.approval_status, active: d.active, vehicleId: null }));
  }
  async staffSession() {
    const { data } = await this.sb.auth.getSession();
    const email = data.session?.user.email;
    return email ? { email, label: email } : null;
  }
  async signIn(email: string, password: string) {
    // Phones often add a trailing space or a capital letter to the email.
    const { data, error } = await this.sb.auth.signInWithPassword({ email: email.trim().toLowerCase(), password });
    if (error) throw new Error(error.message === "Invalid login credentials" ? "Email o contraseña incorrectos." : error.message);
    return { email: data.user.email!, label: data.user.email! };
  }
  async signInDemo(): Promise<StaffSession> {
    throw new Error("Demo sign-in is not available in live mode");
  }
  async signOut() {
    await this.sb.auth.signOut();
  }
  async staffAuthHeader(): Promise<Record<string, string>> {
    const { data } = await this.sb.auth.getSession();
    return data.session ? { authorization: `Bearer ${data.session.access_token}` } : {};
  }

  /** Call a database command; business errors come back as CommandError(code). */
  private async rpc<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
    const { data, error } = await this.sb.rpc(fn, args);
    if (error) throw new CommandError(error.code === "P0001" ? error.message : error.code || "db_error", error.hint || error.message);
    return data as T;
  }
  async driverBoard() {
    const { data, error } = await this.sb.from("dispatch_driver_board").select("*").order("full_name");
    if (error) throw error;
    return (data ?? []).map((r) => camelize<BoardRow>(r));
  }
  async assign(bookingId: string, driverId: string, version: number, reason?: string) {
    await this.rpc("dispatch_assign", { p_booking: bookingId, p_driver: driverId, p_expected_version: version, p_reason: reason ?? null });
  }
  async offer(bookingId: string, version: number, groupSize: number, driverIds?: string[]) {
    return this.rpc<{ offered: number; expires_at: string }>("dispatch_offer", {
      p_booking: bookingId, p_expected_version: version, p_group_size: groupSize, p_driver_ids: driverIds ?? null,
    });
  }
  async release(bookingId: string, version: number, reason: string) {
    await this.rpc("dispatch_release", { p_booking: bookingId, p_expected_version: version, p_reason: reason });
  }
  async cancel(bookingId: string, version: number, reason: string) {
    await this.rpc("dispatch_cancel", { p_booking: bookingId, p_expected_version: version, p_reason: reason });
  }
  subscribe(onChange: (table: string) => void) {
    const ch = this.sb.channel(`live-${Math.random().toString(36).slice(2)}`);
    for (const table of ["driver_locations", "bookings", "assignments", "booking_offers", "wa_conversations", "wa_messages", "wa_calls", "desk_settings"]) {
      ch.on("postgres_changes" as never, { event: "*", schema: "public", table } as never, () => onChange(table));
    }
    ch.subscribe();
    return () => { this.sb.removeChannel(ch); };
  }
  async adminDrivers() { return this.rpc<AdminDriver[]>("admin_drivers"); }
  async saveDriver(d: DriverInput) {
    return this.rpc<{ id: string }>("admin_save_driver", { p_driver: d.id ?? null, p_full_name: d.fullName, p_whatsapp: d.whatsapp,
      p_vehicle_class: d.vehicleClass, p_plate: d.plate, p_vehicle_desc: d.vehicleDesc ?? null, p_active: d.active ?? true });
  }
  async setDriverApproval(id: string, status: ApprovalStatus, note?: string | null) {
    await this.rpc("admin_set_driver_approval", { p_driver: id, p_status: status, p_note: note ?? null });
  }
  async driverInvite(id: string) { return this.rpc<{ token: string; name: string; whatsapp: string | null }>("admin_driver_invite", { p_driver: id }); }
  async notifyDriver(id: string, kind: "invite" | "approved", link: string) {
    const { data } = await this.sb.auth.getSession();
    if (!data.session) throw new CommandError("unauthenticated");
    const body = await this.fn("driver-notify", { driverId: id, kind, link }, data.session.access_token);
    return { mode: body.mode === "template" ? "template" as const : "text" as const };
  }
  async vehicleClassOptions() { return this.rpc<VehicleClassOption[]>("vehicle_class_options"); }
  async driverClaim(token: string, login?: { email: string; password: string }) {
    const body = await this.fn("driver-claim", login ? { token, ...login } : { token, peek: true });
    return { name: String(body.name ?? "") };
  }
  async driverSignup(d: DriverSignupInput) { await this.fn("driver-signup", { ...d }); }
  async driverApplication() {
    return this.rpc<{ status: ApprovalStatus; active: boolean; fullName: string; note: string | null } | null>("driver_application");
  }
  /** POST to the whatsapp function (public routes, or staff with a token). */
  private async fn(route: string, payload: Record<string, unknown>, token?: string) {
    const res = await fetch(`${this.url}/functions/v1/whatsapp/${route}`, {
      method: "POST", headers: { apikey: this.anonKey, authorization: `Bearer ${token ?? this.anonKey}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new CommandError(body?.error?.code ?? "request_failed", body?.error?.message);
    return body;
  }
  async driverMe() { return this.rpc<DriverMe>("driver_me"); }
  async setShift(on: boolean) { await this.rpc("driver_set_shift", { p_on: on }); }
  async reportLocation(p: { lat: number; lng: number; accuracy?: number | null; heading?: number | null; speed?: number | null; at: string }) {
    await this.rpc("driver_report_location", {
      p_lat: p.lat, p_lng: p.lng, p_accuracy: p.accuracy ?? null, p_heading: p.heading ?? null, p_speed: p.speed ?? null, p_recorded_at: p.at,
    });
  }
  async driverOffers() { return this.rpc<DriverOffer[]>("driver_offers"); }
  async respondOffer(offerId: string, accept: boolean) { return this.rpc<{ outcome: string }>("driver_respond_offer", { p_offer: offerId, p_accept: accept }); }
  async driverJobs() { return this.rpc<DriverJob[]>("driver_jobs"); }
  async pickupPoints() { return (await this.rpc<PickupPointRow[]>("pickup_points_list")) ?? []; }
  async savePickupPoint(p: Parameters<Backend["savePickupPoint"]>[0]) { return this.rpc<{ id: string; code: string }>("pickup_point_save", { p }); }
  async driverArrivals() { return (await this.rpc<Record<string, DriverArrival>>("driver_arrivals")) ?? {}; }
  async setDriverSpot(assignmentId: string, spot: string) { await this.rpc("driver_set_spot", { p_assignment: assignmentId, p_spot: spot }); }
  async dispatchArrivals() { return (await this.rpc<Record<string, { status: string | null; door: string | null; updatedAt: string | null; spot: string | null; pin?: DriverArrival["pin"] }>>("dispatch_arrivals")) ?? {}; }
  async dispatchArrival(bookingId: string, status: string, door: string | null) { await this.rpc("dispatch_arrival", { p_booking: bookingId, p_status: status, p_door: door }); }
  async progress(assignmentId: string, stage: TripStage, version: number) {
    await this.rpc("driver_trip_progress", { p_assignment: assignmentId, p_stage: stage, p_expected_version: version });
  }
  async jobBoard() { return this.rpc<JobBoard>("driver_board"); }
  async claim(bookingId: string) { return this.rpc<{ outcome: string }>("driver_claim", { p_booking: bookingId }); }
  async giveBack(assignmentId: string, reason?: string) {
    return this.rpc<{ outcome: string; on_board: boolean }>("driver_release_claim", { p_assignment: assignmentId, p_reason: reason ?? null });
  }
  async boardAction(bookingId: string, action: "hold" | "publish" | "auto", version: number) {
    await this.rpc("dispatch_board", { p_booking: bookingId, p_action: action, p_expected_version: version });
  }
  async waConversations(): Promise<WaConversation[]> {
    const { data, error } = await this.sb.from("dispatch_wa_inbox").select("*").order("updated_at", { ascending: false }).limit(150);
    if (error) throw new CommandError(error.message);
    // deno-lint-ignore no-explicit-any
    return (data ?? []).map((r: any) => ({
      id: r.id, waId: r.wa_id, phone: r.phone_e164, name: r.profile_name, kind: r.kind, locale: r.locale, step: r.step,
      needsStaff: r.needs_staff, handoffOwner: r.handoff_owner, handledByMe: !!r.handled_by_me, windowOpen: !!r.window_open, version: r.version,
      lastBookingRef: r.last_booking_reference, lastPreview: r.last_preview, lastDirection: r.last_direction, lastAt: r.last_message_at, updatedAt: r.updated_at,
    }));
  }
  async waMessages(conversationId: string): Promise<WaMessage[]> {
    const { data, error } = await this.sb.from("wa_messages").select("id, direction, kind, preview, status, error, sent_by, created_at")
      .eq("conversation_id", conversationId).order("created_at", { ascending: true }).limit(300);
    if (error) throw new CommandError(error.message);
    // deno-lint-ignore no-explicit-any
    return (data ?? []).map((r: any) => ({ id: r.id, direction: r.direction, kind: r.kind, preview: r.preview, status: r.status, error: r.error, staff: !!r.sent_by, at: r.created_at }));
  }
  async waTakeover(conversationId: string, take: boolean) { await this.rpc("dispatch_wa_takeover", { p_conversation: conversationId, p_take: take }); }
  async waSend(conversationId: string, text: string) {
    const { data } = await this.sb.auth.getSession();
    if (!data.session) throw new CommandError("unauthenticated");
    const res = await fetch(`${this.url}/functions/v1/whatsapp/staff-send`, {
      method: "POST", headers: { apikey: this.anonKey, authorization: `Bearer ${data.session.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ conversationId, text }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new CommandError(body?.error?.code ?? "send_failed", body?.error?.message);
  }
  async waMessageBooking(bookingId: string, text: string) {
    const { data } = await this.sb.auth.getSession();
    if (!data.session) throw new CommandError("unauthenticated");
    const res = await fetch(`${this.url}/functions/v1/whatsapp/staff-message`, {
      method: "POST", headers: { apikey: this.anonKey, authorization: `Bearer ${data.session.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ bookingId, text }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new CommandError(body?.error?.code ?? "send_failed", body?.error?.message);
    return { conversationId: String(body.conversationId), mode: body.mode === "template" ? "template" as const : "text" as const };
  }
  async deskMode(): Promise<DeskMode> {
    const { data } = await this.sb.from("desk_settings").select("mode").maybeSingle();
    return (data?.mode as DeskMode) ?? "auto";
  }
  async setDeskMode(mode: DeskMode) { await this.rpc("desk_set_mode", { p_mode: mode }); }
  async deskRows() {
    const since = new Date(Date.now() - 48 * 3600_000).toISOString();
    const { data, error } = await this.sb.from("dispatch_booking_rows").select("*")
      .or(`desk_hold.eq.true,created_at.gte.${since}`).order("created_at", { ascending: false }).limit(300);
    if (error) throw error;
    return (data ?? []).map((r) => camelize<DispatchRow>(r));
  }
  async deskRelease(bookingId: string, version: number, method: DeskMethod) {
    return this.rpc<{ note?: string | null }>("desk_release", { p_booking: bookingId, p_expected_version: version, p_method: method });
  }
  async callerHistory(phone: string) {
    const { data, error } = await this.sb.from("dispatch_booking_rows").select("*").eq("passenger_phone", phone)
      .order("agreed_pickup_at", { ascending: false }).limit(20);
    if (error) throw error;
    return (data ?? []).map((r) => camelize<DispatchRow>(r));
  }
  async waCalls(): Promise<WaCall[]> {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const [{ data, error }, { data: u }] = await Promise.all([
      this.sb.from("wa_calls").select("*, bookings(reference)").gte("started_at", since).order("started_at", { ascending: false }).limit(100),
      this.sb.auth.getUser(),
    ]);
    if (error) throw new CommandError(error.message);
    // deno-lint-ignore no-explicit-any
    return (data ?? []).map((r: any) => ({
      id: r.id, status: r.status, phone: r.phone_e164, waId: r.wa_id, name: r.caller_name, offerSdp: r.offer_sdp, answeredBy: r.answered_by,
      answeredByMe: !!u?.user && r.answered_by === u.user.id, startedAt: r.started_at, connectedAt: r.connected_at, endedAt: r.ended_at,
      durationS: r.duration_s, bookingRef: r.bookings?.reference ?? null, conversationId: r.conversation_id,
      handledBy: r.handled_by ?? "desk", wantsCallback: !!r.wants_callback, botNote: r.bot_note ?? null, callbackDoneAt: r.callback_done_at ?? null,
      transferRequestedAt: r.transfer_requested_at ?? null, transferReason: r.transfer_reason ?? null, transferTakenAt: r.transfer_taken_at ?? null,
      transferTakenByMe: !!u?.user && r.transfer_taken_by === u.user.id, transferFailedAt: r.transfer_failed_at ?? null,
    }));
  }
  async callAction(callId: string, action: "accept" | "reject" | "terminate", sdp?: string) {
    const { data } = await this.sb.auth.getSession();
    if (!data.session) throw new CommandError("unauthenticated");
    const res = await fetch(`${this.url}/functions/v1/whatsapp/call-action`, {
      method: "POST", headers: { apikey: this.anonKey, authorization: `Bearer ${data.session.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ callId, action, sdp }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new CommandError(body?.error?.code ?? "call_error", body?.error?.message);
  }
  async linkCallBooking(callId: string, reference: string) { await this.rpc("desk_call_link_booking", { p_call: callId, p_reference: reference }); }
  async callMode() {
    const { data } = await this.sb.from("desk_settings").select("call_mode, call_overflow, call_ring_seconds, fish_voice_id").maybeSingle();
    const mode: CallMode = data?.call_mode === "bot" ? "bot" : data?.call_overflow ? "smart" : "desk";
    return { mode, voiceId: (data?.fish_voice_id as string) ?? null, ringSeconds: (data?.call_ring_seconds as number) ?? 20 };
  }
  async setCallMode(mode: CallMode, voiceId?: string | null, ringSeconds?: number) {
    await this.rpc("desk_set_call_routing", { p_mode: mode, p_voice_id: voiceId || null, p_ring_seconds: ringSeconds ?? null });
  }
  async callbackDone(callId: string) { await this.rpc("desk_callback_done", { p_call: callId }); }
  async alertPhones() {
    const { data } = await this.sb.from("desk_settings").select("alert_phones").maybeSingle();
    return ((data?.alert_phones as string[] | null) ?? []);
  }
  async setAlertPhones(phones: string[]) { return this.rpc<string[]>("desk_set_alert_phones", { p_phones: phones }); }
  private async flightsGet<T>(path: string): Promise<T> {
    const { data } = await this.sb.auth.getSession();
    if (!data.session) throw new CommandError("unauthenticated");
    const res = await fetch(`${this.url}/functions/v1/flights${path}`, { headers: { apikey: this.anonKey, authorization: `Bearer ${data.session.access_token}` } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new CommandError(body?.error?.code ?? "flights_error");
    return body as T;
  }
  async flightBoard(airport: "EZE" | "AEP", dir: "arr" | "dep") { return this.flightsGet<FlightBoard>(`/board?airport=${airport}&dir=${dir}`); }
  async decidePickup(bookingId: string, version: number, approve: boolean, releaseOnConflict = false) {
    return this.rpc<{ releasedDriver?: boolean }>("dispatch_pickup_decide", { p_booking: bookingId, p_expected_version: version, p_approve: approve, p_release_on_conflict: releaseOnConflict });
  }
  async refund(bookingId: string, amountMinor: number, reason: string) { await this.rpc("dispatch_refund", { p_booking: bookingId, p_amount_minor: amountMinor, p_reason: reason }); }
  async paymentTestMode() { return this.rpc<PaymentMode>("payments_test_mode_get"); }
  async setPaymentTestMode(on: boolean) { return this.rpc<PaymentMode>("payments_test_mode_set", { p_on: on }); }
  async setMpEnvironment(env: "live" | "test") { return this.rpc<PaymentMode>("payments_mp_environment_set", { p_env: env }); }
  async paymentSettings() {
    const { data } = await this.sb.from("payment_settings").select("charge_currency, fx_rates").maybeSingle();
    return { currency: (data?.charge_currency as string) ?? "ARS", fx: (data?.fx_rates as Record<string, number>) ?? {} };
  }
  async setPaymentSettings(currency: string, fx: Record<string, number>) { await this.rpc("admin_set_payment_settings", { p_currency: currency, p_fx: fx }); }
  async compliance() { return this.rpc<Compliance>("dispatch_compliance"); }
  async setDocument(d: Parameters<Backend["setDocument"]>[0]) {
    await this.rpc("admin_set_document", { p_id: d.id ?? null, p_driver: d.driverId ?? null, p_vehicle: d.vehicleId ?? null, p_kind: d.kind,
      p_number: d.number ?? null, p_expires_on: d.expiresOn, p_note: d.note ?? null });
  }
  async setCompliance(enforce: boolean, warnDays: number) { await this.rpc("admin_set_compliance", { p_enforce: enforce, p_warn_days: warnDays }); }
  async financeOverview() { return this.rpc<FinanceRow[]>("finance_overview"); }
  async financeStatement(driverId: string, batchId: string | null = null) {
    return this.rpc<Statement>("finance_statement", { p_driver: driverId, p_to: new Date().toISOString(), p_batch: batchId });
  }
  async financeAdjust(driverId: string, amountMinor: number, currency: string, note: string) {
    await this.rpc("finance_adjustment", { p_driver: driverId, p_amount_minor: amountMinor, p_currency: currency, p_note: note });
  }
  async financeSettle(driverId: string, note: string) { await this.rpc("finance_settle", { p_driver: driverId, p_to: new Date().toISOString(), p_note: note }); }
  async driverStatement(batchId: string | null = null) { return this.rpc<DriverStatement>("driver_statement", { p_batch: batchId }); }
  async report(from: string, to: string) { return this.rpc<Report>("report_summary", { p_from: from, p_to: to }); }
  async joinTransfer(callId: string, translate = false) {
    const { data } = await this.sb.auth.getSession();
    if (!data.session) throw new CommandError("unauthenticated");
    const res = await fetch(`${this.url}/functions/v1/whatsapp/call-join`, {
      method: "POST", headers: { apikey: this.anonKey, authorization: `Bearer ${data.session.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ callId, translate }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new CommandError(body?.error?.code ?? "call_error", body?.error?.message);
    return body as { url: string; token: string };
  }
  async bootstrapAdmin(code: string, email: string, password: string) {
    const res = await fetch(`${this.url}/functions/v1/whatsapp/bootstrap-admin`, {
      method: "POST", headers: { apikey: this.anonKey, "content-type": "application/json" }, body: JSON.stringify({ code, email, password }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new CommandError(body?.error?.code ?? "setup_error", body?.error?.message);
  }
  async secretStatus() { return this.rpc<SecretStatus[]>("admin_secret_status"); }
  async setSecrets(values: Record<string, string>, clear: string[] = []) { return this.rpc<SecretStatus[]>("admin_set_secrets", { p_values: values, p_clear: clear }); }
  async waSetup(action: string, args: Record<string, unknown> = {}) {
    const { data } = await this.sb.auth.getSession();
    if (!data.session) throw new CommandError("unauthenticated");
    const res = await fetch(`${this.url}/functions/v1/whatsapp/setup`, {
      method: "POST", headers: { apikey: this.anonKey, authorization: `Bearer ${data.session.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ action, args }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new CommandError(body?.error?.code ?? "setup_error", body?.error?.meta?.message ?? body?.error?.message);
    return body;
  }
  async callerCalls(phone: string): Promise<PastCall[]> {
    const { data, error } = await this.sb.from("wa_calls").select("id, started_at, status, duration_s, handled_by, transfer_taken_at, bot_note, transcript, bookings(reference)")
      .eq("phone_e164", phone).order("started_at", { ascending: false }).limit(10);
    if (error) throw new CommandError(error.message);
    // deno-lint-ignore no-explicit-any
    return (data ?? []).map((r: any) => ({ id: r.id, startedAt: r.started_at, status: r.status, durationS: r.duration_s, handledBy: r.handled_by,
      transferred: !!r.transfer_taken_at, note: r.bot_note, transcript: r.transcript, bookingRef: r.bookings?.reference ?? null }));
  }
  async accounts() { return this.rpc<Account[]>("finance_accounts"); }
  async driverPrivate() { return this.rpc<DriverPrivate>("driver_private_get"); }
  async timetable(id?: string) { return this.rpc<Timetable>("driver_timetable_get", id ? { p_driver: id } : {}); }
  async saveTimetable(t: Timetable, id?: string) { return this.rpc<Timetable>("driver_timetable_set", { p: t, ...(id ? { p_driver: id } : {}) }); }
  async timetables() { return this.rpc<Record<string, Timetable>>("dispatch_timetables"); }
  async whoWorks(at: string, minutes: number) { return this.rpc<WhoWorks[]>("dispatch_who_works", { p_at: at, p_minutes: minutes }); }
  async saveDriverPrivate(p: DriverPrivate) { return this.rpc<DriverPrivate>("driver_private_set", { p }); }
  async adminDriverPrivate(id: string) { return this.rpc<DriverPrivate>("admin_driver_private_get", { p_driver: id }); }
  async adminSaveDriverPrivate(id: string, p: DriverPrivate) { return this.rpc<DriverPrivate>("admin_driver_private_set", { p_driver: id, p }); }
  async morningCandidates(id: string) { return this.rpc<MorningInfo>("dispatch_morning_candidates", { p_booking: id }); }
  async hotelQrList() { return this.rpc<HotelQr[]>("account_qr_list"); }
  async hotelQrSet(id: string, zoneCode: string | null, lat: number | null, lng: number | null, renew = false) {
    return this.rpc<{ qrCode: string }>("account_qr_set", { p_account: id, p_zone_code: zoneCode, p_lat: lat, p_lng: lng, p_new: renew });
  }
  async saveAccount(a: Partial<Account> & { name: string }) {
    return this.rpc<string>("admin_save_account", { p_id: a.id ?? null, p_name: a.name, p_kind: a.kind ?? "hotel", p_tax_id: a.taxId ?? null, p_email: a.email ?? null,
      p_phone: a.phone ?? null, p_address: a.address ?? null, p_discount: a.discountPercent ?? 0, p_terms: a.paymentTermsDays ?? 30, p_active: a.active ?? true, p_notes: a.notes ?? null });
  }
  async setBookingAccount(bookingId: string, version: number, accountId: string | null, ref: string | null = null) {
    await this.rpc("dispatch_set_account", { p_booking: bookingId, p_expected_version: version, p_account: accountId, p_ref: ref });
  }
  async generateInvoice(accountId: string, month: string) { return this.rpc<string[]>("finance_invoice_generate", { p_account: accountId, p_month: month }); }
  async setInvoiceState(id: string, state: "issued" | "paid" | "void") { await this.rpc("finance_invoice_state", { p_invoice: id, p_state: state }); }
  async invoice(id: string) { return this.rpc<InvoiceDoc>("finance_invoice", { p_invoice: id }); }
  async payCheckout(reference: string, token: string) {
    const res = await fetch(`${this.url}/functions/v1/payments/checkout`, {
      method: "POST", headers: { apikey: this.anonKey, "content-type": "application/json" }, body: JSON.stringify({ reference, token }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new CommandError(body?.error?.code ?? "payment_error");
    return String(body.url);
  }
  async paySimulate(reference: string, token: string, attemptId: string, approve: boolean) {
    const res = await fetch(`${this.url}/functions/v1/payments/simulate`, {
      method: "POST", headers: { apikey: this.anonKey, "content-type": "application/json" }, body: JSON.stringify({ reference, token, attemptId, approve }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new CommandError(body?.error?.code ?? "payment_error");
    return { outcome: String(body.outcome) };
  }
  async myFlights() { return this.flightsGet<{ flights: MyFlight[]; configured: boolean }>("/mine"); }
  async radioToken() {
    const { data } = await this.sb.auth.getSession();
    if (!data.session) throw new CommandError("unauthenticated");
    const res = await fetch(`${this.url}/functions/v1/radio/token`, {
      method: "POST", headers: { apikey: this.anonKey, authorization: `Bearer ${data.session.access_token}` },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new CommandError(body?.error?.code ?? "radio_error", body?.error?.message);
    return body;
  }
}

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;
export const backend: Backend = url && key ? new SupabaseBackend(url, key) : new DemoBackend();

export type { BookingStatusView };

function demoProblem(docs: DriverDoc[], today: string) {
  const need: [DriverDoc["owner"], DocKind][] = [["driver", "license"], ["driver", "professional_license"], ["vehicle", "insurance"], ["vehicle", "permit"], ["vehicle", "vtv"]];
  for (const [o, k] of need) if (!docs.some((d) => d.owner === o && d.kind === k)) return `documents_missing:${k}`;
  const ex = docs.find((d) => d.expiresOn < today && d.kind !== "other");
  return ex ? `documents_expired:${ex.kind}` : null;
}

function demoOps() {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());
  const st = (e: string): DocStatus => (e < today ? "expired" : e < addDaysLocal(today, 30) ? "expiring" : "ok");
  const full = (i: number, soon?: string): DriverDoc[] => (["license", "professional_license", "insurance", "vtv", "permit"] as DocKind[]).map((k, j) => {
    const e = soon && j === 2 ? soon : addDaysLocal(today, 200 + i * 30 + j * 10);
    return { id: `d${i}${j}`, owner: j < 2 ? "driver" : "vehicle", kind: k, number: null, expiresOn: e, note: null, status: st(e) };
  });
  const drivers: Compliance["drivers"] = DEMO_DRIVERS.slice(0, 6).map((d, i) => {
    const v = DEMO_VEHICLES.find((x) => x.id === d.vehicleId) ?? null;
    const documents = i === 1 ? full(i, addDaysLocal(today, 12)) : i === 3 ? full(i).filter((x) => x.kind !== "vtv") : i === 4 ? full(i, addDaysLocal(today, -3)) : full(i);
    return { id: d.id, fullName: d.fullName, active: true, vehicle: v ? { id: v.id, plate: v.plate, description: v.description ?? null } : null,
      problem: demoProblem(documents, today), documents };
  });
  const t = (e: number, c: number, n: number): MoneyTotal[] => [{ currency: "ARS", earningsMinor: e, cashMinor: c, netMinor: e - c, trips: n }];
  const finance: FinanceRow[] = drivers.map((d, i) => ({ driverId: d.id, fullName: d.fullName,
    totals: i % 3 === 2 ? [] : t(4200000 + i * 900000, i % 2 ? 6500000 : 1800000, 3 + i), lastSettlement: null }));
  const now = Date.now();
  const lines: StatementLine[] = [
    { at: new Date(now - 4 * 86400_000).toISOString(), kind: "trip", reference: "STT-DEM101", earningMinor: 1800000, cashMinor: 0, currency: "ARS", note: "" },
    { at: new Date(now - 3 * 86400_000).toISOString(), kind: "trip", reference: "STT-DEM102", earningMinor: 1400000, cashMinor: 0, currency: "ARS", note: "" },
    { at: new Date(now - 3 * 86400_000 + 60_000).toISOString(), kind: "cash", reference: "STT-DEM102", earningMinor: 0, cashMinor: 1800000, currency: "ARS", note: "" },
    { at: new Date(now - 86400_000).toISOString(), kind: "trip", reference: "STT-DEM103", earningMinor: 1000000, cashMinor: 0, currency: "ARS", note: "" },
  ];
  return { compliance: { enforce: false, warnDays: 30, today, drivers } as Compliance, finance, lines };
}

export interface PaymentMode { testMode: boolean; mercadoPagoReady: boolean; mpEnvironment?: "live" | "test" }
