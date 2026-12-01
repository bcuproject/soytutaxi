// Turns outbox jobs (notify.*) into WhatsApp messages. Inside Meta's 24 h service window a normal
// message is sent; outside it only an approved template may be sent (configured per job kind).

import { deriveStatusToken } from "../domain/crypto.ts";
import { formatMoney } from "../domain/fare.ts";
import type { Locale } from "../domain/types.ts";
import { say } from "./copy.ts";
import type { Outbound } from "./meta.ts";

export interface NotificationContext {
  bookingId: string; reference: string; state: string; source: string; direction: "from_airport" | "to_airport" | "city";
  airport: string; zone: string | null; pickupAt: string; flight: string | null; passengers: number; largeBags: number;
  amountMinor: number | null; currency: string | null; idempotencyKey: string; operatorId: string;
  passenger: { name: string; phone: string | null; locale: string | null; lastInboundAt: string | null };
  driver: { id: string; name: string; phone: string | null; verified: boolean; plate: string; vehicle: string; lastInboundAt: string | null } | null;
  offer: { id: string; status: string; expiresAt: string; earningsMinor: number | null; currency: string | null;
           driver: { id: string; name: string; phone: string | null; verified: boolean; lastInboundAt: string | null } } | null;
  /** Airport pickups: what the passenger told us (immigration / baggage / outside + door) and where the driver waits. */
  arrival?: { status: string | null; door: string | null; driverSpot: string | null; meetingPoint: string | null; meetingPointEn: string | null;
              pin?: { lat: number; lng: number; place: string | null } | null } | null;
}

/** Button ids for the passenger's arrival updates (WhatsApp buttons and template quick replies). */
export const ARRIVAL_STEPS = ["immigration", "baggage", "outside"] as const;
export const arrivalButtonId = (bookingId: string, step: (typeof ARRIVAL_STEPS)[number]) => `arr:${bookingId}:${step}`;

/** Template to use outside the 24 h window, keyed by job kind (e.g. "notify.passenger.confirmed"). */
export type TemplateMap = Record<string, { name: string; language: string }>;

export type Composed =
  | { send: true; to: string; message: Outbound; conversationPhone: string }
  | { send: false; reason: string; final: boolean };

const WINDOW_MS = 24 * 3600_000 - 5 * 60_000;   // keep a 5-minute safety margin

