import { eligibilityReasons, orderedClasses } from "./capacity.ts";
import { matchFare } from "./fare.ts";
import { cityOfAirport, cityOfZone } from "./airports.ts";
import { isValidLatLng, pointInZone, zoneFor, zonesContaining } from "./geo.ts";
import {
  addDaysLocal, addMinutes, isValidLocalDate, isValidLocalTime, localToUtc, utcToLocalDate, utcToLocalTime,
} from "./time.ts";
import type {
  FareRule, FieldError, JourneyInput, NormalizedJourney, OperatorConfig, Place, QuoteComputation, VehicleOption,
} from "./types.ts";

/** Booking reason when an arriving passenger had no flight number: booked anyway, number to follow. */
export const FLIGHT_PENDING = "flight_pending";

export const FLIGHT_RE = /^[A-Z0-9]{2}[A-Z]?[0-9]{1,4}[A-Z]?$/;

/** "ar 1303" / "AR-1303" → "AR1303". */
export function normalizeFlight(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]+/g, "");
}

export interface QuoteOptions {
  now: Date;
  /** Staff may record an airport pickup without a flight (requires a reason at booking time). */
  allowMissingFlight?: boolean;
}

const int = (v: unknown) => typeof v === "number" && Number.isInteger(v);

/**
 * Validate a journey request against operator configuration and compute the server-side fare.
 * Pure function: same input + config + clock → same result.
 */