export async function composeNotification(
  kind: string, ctx: NotificationContext | null, opts: { now: Date; timezone: string; publicAppUrl: string; statusTokenSecret: string; templates: TemplateMap },
): Promise<Composed> {
  if (!ctx) return { send: false, reason: "booking_not_found", final: true };
  const app = opts.publicAppUrl.replace(/\/$/, "");
  const when = (iso: string, lc: Locale) => {
    const l = lc === "en" ? "en-GB" : "es-AR";
    const d = new Date(iso);
    return `${new Intl.DateTimeFormat(l, { timeZone: opts.timezone, weekday: "short", day: "numeric", month: "short" }).format(d)} · ${
      new Intl.DateTimeFormat(l, { timeZone: opts.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d)}`;
  };
  const time = (iso: string) => new Intl.DateTimeFormat("es-AR", { timeZone: opts.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
  const route = (_lc: Locale) => {
    const place = ctx.zone ?? "";
    return ctx.direction === "from_airport" ? `🛬 ${ctx.airport}${ctx.flight ? ` (${ctx.flight})` : ""} → ${place}` : `🛫 ${place} → ${ctx.airport}`;
  };
  const inWindow = (last: string | null) => !!last && opts.now.getTime() - new Date(last).getTime() < WINDOW_MS;
  const digits = (p: string | null) => (p ?? "").replace(/\D/g, "");

  // Decide recipient + free-form message + template params for each kind.
  let to: string | null = null, lastInbound: string | null = null, locale: Locale = "es-AR";
  let message: Outbound | null = null, params: string[] = [];

  switch (kind) {
    case "notify.passenger.booking_received":
      // WhatsApp bookings already got the reference in the chat; web bookings get e-mail/web status.
      return { send: false, reason: ctx.source === "whatsapp" ? "sent_in_chat" : "not_whatsapp", final: true };
    case "notify.passenger.confirmed":
    case "notify.passenger.cancelled": {
      locale = ctx.passenger.locale === "en" ? "en" : "es-AR";
      to = digits(ctx.passenger.phone); lastInbound = ctx.passenger.lastInboundAt;
      if (kind.endsWith("confirmed")) {
        if (ctx.state !== "confirmed" || !ctx.driver) return { send: false, reason: "state_changed", final: true };
        const token = await deriveStatusToken(opts.statusTokenSecret, ctx.operatorId, ctx.idempotencyKey);
        const url = `${app}/reserva/${ctx.reference}?t=${token}`;
        message = { type: "text", text: say(locale, "nConfirmed", { ref: ctx.reference, route: route(locale), when: when(ctx.pickupAt, locale),
          driver: ctx.driver.name.split(" ")[0], vehicle: ctx.driver.vehicle, plate: ctx.driver.plate, url }) };
        params = [ctx.reference, when(ctx.pickupAt, locale), ctx.driver.name.split(" ")[0], `${ctx.driver.vehicle} ${ctx.driver.plate}`, url];
      } else {
        message = { type: "text", text: say(locale, "nCancelled", { ref: ctx.reference }) };
        params = [ctx.reference];
      }
      break;
    }
    case "notify.passenger.payment_due":
    case "notify.passenger.pickup_changed":
    case "notify.passenger.refund": {
      locale = ctx.passenger.locale === "en" ? "en" : "es-AR";
      to = digits(ctx.passenger.phone); lastInbound = ctx.passenger.lastInboundAt;
      const token = await deriveStatusToken(opts.statusTokenSecret, ctx.operatorId, ctx.idempotencyKey);
      const url = `${app}/reserva/${ctx.reference}?t=${token}`;
      if (kind.endsWith("payment_due")) {
        if (ctx.state !== "held") return { send: false, reason: "state_changed", final: true };
        const price = ctx.amountMinor !== null && ctx.currency ? formatMoney(ctx.amountMinor, ctx.currency, locale) : "";
        // A "Pay now" button that opens the payment page straight away (in the 24 h window; the template carries the link).
        message = { type: "cta", text: say(locale, "nPayDueCta", { ref: ctx.reference, route: route(locale), when: when(ctx.pickupAt, locale), price }),
          button: say(locale, "btnPayNow"), url: `${url}&pagar=1` };
        params = [ctx.reference, when(ctx.pickupAt, locale), price, url];
      } else if (kind.endsWith("pickup_changed")) {
        if (ctx.state === "cancelled" || ctx.state === "closed") return { send: false, reason: "state_changed", final: true };
        message = { type: "text", text: say(locale, "nPickupChanged", { ref: ctx.reference, when: when(ctx.pickupAt, locale), url }) };
        params = [ctx.reference, when(ctx.pickupAt, locale), url];
      } else {
        message = { type: "text", text: say(locale, "nRefund", { ref: ctx.reference }) };
        params = [ctx.reference];
      }
      break;
    }
    case "notify.passenger.on_the_way":
    case "notify.passenger.arrived": {
      locale = ctx.passenger.locale === "en" ? "en" : "es-AR";
      to = digits(ctx.passenger.phone); lastInbound = ctx.passenger.lastInboundAt;
      if (ctx.state !== "confirmed" || !ctx.driver) return { send: false, reason: "state_changed", final: true };
      const token = await deriveStatusToken(opts.statusTokenSecret, ctx.operatorId, ctx.idempotencyKey);
      const url = `${app}/reserva/${ctx.reference}?t=${token}`;
      const first = ctx.driver.name.split(" ")[0];
      const car = `${ctx.driver.vehicle} · ${ctx.driver.plate}`;
      message = { type: "text", text: say(locale, kind.endsWith("on_the_way") ? "nOnTheWay" : "nArrived", { ref: ctx.reference, driver: first, car, url }) };
      params = [first, car, url];
      break;
    }
    case "notify.passenger.landed":
    case "notify.passenger.driver_spot": {
      locale = ctx.passenger.locale === "en" ? "en" : "es-AR";
      to = digits(ctx.passenger.phone); lastInbound = ctx.passenger.lastInboundAt;
      if (ctx.state !== "confirmed" || !ctx.driver) return { send: false, reason: "state_changed", final: true };
      const token = await deriveStatusToken(opts.statusTokenSecret, ctx.operatorId, ctx.idempotencyKey);
      const url = `${app}/reserva/${ctx.reference}?t=${token}`;
      const first = ctx.driver.name.split(" ")[0];
      const car = `${ctx.driver.vehicle} · ${ctx.driver.plate}`;
      if (kind.endsWith("landed")) {
        if (ctx.arrival?.status && ctx.arrival.status !== "landed") return { send: false, reason: "already_updated", final: true };
        const meet = (locale === "en" ? ctx.arrival?.meetingPointEn : ctx.arrival?.meetingPoint) ?? "";
        message = { type: "buttons", text: say(locale, "nLanded", { ref: ctx.reference, driver: first, car, meet, url }),
          buttons: ARRIVAL_STEPS.map((st) => ({ id: arrivalButtonId(ctx.bookingId, st), title: say(locale, `arr_${st}` as const) })) };
        params = [first, car];
      } else {
        const spot = ctx.arrival?.driverSpot;
        if (!spot) return { send: false, reason: "no_spot", final: true };
        message = { type: "text", text: say(locale, "nDriverSpot", { ref: ctx.reference, driver: first, car, spot, url }) };
        params = [first, spot, url];
      }
      break;
    }
    case "notify.driver.arrival": {
      const d = ctx.driver;
      if (!d) return { send: false, reason: "no_driver", final: true };
      if (!d.verified) return { send: false, reason: "driver_whatsapp_unverified", final: true };
      const st = ctx.arrival?.status;
      if (!st) return { send: false, reason: "no_update", final: true };
      to = digits(d.phone); lastInbound = d.lastInboundAt;
      const who = ctx.passenger.name.split(" ")[0] || "El pasajero";
      const news = say("es-AR", `nArr_${st}` as "nArr_immigration", { name: who, door: ctx.arrival?.door ?? "" })
        + (st === "outside" && ctx.arrival?.door ? say("es-AR", "nArrDoor", { door: ctx.arrival.door }) : "");
      message = { type: "cta", text: say("es-AR", "nDriverArrival", { ref: ctx.reference, news }), button: "Abrir la app", url: `${app}/chofer` };
      params = [ctx.reference, news];
      break;
    }
    case "notify.passenger.reminder":
    case "notify.passenger.rating": {
      locale = ctx.passenger.locale === "en" ? "en" : "es-AR";
      to = digits(ctx.passenger.phone); lastInbound = ctx.passenger.lastInboundAt;
      if (kind.endsWith("reminder")) {
        if (ctx.state !== "confirmed") return { send: false, reason: "state_changed", final: true };
        const token = await deriveStatusToken(opts.statusTokenSecret, ctx.operatorId, ctx.idempotencyKey);
        const url = `${app}/reserva/${ctx.reference}?t=${token}`;
        const driver = ctx.driver ? say(locale, "nReminderDriver", { driver: ctx.driver.name.split(" ")[0], vehicle: ctx.driver.vehicle, plate: ctx.driver.plate }) : "";
        message = { type: "text", text: say(locale, "nReminder", { ref: ctx.reference, route: route(locale), when: when(ctx.pickupAt, locale), driver, url }) };
        params = [ctx.reference, when(ctx.pickupAt, locale), url];
      } else {
        if (ctx.state !== "closed") return { send: false, reason: "state_changed", final: true };
        message = { type: "list", text: say(locale, "nRating", { ref: ctx.reference }), button: say(locale, "rateButton"),
          rows: ([5, 4, 3, 2, 1] as const).map((n) => ({ id: `rate:${ctx.bookingId}:${n}`, title: say(locale, `rate_${n}`) })) };
        params = [ctx.reference];
      }
      break;
    }
    case "notify.driver.pickup_changed": {
      const d = ctx.driver;
      if (!d) return { send: false, reason: "no_driver", final: true };
      if (!d.verified) return { send: false, reason: "driver_whatsapp_unverified", final: true };
      to = digits(d.phone); lastInbound = d.lastInboundAt;
      message = { type: "text", text: say(locale, "nDriverPickupChanged", { ref: ctx.reference, when: when(ctx.pickupAt, locale), flight: ctx.flight ?? "" }) };
      params = [ctx.reference, when(ctx.pickupAt, locale)];
      break;
    }
    case "notify.driver.offer": {
      const o = ctx.offer;
      if (!o) return { send: false, reason: "offer_not_found", final: true };
      if (o.status !== "open" || new Date(o.expiresAt) <= opts.now) return { send: false, reason: "offer_closed", final: true };
      if (!o.driver.verified) return { send: false, reason: "driver_whatsapp_unverified", final: true };
      to = digits(o.driver.phone); lastInbound = o.driver.lastInboundAt;
      const earn = o.earningsMinor !== null && o.currency ? formatMoney(o.earningsMinor, o.currency, locale) : "—";
      message = { type: "buttons", text: say(locale, "nOffer", { ref: ctx.reference, route: route(locale), when: when(ctx.pickupAt, locale),
          pax: ctx.passengers, bags: ctx.largeBags, earn, expires: time(o.expiresAt) }),
        buttons: [{ id: `offer:${o.id}:a`, title: say(locale, "btnAccept") }, { id: `offer:${o.id}:d`, title: say(locale, "btnDecline") }] };
      params = [ctx.reference, when(ctx.pickupAt, locale), earn];
      break;
    }
    case "notify.driver.passenger_pin": {
      const d = ctx.driver, pin = ctx.arrival?.pin;
      if (!d) return { send: false, reason: "no_driver", final: true };
      if (!pin) return { send: false, reason: "no_pin", final: true };
      if (!d.verified) return { send: false, reason: "driver_whatsapp_unverified", final: true };
      to = digits(d.phone); lastInbound = d.lastInboundAt;
      const who = ctx.passenger.name.split(" ")[0] || "El pasajero";
      const ll = { lat: pin.lat.toFixed(6), lng: pin.lng.toFixed(6) };
      message = { type: "text", text: say("es-AR", "nDriverPin", { ref: ctx.reference, name: who, place: pin.place ? `: ${pin.place}` : "", ...ll }) };
      params = [ctx.reference, `${who}${pin.place ? ` · ${pin.place}` : ""}`, `https://www.google.com/maps/search/?api=1&query=${ll.lat},${ll.lng}`];
      break;
    }
    case "notify.driver.assigned":
    case "notify.driver.released": {
      const d = ctx.driver;
      if (!d) return { send: false, reason: "no_driver", final: true };
      if (!d.verified) return { send: false, reason: "driver_whatsapp_unverified", final: true };
      to = digits(d.phone); lastInbound = d.lastInboundAt;
      // No link in the chat: the driver already has the app (owner's request, 1 Dec).
      message = kind.endsWith("assigned")
        ? { type: "text", text: say(locale, "nAssigned", { ref: ctx.reference, route: route(locale), when: when(ctx.pickupAt, locale) }) }
        : { type: "text", text: say(locale, "nReleased", { ref: ctx.reference }) };
      params = [ctx.reference, when(ctx.pickupAt, locale)];
      break;
    }
    default:
      return { send: false, reason: "unknown_kind", final: true };
  }

  if (!to || to.length < 6) return { send: false, reason: "no_phone", final: true };
  if (inWindow(lastInbound)) return { send: true, to, message: message!, conversationPhone: `+${to}` };
  const tpl = opts.templates[kind];
  if (!tpl) return { send: false, reason: "no_template", final: true };
  const m: Outbound = { type: "template", name: tpl.name, language: tpl.language, params,
    ...(kind === "notify.driver.offer" && ctx.offer ? { buttonPayloads: [`offer:${ctx.offer.id}:a`, `offer:${ctx.offer.id}:d`] } : {}),
    ...(kind === "notify.passenger.landed" ? { buttonPayloads: ARRIVAL_STEPS.map((st) => arrivalButtonId(ctx.bookingId, st)) } : {}) };
  return { send: true, to, message: m, conversationPhone: `+${to}` };
}

/** Plain-text jobs (staff alerts, stalled-chat nudges): payload {phone, text}. Staff alerts outside the 24 h window
 *  use the "notify.staff.alert" template (one parameter: the alert on one line); a nudge only goes inside the window,
 *  and not if the passenger has written again in the last 30 minutes. */
export function composeTextJob(
  kind: string, payload: Record<string, unknown>, lastInboundAt: string | null, opts: { now: Date; templates: TemplateMap },
): Composed {
  const to = String(payload.phone ?? "").replace(/\D/g, "");
  const text = String(payload.text ?? "").trim();
  if (to.length < 6) return { send: false, reason: "no_phone", final: true };
  if (!text) return { send: false, reason: "no_text", final: true };
  const age = lastInboundAt ? opts.now.getTime() - new Date(lastInboundAt).getTime() : Infinity;
  const inWindow = age < WINDOW_MS;
  if (kind === "notify.passenger.nudge") {
    if (!inWindow) return { send: false, reason: "window_closed", final: true };
    if (age < 30 * 60_000) return { send: false, reason: "passenger_active", final: true };
    return { send: true, to, message: { type: "text", text }, conversationPhone: `+${to}` };
  }
  if (kind !== "notify.staff.alert") return { send: false, reason: "unknown_kind", final: true };
  if (inWindow) return { send: true, to, message: { type: "text", text }, conversationPhone: `+${to}` };
  const tpl = opts.templates[kind];
  if (!tpl) return { send: false, reason: "no_template", final: true };
  const line = text.replace(/\s*\n+\s*/g, " · ").replace(/\s{2,}/g, " ").slice(0, 900);
  return { send: true, to, message: { type: "template", name: tpl.name, language: tpl.language, params: [line] }, conversationPhone: `+${to}` };
}