export function computeQuote(input: JourneyInput, cfg: OperatorConfig, opts: QuoteOptions): QuoteComputation {
  if (input.direction === "city") return computeCityQuote(input, cfg, opts);
  const errors: FieldError[] = [];
  const pol = cfg.policy.config;
  const tz = cfg.timezone;

  // --- shape ---------------------------------------------------------------
  if (input.direction !== "from_airport" && input.direction !== "to_airport") errors.push({ field: "direction", code: "invalid" });
  const airport = cfg.airports.find((a) => a.active && a.iata === String(input.airport ?? "").toUpperCase());
  if (!airport) errors.push({ field: "airport", code: "unsupported_airport" });
  const zone = cfg.zones.find((z) => z.active && z.code === input.zoneCode);
  if (!zone) errors.push({ field: "zoneCode", code: "outside_service_area" });
  // An airport only serves the zones of its own city (no Mendoza address priced from Ezeiza).
  else if (airport && cityOfZone(zone) !== cityOfAirport(airport)) errors.push({ field: "zoneCode", code: "zone_not_served_from_airport" });

  const text = String(input.place?.text ?? "").trim();
  if (text.length < 3) errors.push({ field: "place.text", code: "required" });
  if (text.length > 300) errors.push({ field: "place.text", code: "too_long" });

  for (const [f, max] of [["passengers", 60], ["largeBags", 60], ["carryOn", 60]] as const) {
    const v = input[f];
    if (!int(v) || v < (f === "passengers" ? 1 : 0) || v > max) errors.push({ field: f, code: "invalid_count" });
  }

  if (!isValidLocalDate(input.date)) errors.push({ field: "date", code: "invalid_date" });
  if (!isValidLocalTime(input.time)) errors.push({ field: "time", code: "invalid_time" });

  let flight: string | null = null;
  if (input.flightDesignator) {
    flight = normalizeFlight(input.flightDesignator);
    if (!FLIGHT_RE.test(flight)) errors.push({ field: "flightDesignator", code: "invalid_flight" });
  }
  // No flight number: still priced from the landing time the passenger gave (2 Dec: "if the passenger doesn't know
  // the flight number, the system moves forward"). The booking is marked flight_pending and the number can follow.

  // --- optional coordinates must agree with the chosen zone --------------------
  let verified = false;
  const lat = input.place?.lat ?? null;
  const lng = input.place?.lng ?? null;
  if (lat !== null || lng !== null) {
    if (!isValidLatLng(lat, lng)) {
      errors.push({ field: "place.coordinates", code: "invalid_coordinates" });
    } else if (zone) {
      // Inside the zone, or just past its edge with no other zone closer (same rule as zoneFor).
      if (pointInZone(lng as number, lat, zone) || zoneFor(lng as number, lat, cfg.zones)?.id === zone.id) {
        verified = true;
      } else {
        const actual = zonesContaining(lng as number, lat, cfg.zones);
        errors.push({ field: "place.coordinates", code: actual.length ? "location_zone_mismatch" : "outside_service_area" });
      }
    }
  }

  if (errors.length || !airport || !zone) return { kind: "invalid", errors };

  // --- timeline --------------------------------------------------------------
  let pickupAt: Date;
  let flightInfo: NormalizedJourney["flight"] = null;
  if (input.direction === "from_airport") {
    const arrival = localToUtc(input.date, input.time, tz);
    let buffer = pol.arrival_buffer_minutes[airport.iata] ?? airport.arrivalBufferMin ?? 45;
    // A pickup time the passenger asked for wins over the usual wait, if it is after the landing (same day, or the
    // next one for a landing just before midnight) and within 6 hours of it.
    if (input.pickupTime && isValidLocalTime(input.pickupTime)) {
      for (const day of [input.date, addDaysLocal(input.date, 1)]) {
        const asked = localToUtc(day, input.pickupTime, tz);
        const mins = Math.round((asked.getTime() - arrival.getTime()) / 60000);
        if (mins >= 0 && mins <= 360) { buffer = mins; break; }
      }
    }
    pickupAt = addMinutes(arrival, buffer);
    if (flight) {
      flightInfo = {
        designator: flight, localArrivalDate: input.date, scheduledArrivalAt: arrival.toISOString(),
        scheduledArrivalLocal: input.time, bufferMinutes: buffer,
      };
    }
  } else {
    pickupAt = localToUtc(input.date, input.time, tz);
  }

  const earliest = addMinutes(opts.now, pol.lead_time_minutes);
  if (pickupAt < earliest) errors.push({ field: "time", code: pickupAt < opts.now ? "in_past" : "inside_lead_time" });
  const latestDate = addDaysLocal(utcToLocalDate(opts.now, tz), pol.max_advance_days);
  if (input.date > latestDate) errors.push({ field: "date", code: "too_far_ahead" });
  if (errors.length) return { kind: "invalid", errors };

  const cityPlace: Place = {
    label: text, originalText: String(input.place.text), lat, lng, verified, zoneCode: zone.code, kind: "address",
  };
  const airportPlace: Place = {
    label: `${airport.name} (${airport.iata})`, originalText: airport.iata, lat: airport.lat, lng: airport.lng,
    verified: true, zoneCode: null, kind: "airport",
  };

  const journey: NormalizedJourney = {
    direction: input.direction,
    airportIata: airport.iata,
    airportId: airport.id,
    zoneId: zone.id,
    zoneCode: zone.code,
    pickup: input.direction === "from_airport" ? airportPlace : cityPlace,
    dropoff: input.direction === "from_airport" ? cityPlace : airportPlace,
    pickupAt: pickupAt.toISOString(),
    pickupLocalDate: utcToLocalDate(pickupAt, tz),
    pickupLocalTime: utcToLocalTime(pickupAt, tz),
    flight: flightInfo,
    passengers: input.passengers,
    largeBags: input.largeBags,
    carryOn: input.carryOn,
    locale: input.locale === "en" ? "en" : "es-AR",
  };

  // --- vehicle eligibility & price per class ---------------------------------
  const load = { passengers: input.passengers, largeBags: input.largeBags, carryOn: input.carryOn };
  const options: VehicleOption[] = orderedClasses(cfg.vehicleClasses).map((vc) => {
    const reasons = eligibilityReasons(vc, load);
    const match = matchFare(cfg.fareRules, {
      direction: input.direction, airportId: airport.id, zoneId: zone.id, vehicleClass: vc.code,
      pickupLocalDate: journey.pickupLocalDate,
    });
    return {
      code: vc.code,
      eligible: reasons.length === 0,
      reasons,
      amountMinor: match.ok ? match.fare.totalMinor : null,
      currency: match.ok ? match.fare.currency : null,
    };
  });

  let chosen: string | null = null;
  if (input.vehicleClass) {
    const opt = options.find((o) => o.code === input.vehicleClass);
    if (!opt) return { kind: "invalid", errors: [{ field: "vehicleClass", code: "unknown_vehicle_class" }], options };
    if (!opt.eligible) return { kind: "invalid", errors: [{ field: "vehicleClass", code: "vehicle_not_eligible" }], options };
    chosen = opt.code;
  } else {
    // Smallest eligible class that has a price; else smallest eligible class (manual quote).
    chosen = options.find((o) => o.eligible && o.amountMinor !== null)?.code
      ?? options.find((o) => o.eligible)?.code ?? null;
  }

  if (!chosen) return { kind: "manual", journey, vehicleClass: null, reasons: ["no_vehicle_fits"], options };

  const match = matchFare(cfg.fareRules, {
    direction: input.direction, airportId: airport.id, zoneId: zone.id, vehicleClass: chosen,
    pickupLocalDate: journey.pickupLocalDate,
  });
  if (!match.ok) return { kind: "manual", journey, vehicleClass: chosen, reasons: [match.reason], options };

  return { kind: "priced", journey, vehicleClass: chosen, fare: match.fare, options };
}

// ------------------------------------------------------------------------------------------ city trips
/** City trips are stored against this place in the airports table (never offered as an airport). */
/** Roads are longer than the straight line: Buenos Aires averages about 1.35×. */
export const CITY_ROAD_FACTOR = 1.35;
export const CITY_IATA = "CIU";
/** Trips end within this distance of the city centre (Obelisco). */
const CITY_CENTRE = { lat: -34.6037, lng: -58.3816 };
const CITY_MAX_KM_FROM_CENTRE = 60;
const CITY_MAX_TRIP_KM = 120;

export function kmBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const r = (x: number) => (x * Math.PI) / 180, R = 6371;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Price of a city trip for one vehicle class: flagfall + per-km × road km, never below the minimum, plus taxes. */
export function cityFare(rule: FareRule, km: number): number {
  const ride = rule.amountMinor + Math.round((rule.perKmMinor ?? 0) * km);
  return Math.max(ride, rule.minTotalMinor ?? 0) + rule.taxesMinor;
}

/**
 * A ride between two addresses in the city (not an airport): priced by the road distance the caller found on the
 * map (input.distanceKm). Without a distance (address not found) it's a manual quote: the team prices it.
 */
function computeCityQuote(input: JourneyInput, cfg: OperatorConfig, opts: QuoteOptions): QuoteComputation {
  const errors: FieldError[] = [];
  const pol = cfg.policy.config, tz = cfg.timezone;
  const city = cfg.airports.find((a) => a.iata === CITY_IATA);
  if (!city) errors.push({ field: "direction", code: "city_trips_off" });
  const from = String(input.place?.text ?? "").trim(), to = String(input.dropoff?.text ?? "").trim();
  if (from.length < 3) errors.push({ field: "place.text", code: "required" });
  if (to.length < 3) errors.push({ field: "dropoff.text", code: "required" });
  if (from.length > 300) errors.push({ field: "place.text", code: "too_long" });
  if (to.length > 300) errors.push({ field: "dropoff.text", code: "too_long" });
  for (const [f, max] of [["passengers", 60], ["largeBags", 60], ["carryOn", 60]] as const) {
    const v = input[f];
    if (!int(v) || v < (f === "passengers" ? 1 : 0) || v > max) errors.push({ field: f, code: "invalid_count" });
  }
  if (!isValidLocalDate(input.date)) errors.push({ field: "date", code: "invalid_date" });
  if (!isValidLocalTime(input.time)) errors.push({ field: "time", code: "invalid_time" });

  const pt = (p: JourneyInput["place"] | null | undefined) =>
    p && isValidLatLng(p.lat ?? null, p.lng ?? null) ? { lat: p.lat as number, lng: p.lng as number } : null;
  const a = pt(input.place), b = pt(input.dropoff);
  for (const [field, p] of [["place.coordinates", a], ["dropoff.coordinates", b]] as const) {
    if (p && kmBetween(p, CITY_CENTRE) > CITY_MAX_KM_FROM_CENTRE) errors.push({ field, code: "outside_service_area" });
  }
  // Road distance from the map when there is one; else both points known (shared location, staff pin): straight line × 1.35.
  const raw = typeof input.distanceKm === "number" && input.distanceKm > 0 ? input.distanceKm
    : input.distanceKm !== null && a && b ? kmBetween(a, b) * CITY_ROAD_FACTOR : null;
  const km = raw !== null ? Math.round(raw * 10) / 10 : null;
  if (km !== null && km > CITY_MAX_TRIP_KM) errors.push({ field: "dropoff.text", code: "outside_service_area" });
  if (errors.length || !city) return { kind: "invalid", errors };

  const pickupAt = localToUtc(input.date, input.time, tz);
  if (pickupAt < addMinutes(opts.now, pol.lead_time_minutes)) {
    errors.push({ field: "time", code: pickupAt < opts.now ? "in_past" : "inside_lead_time" });
  }
  if (input.date > addDaysLocal(utcToLocalDate(opts.now, tz), pol.max_advance_days)) errors.push({ field: "date", code: "too_far_ahead" });
  if (errors.length) return { kind: "invalid", errors };

  const zone = (input.zoneCode ? cfg.zones.find((z) => z.active && z.code === input.zoneCode) : undefined)
    ?? (a ? zoneFor(a.lng, a.lat, cfg.zones, 3) : undefined);
  const place = (p: JourneyInput["place"], at: { lat: number; lng: number } | null, zoneCode: string | null): Place => ({
    label: String(p.text).trim(), originalText: String(p.text), lat: at?.lat ?? null, lng: at?.lng ?? null,
    verified: !!at, zoneCode, kind: "address",
  });
  const journey: NormalizedJourney = {
    direction: "city", airportIata: city.iata, airportId: city.id, zoneId: zone?.id ?? null, zoneCode: zone?.code ?? "",
    pickup: place(input.place, a, zone?.code ?? null), dropoff: place(input.dropoff!, b, b ? zoneFor(b.lng, b.lat, cfg.zones, 3)?.code ?? null : null),
    pickupAt: pickupAt.toISOString(), pickupLocalDate: utcToLocalDate(pickupAt, tz), pickupLocalTime: utcToLocalTime(pickupAt, tz),
    flight: null, passengers: input.passengers, largeBags: input.largeBags, carryOn: input.carryOn,
    locale: input.locale === "en" ? "en" : "es-AR", distanceKm: km,
  };

  const load = { passengers: input.passengers, largeBags: input.largeBags, carryOn: input.carryOn };
  const rule = (code: string) => {
    const m = matchFare(cfg.fareRules, { direction: "city", airportId: city.id, zoneId: zone?.id ?? "", vehicleClass: code, pickupLocalDate: journey.pickupLocalDate });
    return m.ok ? m.rule : null;
  };
  const options: VehicleOption[] = orderedClasses(cfg.vehicleClasses).map((vc) => {
    const reasons = eligibilityReasons(vc, load);
    const r = rule(vc.code);
    return { code: vc.code, eligible: reasons.length === 0, reasons,
      amountMinor: r && km !== null ? cityFare(r, km) : null, currency: r && km !== null ? r.currency : null };
  });
  let chosen: string | null;
  if (input.vehicleClass) {
    const opt = options.find((o) => o.code === input.vehicleClass);
    if (!opt) return { kind: "invalid", errors: [{ field: "vehicleClass", code: "unknown_vehicle_class" }], options };
    if (!opt.eligible) return { kind: "invalid", errors: [{ field: "vehicleClass", code: "vehicle_not_eligible" }], options };
    chosen = opt.code;
  } else {
    chosen = options.find((o) => o.eligible && o.amountMinor !== null)?.code ?? options.find((o) => o.eligible)?.code ?? null;
  }
  if (!chosen) return { kind: "manual", journey, vehicleClass: null, reasons: ["no_vehicle_fits"], options };
  if (km === null) return { kind: "manual", journey, vehicleClass: chosen, reasons: ["address_not_on_map"], options };
  const r = rule(chosen);
  if (!r) return { kind: "manual", journey, vehicleClass: chosen, reasons: ["no_fare_rule"], options };
  const total = cityFare(r, km);
  return { kind: "priced", journey, vehicleClass: chosen, options, fare: {
    baseMinor: total - r.taxesMinor, taxesMinor: r.taxesMinor, totalMinor: total, currency: r.currency,
    fareRuleId: r.id, fareRuleVersion: r.version, isDemo: r.isDemo,
    estDurationMin: Math.max(10, Math.round(input.durationMin ?? (km / 22) * 60 + 5)),
  } };
}
