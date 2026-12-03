// supabase/functions/_shared/domain/capacity.ts
var LARGE_BAG_UNITS = 2;
var CARRY_ON_UNITS = 1;
function eligibilityReasons(vc, load) {
  const reasons = [];
  if (!vc.active) reasons.push("class_inactive");
  if (load.passengers > vc.maxPassengers) reasons.push("too_many_passengers");
  if (load.largeBags > vc.maxLargeBags) reasons.push("too_many_large_bags");
  if (load.carryOn > vc.maxCarryOn) reasons.push("too_many_carry_on");
  if (vc.maxBagUnits !== null) {
    const units = load.largeBags * LARGE_BAG_UNITS + load.carryOn * CARRY_ON_UNITS;
    if (units > vc.maxBagUnits) reasons.push("combined_baggage_exceeded");
  }
  return reasons;
}
function orderedClasses(classes) {
  return [...classes].filter((c) => c.active).sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code));
}

// supabase/functions/_shared/domain/fare.ts
function effectiveOn(rule, date) {
  return rule.effectiveFrom <= date && (rule.effectiveTo === null || date < rule.effectiveTo);
}
function matchFare(rules, q) {
  const candidates = rules.filter(
    (r) => r.active && r.direction === q.direction && r.airportId === q.airportId && r.vehicleClass === q.vehicleClass && (r.zoneId === null || r.zoneId === q.zoneId) && effectiveOn(r, q.pickupLocalDate)
  );
  if (candidates.length === 0) return { ok: false, reason: "no_fare_rule", candidates: [] };
  const specificity = (r) => r.zoneId === null ? 1 : 0;
  candidates.sort((a, b) => a.rank - b.rank || specificity(a) - specificity(b) || a.id.localeCompare(b.id));
  const [best, second] = candidates;
  if (second && second.rank === best.rank && specificity(second) === specificity(best)) {
    return { ok: false, reason: "ambiguous_fare_rules", candidates: candidates.map((c) => c.id) };
  }
  return {
    ok: true,
    rule: best,
    fare: {
      baseMinor: best.amountMinor,
      taxesMinor: best.taxesMinor,
      totalMinor: best.amountMinor + best.taxesMinor,
      currency: best.currency,
      fareRuleId: best.id,
      fareRuleVersion: best.version,
      estDurationMin: best.estDurationMin,
      isDemo: best.isDemo
    }
  };
}

// supabase/functions/_shared/domain/airports.ts
var DEFAULT_CITY = "Buenos Aires";
var CITY_PLACE_IATA = "CIU";
var cityOfAirport = (a) => a?.city || DEFAULT_CITY;
var cityOfZone = (z) => z?.city || DEFAULT_CITY;
var order = (a) => a.sortOrder ?? (a.iata === "EZE" ? 10 : a.iata === "AEP" ? 20 : 100);
function offeredAirports(cfg) {
  return cfg.airports.filter((a) => a.active && a.iata !== CITY_PLACE_IATA).sort((a, b) => order(a) - order(b) || a.iata.localeCompare(b.iata));
}
function airportByIata(cfg, iata) {
  const code = String(iata ?? "").toUpperCase();
  return code ? cfg.airports.find((a) => a.iata === code) : void 0;
}
function zonesForAirport(cfg, iata) {
  const active = cfg.zones.filter((z) => z.active);
  const airport = airportByIata(cfg, iata);
  if (!airport) return active;
  const city = cityOfAirport(airport);
  return active.filter((z) => cityOfZone(z) === city);
}
function mostlyInternational(a) {
  return a.mostlyInternational ?? a.iata === "EZE";
}
function arrivalBuffers(cfg, policy) {
  const out = {};
  for (const a of cfg.airports) if (a.arrivalBufferMin != null) out[a.iata] = a.arrivalBufferMin;
  return { ...out, ...policy };
}

// supabase/functions/_shared/domain/geo.ts
function pointInRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersects = yi > lat !== yj > lat && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}
function pointInZone(lng, lat, zone) {
  return zone.polygon.length > 0 && pointInRing(lng, lat, zone.polygon[0]);
}
function zonesContaining(lng, lat, zones) {
  return zones.filter((z) => z.active && pointInZone(lng, lat, z));
}
function kmToZone(lng, lat, zone) {
  if (pointInZone(lng, lat, zone)) return 0;
  const ring = zone.polygon[0] ?? [];
  const kx = 111.32 * Math.cos(lat * Math.PI / 180), ky = 110.57;
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const ax = (ring[j][0] - lng) * kx, ay = (ring[j][1] - lat) * ky, bx = (ring[i][0] - lng) * kx, by = (ring[i][1] - lat) * ky;
    const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}
function zoneFor(lng, lat, zones, maxKm = 1.5) {
  const inside = zonesContaining(lng, lat, zones)[0];
  if (inside) return inside;
  let best, bestKm = Infinity;
  for (const z of zones) {
    if (!z.active || !z.polygon.length) continue;
    const km = kmToZone(lng, lat, z);
    if (km < bestKm) {
      bestKm = km;
      best = z;
    }
  }
  return bestKm <= maxKm ? best : void 0;
}
function isValidLatLng(lat, lng) {
  return typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

// supabase/functions/_shared/domain/time.ts
var OPERATOR_TZ = "America/Argentina/Buenos_Aires";
var DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
var TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
function isValidLocalDate(s) {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
function isValidLocalTime(s) {
  return TIME_RE.test(s);
}
var fmtCache = /* @__PURE__ */ new Map();
function fmt(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short"
    });
    fmtCache.set(tz, f);
  }
  return f;
}
var WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function zonedParts(instant, tz = OPERATOR_TZ) {
  const out = {};
  for (const p of fmt(tz).formatToParts(instant)) out[p.type] = p.value;
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: WD[out.weekday]
  };
}
function offsetMs(instant, tz) {
  const p = zonedParts(instant, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant.getTime() / 1e3) * 1e3;
}
function localToUtc(date, time, tz = OPERATOR_TZ) {
  if (!isValidLocalDate(date) || !isValidLocalTime(time)) throw new Error(`invalid local date/time ${date} ${time}`);
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let guess = wall - offsetMs(new Date(wall), tz);
  guess = wall - offsetMs(new Date(guess), tz);
  return new Date(guess);
}
function utcToLocalDate(instant, tz = OPERATOR_TZ) {
  const p = zonedParts(instant, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}
function utcToLocalTime(instant, tz = OPERATOR_TZ) {
  const p = zonedParts(instant, tz);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}
function addMinutes(d, minutes) {
  return new Date(d.getTime() + minutes * 6e4);
}
function addDaysLocal(date, days) {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

// supabase/functions/_shared/domain/quote.ts
var FLIGHT_RE = /^[A-Z0-9]{2}[A-Z]?[0-9]{1,4}[A-Z]?$/;
function normalizeFlight(raw) {
  return raw.toUpperCase().replace(/[\s-]+/g, "");
}
var int = (v) => typeof v === "number" && Number.isInteger(v);
function computeQuote(input, cfg, opts) {
  if (input.direction === "city") return computeCityQuote(input, cfg, opts);
  const errors = [];
  const pol = cfg.policy.config;
  const tz = cfg.timezone;
  if (input.direction !== "from_airport" && input.direction !== "to_airport") errors.push({ field: "direction", code: "invalid" });
  const airport = cfg.airports.find((a) => a.active && a.iata === String(input.airport ?? "").toUpperCase());
  if (!airport) errors.push({ field: "airport", code: "unsupported_airport" });
  const zone = cfg.zones.find((z) => z.active && z.code === input.zoneCode);
  if (!zone) errors.push({ field: "zoneCode", code: "outside_service_area" });
  else if (airport && cityOfZone(zone) !== cityOfAirport(airport)) errors.push({ field: "zoneCode", code: "zone_not_served_from_airport" });
  const text = String(input.place?.text ?? "").trim();
  if (text.length < 3) errors.push({ field: "place.text", code: "required" });
  if (text.length > 300) errors.push({ field: "place.text", code: "too_long" });
  for (const [f, max] of [["passengers", 60], ["largeBags", 60], ["carryOn", 60]]) {
    const v = input[f];
    if (!int(v) || v < (f === "passengers" ? 1 : 0) || v > max) errors.push({ field: f, code: "invalid_count" });
  }
  if (!isValidLocalDate(input.date)) errors.push({ field: "date", code: "invalid_date" });
  if (!isValidLocalTime(input.time)) errors.push({ field: "time", code: "invalid_time" });
  let flight = null;
  if (input.flightDesignator) {
    flight = normalizeFlight(input.flightDesignator);
    if (!FLIGHT_RE.test(flight)) errors.push({ field: "flightDesignator", code: "invalid_flight" });
  }
  let verified = false;
  const lat = input.place?.lat ?? null;
  const lng = input.place?.lng ?? null;
  if (lat !== null || lng !== null) {
    if (!isValidLatLng(lat, lng)) {
      errors.push({ field: "place.coordinates", code: "invalid_coordinates" });
    } else if (zone) {
      if (pointInZone(lng, lat, zone) || zoneFor(lng, lat, cfg.zones)?.id === zone.id) {
        verified = true;
      } else {
        const actual = zonesContaining(lng, lat, cfg.zones);
        errors.push({ field: "place.coordinates", code: actual.length ? "location_zone_mismatch" : "outside_service_area" });
      }
    }
  }
  if (errors.length || !airport || !zone) return { kind: "invalid", errors };
  let pickupAt;
  let flightInfo = null;
  if (input.direction === "from_airport") {
    const arrival = localToUtc(input.date, input.time, tz);
    let buffer = pol.arrival_buffer_minutes[airport.iata] ?? airport.arrivalBufferMin ?? 45;
    if (input.pickupTime && isValidLocalTime(input.pickupTime)) {
      for (const day of [input.date, addDaysLocal(input.date, 1)]) {
        const asked = localToUtc(day, input.pickupTime, tz);
        const mins = Math.round((asked.getTime() - arrival.getTime()) / 6e4);
        if (mins >= 0 && mins <= 360) {
          buffer = mins;
          break;
        }
      }
    }
    pickupAt = addMinutes(arrival, buffer);
    if (flight) {
      flightInfo = {
        designator: flight,
        localArrivalDate: input.date,
        scheduledArrivalAt: arrival.toISOString(),
        scheduledArrivalLocal: input.time,
        bufferMinutes: buffer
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
  const cityPlace = {
    label: text,
    originalText: String(input.place.text),
    lat,
    lng,
    verified,
    zoneCode: zone.code,
    kind: "address"
  };
  const airportPlace = {
    label: `${airport.name} (${airport.iata})`,
    originalText: airport.iata,
    lat: airport.lat,
    lng: airport.lng,
    verified: true,
    zoneCode: null,
    kind: "airport"
  };
  const journey = {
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
    locale: input.locale === "en" ? "en" : "es-AR"
  };
  const load = { passengers: input.passengers, largeBags: input.largeBags, carryOn: input.carryOn };
  const options = orderedClasses(cfg.vehicleClasses).map((vc) => {
    const reasons = eligibilityReasons(vc, load);
    const match2 = matchFare(cfg.fareRules, {
      direction: input.direction,
      airportId: airport.id,
      zoneId: zone.id,
      vehicleClass: vc.code,
      pickupLocalDate: journey.pickupLocalDate
    });
    return {
      code: vc.code,
      eligible: reasons.length === 0,
      reasons,
      amountMinor: match2.ok ? match2.fare.totalMinor : null,
      currency: match2.ok ? match2.fare.currency : null
    };
  });
  let chosen = null;
  if (input.vehicleClass) {
    const opt = options.find((o) => o.code === input.vehicleClass);
    if (!opt) return { kind: "invalid", errors: [{ field: "vehicleClass", code: "unknown_vehicle_class" }], options };
    if (!opt.eligible) return { kind: "invalid", errors: [{ field: "vehicleClass", code: "vehicle_not_eligible" }], options };
    chosen = opt.code;
  } else {
    chosen = options.find((o) => o.eligible && o.amountMinor !== null)?.code ?? options.find((o) => o.eligible)?.code ?? null;
  }
  if (!chosen) return { kind: "manual", journey, vehicleClass: null, reasons: ["no_vehicle_fits"], options };
  const match = matchFare(cfg.fareRules, {
    direction: input.direction,
    airportId: airport.id,
    zoneId: zone.id,
    vehicleClass: chosen,
    pickupLocalDate: journey.pickupLocalDate
  });
  if (!match.ok) return { kind: "manual", journey, vehicleClass: chosen, reasons: [match.reason], options };
  return { kind: "priced", journey, vehicleClass: chosen, fare: match.fare, options };
}
var CITY_ROAD_FACTOR = 1.35;
var CITY_IATA = "CIU";
var CITY_CENTRE = { lat: -34.6037, lng: -58.3816 };
var CITY_MAX_KM_FROM_CENTRE = 60;
var CITY_MAX_TRIP_KM = 120;
function kmBetween(a, b) {
  const r = (x) => x * Math.PI / 180, R = 6371;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function cityFare(rule, km) {
  const ride = rule.amountMinor + Math.round((rule.perKmMinor ?? 0) * km);
  return Math.max(ride, rule.minTotalMinor ?? 0) + rule.taxesMinor;
}
function computeCityQuote(input, cfg, opts) {
  const errors = [];
  const pol = cfg.policy.config, tz = cfg.timezone;
  const city = cfg.airports.find((a2) => a2.iata === CITY_IATA);
  if (!city) errors.push({ field: "direction", code: "city_trips_off" });
  const from = String(input.place?.text ?? "").trim(), to = String(input.dropoff?.text ?? "").trim();
  if (from.length < 3) errors.push({ field: "place.text", code: "required" });
  if (to.length < 3) errors.push({ field: "dropoff.text", code: "required" });
  if (from.length > 300) errors.push({ field: "place.text", code: "too_long" });
  if (to.length > 300) errors.push({ field: "dropoff.text", code: "too_long" });
  for (const [f, max] of [["passengers", 60], ["largeBags", 60], ["carryOn", 60]]) {
    const v = input[f];
    if (!int(v) || v < (f === "passengers" ? 1 : 0) || v > max) errors.push({ field: f, code: "invalid_count" });
  }
  if (!isValidLocalDate(input.date)) errors.push({ field: "date", code: "invalid_date" });
  if (!isValidLocalTime(input.time)) errors.push({ field: "time", code: "invalid_time" });
  const pt = (p) => p && isValidLatLng(p.lat ?? null, p.lng ?? null) ? { lat: p.lat, lng: p.lng } : null;
  const a = pt(input.place), b = pt(input.dropoff);
  for (const [field, p] of [["place.coordinates", a], ["dropoff.coordinates", b]]) {
    if (p && kmBetween(p, CITY_CENTRE) > CITY_MAX_KM_FROM_CENTRE) errors.push({ field, code: "outside_service_area" });
  }
  const raw = typeof input.distanceKm === "number" && input.distanceKm > 0 ? input.distanceKm : input.distanceKm !== null && a && b ? kmBetween(a, b) * CITY_ROAD_FACTOR : null;
  const km = raw !== null ? Math.round(raw * 10) / 10 : null;
  if (km !== null && km > CITY_MAX_TRIP_KM) errors.push({ field: "dropoff.text", code: "outside_service_area" });
  if (errors.length || !city) return { kind: "invalid", errors };
  const pickupAt = localToUtc(input.date, input.time, tz);
  if (pickupAt < addMinutes(opts.now, pol.lead_time_minutes)) {
    errors.push({ field: "time", code: pickupAt < opts.now ? "in_past" : "inside_lead_time" });
  }
  if (input.date > addDaysLocal(utcToLocalDate(opts.now, tz), pol.max_advance_days)) errors.push({ field: "date", code: "too_far_ahead" });
  if (errors.length) return { kind: "invalid", errors };
  const zone = (input.zoneCode ? cfg.zones.find((z) => z.active && z.code === input.zoneCode) : void 0) ?? (a ? zoneFor(a.lng, a.lat, cfg.zones, 3) : void 0);
  const place = (p, at, zoneCode) => ({
    label: String(p.text).trim(),
    originalText: String(p.text),
    lat: at?.lat ?? null,
    lng: at?.lng ?? null,
    verified: !!at,
    zoneCode,
    kind: "address"
  });
  const journey = {
    direction: "city",
    airportIata: city.iata,
    airportId: city.id,
    zoneId: zone?.id ?? null,
    zoneCode: zone?.code ?? "",
    pickup: place(input.place, a, zone?.code ?? null),
    dropoff: place(input.dropoff, b, b ? zoneFor(b.lng, b.lat, cfg.zones, 3)?.code ?? null : null),
    pickupAt: pickupAt.toISOString(),
    pickupLocalDate: utcToLocalDate(pickupAt, tz),
    pickupLocalTime: utcToLocalTime(pickupAt, tz),
    flight: null,
    passengers: input.passengers,
    largeBags: input.largeBags,
    carryOn: input.carryOn,
    locale: input.locale === "en" ? "en" : "es-AR",
    distanceKm: km
  };
  const load = { passengers: input.passengers, largeBags: input.largeBags, carryOn: input.carryOn };
  const rule = (code) => {
    const m = matchFare(cfg.fareRules, { direction: "city", airportId: city.id, zoneId: zone?.id ?? "", vehicleClass: code, pickupLocalDate: journey.pickupLocalDate });
    return m.ok ? m.rule : null;
  };
  const options = orderedClasses(cfg.vehicleClasses).map((vc) => {
    const reasons = eligibilityReasons(vc, load);
    const r2 = rule(vc.code);
    return {
      code: vc.code,
      eligible: reasons.length === 0,
      reasons,
      amountMinor: r2 && km !== null ? cityFare(r2, km) : null,
      currency: r2 && km !== null ? r2.currency : null
    };
  });
  let chosen;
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
    baseMinor: total - r.taxesMinor,
    taxesMinor: r.taxesMinor,
    totalMinor: total,
    currency: r.currency,
    fareRuleId: r.id,
    fareRuleVersion: r.version,
    isDemo: r.isDemo,
    estDurationMin: Math.max(10, Math.round(input.durationMin ?? km / 22 * 60 + 5))
  } };
}

// supabase/functions/_shared/geo/areas.ts
var fold = (x) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
var BARRIOS = [
  "agronomia",
  "almagro",
  "balvanera",
  "barracas",
  "belgrano",
  "boedo",
  "caballito",
  "chacarita",
  "coghlan",
  "colegiales",
  "constitucion",
  "flores",
  "floresta",
  "la boca",
  "boca",
  "la paternal",
  "paternal",
  "liniers",
  "mataderos",
  "monte castro",
  "montserrat",
  "monserrat",
  "nueva pompeya",
  "pompeya",
  "nunez",
  "palermo",
  "palermo soho",
  "palermo hollywood",
  "palermo chico",
  "parque avellaneda",
  "parque chacabuco",
  "parque chas",
  "parque patricios",
  "puerto madero",
  "recoleta",
  "retiro",
  "saavedra",
  "san cristobal",
  "san nicolas",
  "san telmo",
  "velez sarsfield",
  "versalles",
  "villa crespo",
  "villa del parque",
  "villa devoto",
  "devoto",
  "villa general mitre",
  "villa lugano",
  "lugano",
  "villa luro",
  "villa ortuzar",
  "villa pueyrredon",
  "villa real",
  "villa riachuelo",
  "villa santa rita",
  "villa soldati",
  "villa urquiza",
  "microcentro",
  "centro",
  "once",
  "abasto",
  "las canitas",
  "barrio norte",
  "congreso",
  "tribunales",
  "capital",
  "capital federal",
  "caba"
];
function areaOnly(text, zoneNames = []) {
  const t = fold(text).replace(/^(a |al |en |por |el |la |barrio (de )?)+/, "").replace(/[.,!?]+$/, "").trim();
  const zone = zoneNames.find((z) => fold(z) === t);
  if (zone) return zone;
  return BARRIOS.includes(t) ? text.trim().replace(/^(a |al |en |por |el |la )/i, "").replace(/^\p{L}/u, (c) => c.toUpperCase()) : null;
}

// supabase/functions/_shared/geo/google.ts
function nearAirport(cfg, iata) {
  const a = airportByIata(cfg, iata);
  const city = cityOfAirport(a);
  return a && city !== "Buenos Aires" && Number.isFinite(a.lat) && Number.isFinite(a.lng) ? { city, lat: a.lat, lng: a.lng } : void 0;
}
var BA = { latitude: -34.6037, longitude: -58.3816 };
var POI_TYPES = ["establishment", "point_of_interest", "airport", "premise", "subpremise", "transit_station", "train_station", "intersection", "lodging"];
var PLACE_TYPES = [
  "airport",
  "train_station",
  "transit_station",
  "bus_station",
  "subway_station",
  "ferry_terminal",
  "establishment",
  "point_of_interest",
  "hospital",
  "university",
  "stadium",
  "lodging",
  "shopping_mall",
  "tourist_attraction",
  // City trips go to squares, parks, theatres, restaurants… (1 Dec: "Plaza Serrano" wasn't accepted).
  "park",
  "plaza",
  "square",
  "historical_landmark",
  "monument",
  "museum",
  "art_gallery",
  "church",
  "place_of_worship",
  "performing_arts_theater",
  "movie_theater",
  "cultural_center",
  "restaurant",
  "bar",
  "cafe",
  "night_club",
  "food",
  "store",
  "market",
  "library",
  "school",
  "embassy",
  "city_hall",
  "local_government_office",
  "casino",
  "zoo",
  "amusement_park",
  "gym",
  "event_venue",
  "convention_center",
  "hotel"
];
var BROAD_TYPES = [
  "route",
  "locality",
  "sublocality",
  "sublocality_level_1",
  "neighborhood",
  "political",
  "administrative_area_level_1",
  "administrative_area_level_2",
  "country",
  "postal_code",
  "colloquial_area"
];
function looksLikePlace(q) {
  const s = q.trim();
  return !!s && !/\d/.test(s) && !/\b(y|esquina)\b|\s&\s/i.test(s) && !/^\s*(av\.?|avenida|calle|pasaje|boulevard|bv\.?)\s/i.test(s);
}
function isPrecise(q, top) {
  const types = top?.types ?? [];
  const comps = top?.address_components ?? [];
  const hasDoor2 = comps.some((c) => (c.types ?? []).includes("street_number"));
  const isPoi = types.some((t) => POI_TYPES.includes(t));
  if (/\d/.test(q) && !/\by\b|\besquina\b|\s&\s/i.test(q)) {
    if (!hasDoor2 && !isPoi) return false;
    const want = doorOf(q);
    const got = comps.find((c) => (c.types ?? []).includes("street_number"))?.long_name;
    if (hasDoor2 && want && got && !String(got).split(/\D+/).includes(want) && !isPoi) return false;
    return true;
  }
  if (/\by\b|\besquina\b|\s&\s/i.test(q)) return types.includes("intersection") || hasDoor2 || isPoi;
  if (top?.partial_match && !isPoi) return false;
  return isPoi || hasDoor2;
}
function doorOf(q) {
  if (/\by\b|\besquina\b|\s&\s/i.test(q)) return null;
  const s = String(q).split(/\b(?:piso|p\.|dpto\.?|depto\.?|departamento|timbre|torre|unidad|of\.|oficina|apto\.?|pb)\b/i)[0].replace(/\b[A-Z]\d{4}[A-Z]{0,3}\b/g, " ");
  const nums = [...s.matchAll(/\b(\d{1,5})\b(?!\s+de\s)/gi)].map((m) => m[1]);
  return nums.length ? nums[nums.length - 1] : null;
}
function hasDoor(addr, door) {
  return new RegExp(`(^|[^\\d])${door}([^\\d]|$)`).test(String(addr ?? "").replace(/\b[A-Z]\d{4}[A-Z]{0,3}\b/g, " "));
}
function placeLabel(name, addr) {
  const tidy = (x) => String(x ?? "").replace(/\s+/g, " ").replace(/\s*,\s*/g, ", ").trim().replace(/^,+|,+$/g, "").trim();
  const n = tidy(name), a = tidy(addr).replace(/, Argentina$/i, "");
  if (!n) return a;
  if (!a || a.toLowerCase().startsWith(n.toLowerCase())) return a || n;
  return `${n}, ${a}`;
}
var ABBR = {
  av: "avenida",
  avda: "avenida",
  sta: "santa",
  sto: "santo",
  gral: "general",
  pres: "presidente",
  pte: "presidente",
  dr: "doctor",
  dra: "doctora",
  tte: "teniente",
  cnel: "coronel",
  ing: "ingeniero",
  cap: "capitan",
  mtro: "maestro",
  hno: "hermano",
  fray: "fray",
  sgto: "sargento",
  cmte: "comandante",
  alte: "almirante",
  bme: "bartolome"
};
var fold2 = (x) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\b([a-z]{2,5})\./g, (m, w) => ABBR[w] ? ABBR[w] + " " : m).replace(/\b(av|sta|gral|pte|dr|tte|cnel)\b/g, (w) => ABBR[w] ?? w);
var GENERIC = new Set("avenida av avda calle pasaje pje boulevard bulevar diagonal plaza plazoleta hotel hostel restaurante restaurant bar cafe ciudad autonoma buenos aires capital federal provincia argentina caba barrio entre esquina altura numero frente cerca del las los para desde hasta casa depto departamento piso local edificio torre terminal estacion hospital sanatorio clinica teatro museo iglesia shopping centro street road".split(" "));
var SAID_TOWNS = /\b(tigre|olivos|vicente lopez|san isidro|martinez|acassuso|beccar|florida|munro|sarandi|avellaneda|lanus|quilmes|banfield|lomas de zamora|adrogue|moron|haedo|ramos mejia|san justo|castelar|ituzaingo|hurlingham|caseros|san martin|villa ballester|pilar|nordelta|escobar|la plata|bernal|wilde|temperley|burzaco|canning|monte grande)\b/;
function nameWords(typed) {
  return fold2(typed).replace(/,\s*(ciudad autonoma de buenos aires|buenos aires|caba|capital federal|argentina)\b.*$/, "").split(/[^a-z0-9ñ]+/).filter((w) => w.length >= 4 && !/\d/.test(w) && !GENERIC.has(w));
}
function matchesTyped(typed, label) {
  const l = fold2(label), words = nameWords(typed);
  const town = SAID_TOWNS.exec(fold2(typed))?.[1];
  if (town && !l.includes(town)) return false;
  if (!words.length) return true;
  const lw = l.split(/[^a-z0-9ñ]+/).filter(Boolean);
  return words.some((w) => lw.includes(w) || lw.some((x) => w.length >= 5 && Math.abs(x.length - w.length) <= 2 && editDistance(w, x) <= (w.length >= 8 ? 2 : 1)));
}
function matchesPlaceName(typed, label) {
  if (!looksLikePlace(typed)) return true;
  const parts = String(label ?? "").split(",");
  if (parts.length < 2 || /\d/.test(parts[0])) return true;
  const words = nameWords(typed.split(",")[0]);
  if (!words.length) return true;
  const nw = fold2(parts[0]).split(/[^a-z0-9ñ]+/).filter(Boolean);
  return words.some((w) => nw.includes(w) || nw.some((x) => w.length >= 5 && Math.abs(x.length - w.length) <= 2 && editDistance(w, x) <= (w.length >= 8 ? 2 : 1)));
}
function editDistance(a, b) {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = t;
    }
  }
  return d[b.length];
}
var LOCAL_PLACES = [
  { names: /^(la )?(plaza serrano|plazoleta (julio )?cortazar|plaza cortazar)\b/, name: "Plaza Serrano", search: "Jorge Luis Borges y Honduras, Ciudad Aut\xF3noma de Buenos Aires" }
];
function localPlace(q) {
  const t = q.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  return LOCAL_PLACES.find((p) => p.names.test(t)) ?? null;
}
function googleGeocoder(key2, fetchImpl = fetch) {
  let warned = "";
  function warn(what, status2, msg) {
    if (warned !== `${what}:${status2}`) {
      warned = `${what}:${status2}`;
      console.warn(`google ${what}: ${status2}${msg ? ` (${String(msg).slice(0, 160)})` : ""}`);
    }
  }
  const bias = (near) => ({ circle: { center: near ? { latitude: near.lat, longitude: near.lng } : BA, radius: near ? 4e4 : 5e4 } });
  async function places(q, near) {
    const r = await fetchImpl("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key2, "x-goog-fieldmask": "places.displayName,places.formattedAddress,places.location,places.types" },
      body: JSON.stringify({ textQuery: q, regionCode: "ar", languageCode: "es", maxResultCount: 5, locationBias: bias(near) }),
      signal: AbortSignal.timeout(6e3)
    }).catch(() => null);
    if (r && !r.ok) warn("places", String(r.status), await r.text().catch(() => ""));
    const j = r?.ok ? await r.json().catch(() => null) : null;
    const list = (j?.places ?? []).filter((x) => x.location);
    const door = doorOf(q);
    const tidy = (p2, differs = false) => ({
      label: placeLabel(p2.displayName?.text ?? "", p2.formattedAddress ?? ""),
      lat: p2.location.latitude,
      lng: p2.location.longitude,
      ...differs ? { differs: true } : {}
    });
    if (door) {
      const same = list.find((x) => hasDoor(x.formattedAddress ?? "", door));
      if (same) return tidy(same);
      const other = list.find((x) => (x.types ?? []).some((t) => PLACE_TYPES.includes(t)));
      return other ? tidy(other, true) : null;
    }
    const named = (x) => matchesPlaceName(q, placeLabel(x.displayName?.text ?? "", x.formattedAddress ?? ""));
    const isPlace = (x) => (x.types ?? []).some((t) => PLACE_TYPES.includes(t));
    const p = list.find((x) => isPlace(x) && named(x)) ?? list.find((x) => isPlace(x)) ?? list.find((x) => (x.types ?? []).length > 0 && !(x.types ?? []).every((t) => BROAD_TYPES.includes(t)));
    if (!p) console.log(JSON.stringify({ geo: "places_miss", q: q.slice(0, 80), got: list.slice(0, 3).map((x) => ({ name: x.displayName?.text ?? "", types: (x.types ?? []).slice(0, 5) })) }));
    return p ? tidy(p) : null;
  }
  async function geocode(q, near) {
    const u = new URL("https://maps.googleapis.com/maps/api/geocode/json");
    const plain = (x) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    u.searchParams.set("address", near ? plain(q).includes(plain(near.city)) || /argentina/i.test(q) ? q : `${q}, ${near.city}, Argentina` : /buenos aires|argentina|caba|tigre/i.test(q) ? q : `${q}, Buenos Aires, Argentina`);
    u.searchParams.set("region", "ar");
    u.searchParams.set("components", "country:AR");
    u.searchParams.set("language", "es");
    u.searchParams.set("key", key2);
    const r = await fetchImpl(u, { signal: AbortSignal.timeout(6e3) }).catch(() => null);
    const j = r?.ok ? await r.json().catch(() => null) : null;
    if (!r?.ok) warn("geocode", String(r?.status ?? "no answer"));
    else if (j?.status && j.status !== "OK" && j.status !== "ZERO_RESULTS") warn("geocode", j.status, j.error_message);
    const top = j?.results?.[0];
    if (top && !isPrecise(q, top)) console.log(JSON.stringify({ geo: "geocode_imprecise", q: q.slice(0, 80), types: (top.types ?? []).slice(0, 5) }));
    if (!top || !isPrecise(q, top)) return null;
    return { label: placeLabel("", top.formatted_address), lat: top.geometry.location.lat, lng: top.geometry.location.lng };
  }
  async function route(a, b) {
    const r = await fetchImpl("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key2, "x-goog-fieldmask": "routes.distanceMeters,routes.duration" },
      body: JSON.stringify({
        origin: { location: { latLng: { latitude: a.lat, longitude: a.lng } } },
        destination: { location: { latLng: { latitude: b.lat, longitude: b.lng } } },
        travelMode: "DRIVE",
        routingPreference: "TRAFFIC_UNAWARE"
      }),
      signal: AbortSignal.timeout(6e3)
    }).catch(() => null);
    if (r && !r.ok) warn("routes", String(r.status), await r.text().catch(() => ""));
    const j = r?.ok ? await r.json().catch(() => null) : null;
    const rt = j?.routes?.[0];
    if (!rt?.distanceMeters) return null;
    return { km: rt.distanceMeters / 1e3, min: Math.round(parseFloat(String(rt.duration ?? "0")) / 60) };
  }
  async function findRaw(q, near) {
    const local = near ? null : localPlace(q);
    if (local) {
      const hit = await geocode(local.search);
      if (hit) return { ...hit, label: `${local.name}, ${hit.label}` };
    }
    if (looksLikePlace(q)) {
      const p = await places(q, near);
      if (p) return p;
    }
    return await geocode(q, near) ?? (looksLikePlace(q) ? null : await places(q, near));
  }
  return {
    route,
    async find(text, near) {
      const q = String(text ?? "").trim().slice(0, 200);
      if (q.length < 3) return null;
      const hit = await findRaw(q, near);
      if (hit && !hit.differs && !matchesTyped(q, hit.label)) {
        console.log(JSON.stringify({ geo: "name_mismatch", q: q.slice(0, 80), got: hit.label.slice(0, 80) }));
        return { ...hit, differs: true };
      }
      if (hit && !hit.differs && !matchesPlaceName(q, hit.label)) {
        console.log(JSON.stringify({ geo: "place_name_mismatch", q: q.slice(0, 80), got: hit.label.slice(0, 80) }));
        return { ...hit, differs: true };
      }
      return hit;
    },
    async area(name) {
      const u = new URL("https://maps.googleapis.com/maps/api/geocode/json");
      u.searchParams.set("address", `${name}, Ciudad Aut\xF3noma de Buenos Aires, Argentina`);
      u.searchParams.set("components", "country:AR");
      u.searchParams.set("language", "es");
      u.searchParams.set("key", key2);
      const r = await fetchImpl(u, { signal: AbortSignal.timeout(6e3) }).catch(() => null);
      const top = (r?.ok ? await r.json().catch(() => null) : null)?.results?.[0];
      if (!top?.geometry?.location) return null;
      return { label: `${name} (barrio)`, lat: top.geometry.location.lat, lng: top.geometry.location.lng };
    },
    async candidates(text, near) {
      const q = String(text ?? "").trim().slice(0, 200);
      if (q.length < 3) return [];
      const r = await fetchImpl("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key2, "x-goog-fieldmask": "places.displayName,places.formattedAddress,places.location,places.types" },
        body: JSON.stringify({ textQuery: q, regionCode: "ar", languageCode: "es", maxResultCount: 6, locationBias: bias(near) }),
        signal: AbortSignal.timeout(6e3)
      }).catch(() => null);
      const j = r?.ok ? await r.json().catch(() => null) : null;
      const seen = /* @__PURE__ */ new Set();
      return (j?.places ?? []).filter((x) => x.location && (x.types ?? []).length && !(x.types ?? []).every((t) => BROAD_TYPES.includes(t))).map((x) => ({ label: placeLabel(x.displayName?.text ?? "", x.formattedAddress ?? ""), lat: x.location.latitude, lng: x.location.longitude })).filter((c) => !seen.has(c.label) && seen.add(c.label)).slice(0, 3);
    }
  };
}
function keepTyped(result, side, typed) {
  const j = result.journey;
  if (j && typed.trim()) j[side].originalText = typed.trim().slice(0, 300);
}
async function quoteWithPlace(input, cfg, opts, geo2, zoneName, keepZone = false) {
  const plain = () => computeQuote(input, cfg, opts);
  if (!geo2 || !input.place?.text) return { result: plain(), found: null, zoneChangedTo: null, outsideZones: false };
  const near = nearAirport(cfg, input.airport);
  const cityZones = zonesForAirport(cfg, input.airport);
  const query = zoneName && !new RegExp(zoneName.split(/[ /(]/)[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(input.place.text) ? `${input.place.text}, ${zoneName}` : input.place.text;
  let found = await geo2.find(query, near).catch(() => null) ?? (query !== input.place.text ? await geo2.find(input.place.text, near).catch(() => null) : null);
  if (found?.differs) {
    return { result: plain(), found: null, zoneChangedTo: null, outsideZones: false, suggestion: found.label };
  }
  found = found ?? null;
  if (!found) return { result: plain(), found: null, zoneChangedTo: null, outsideZones: false };
  const at = { ...input, place: { text: found.label, lat: found.lat, lng: found.lng } };
  let result = computeQuote(at, cfg, opts);
  let zoneChangedTo = null, outsideZones = false;
  const unknownZone = !cfg.zones.some((z) => z.active && z.code === input.zoneCode);
  if (result.kind === "invalid" && result.errors.some((e) => e.field === "place.coordinates" || unknownZone && e.field === "zoneCode")) {
    const inside = keepZone ? [] : zonesContaining(found.lng, found.lat, cityZones);
    const nearest = keepZone || inside.length ? void 0 : zoneFor(found.lng, found.lat, cityZones);
    if (inside.length) {
      zoneChangedTo = inside[0].code;
      result = computeQuote({ ...at, zoneCode: inside[0].code }, cfg, opts);
    } else if (nearest) {
      if (nearest.code !== input.zoneCode) zoneChangedTo = nearest.code;
      result = computeQuote({ ...input, zoneCode: nearest.code, place: { text: found.label } }, cfg, opts);
      if (result.kind !== "invalid") {
        const city = result.journey.direction === "from_airport" ? result.journey.dropoff : result.journey.pickup;
        city.lat = found.lat;
        city.lng = found.lng;
        city.verified = true;
      }
    } else {
      outsideZones = !keepZone;
      result = computeQuote({ ...input, place: { text: found.label } }, cfg, opts);
      if (result.kind !== "invalid") {
        const city = result.journey.direction === "from_airport" ? result.journey.dropoff : result.journey.pickup;
        city.lat = found.lat;
        city.lng = found.lng;
        city.verified = false;
      }
    }
  }
  keepTyped(result, input.direction === "from_airport" ? "dropoff" : "pickup", input.place.text);
  return { result, found, zoneChangedTo, outsideZones };
}
async function areaCentre(name, cfg, geo2) {
  const fromGoogle = await geo2.area?.(name).catch(() => null);
  if (fromGoogle) return fromGoogle;
  const zone = cfg.zones.find((z) => z.name.toLowerCase() === name.toLowerCase());
  const ring = zone?.polygon?.[0];
  if (!ring?.length) return null;
  const lng = ring.reduce((a, p) => a + p[0], 0) / ring.length, lat = ring.reduce((a, p) => a + p[1], 0) / ring.length;
  return { label: `${name} (barrio)`, lat, lng };
}
var inCaba = (g) => !!g && /\bC\d{4}[A-Z]{0,3}\b|aut[oó]noma de buenos aires|\bCABA\b/i.test(g.label) && !/provincia de buenos aires/i.test(g.label);
var NAMES_A_PLACE = /\b(buenos aires|caba|capital federal|ciudad autonoma|provincia|argentina|tigre|olivos|vicente lopez|san isidro|martinez|acassuso|beccar|florida|munro|sarandi|avellaneda|lanus|quilmes|banfield|lomas de zamora|adrogue|ezeiza|moron|haedo|ramos mejia|san justo|castelar|ituzaingo|hurlingham|caseros|san martin|villa ballester|pilar|nordelta|escobar|la plata|bernal|wilde|temperley|burzaco|canning|monte grande)\b/;
async function quoteCity(input, cfg, opts, geo2, confirmed = false) {
  if (!geo2) return { result: computeQuote(input, cfg, opts), found: null, dropoffFound: null, zoneChangedTo: null, outsideZones: false };
  const look = async (t) => {
    const q = t.trim();
    if (q.length < 3) return null;
    const find = (x) => geo2.find(x).catch(() => null);
    if (NAMES_A_PLACE.test(q.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""))) return find(q);
    const caba = `, Ciudad Aut\xF3noma de Buenos Aires`;
    const first = await find(`${q}${caba}`);
    if (inCaba(first)) return first;
    if (!/^(av\.?|avda\.?|avenida|calle|pasaje|pje\.?|bv\.?|boulevard|bulevar|diagonal|diag\.?)\s/i.test(q)) {
      const avenida = await find(`Avenida ${q}${caba}`);
      if (inCaba(avenida)) return avenida;
    }
    return first ?? find(`${q}, Buenos Aires`);
  };
  const given = (p) => p && typeof p.lat === "number" && typeof p.lng === "number" ? { label: String(p.text ?? ""), lat: p.lat, lng: p.lng } : null;
  const ga = given(input.place);
  const dropArea = !given(input.dropoff) && input.dropoff?.text ? areaOnly(String(input.dropoff.text), cfg.zones.map((z) => z.name)) : null;
  const gb = given(input.dropoff) ?? (dropArea ? await areaCentre(dropArea, cfg, geo2) : null);
  const [a, b] = await Promise.all([ga ?? look(String(input.place?.text ?? "")), gb ?? look(String(input.dropoff?.text ?? ""))]);
  const sure = (g) => g && !g.differs ? g : null;
  const pa = sure(a), pb = sure(b);
  if ((!pa || !pb) && !confirmed) {
    return {
      result: computeQuote({ ...input, distanceKm: null }, cfg, opts),
      found: pa,
      dropoffFound: pb,
      zoneChangedTo: null,
      outsideZones: false,
      suggestion: a?.differs ? a.label : null,
      dropoffSuggestion: b?.differs ? b.label : null
    };
  }
  const km = pa && pb ? kmBetween(pa, pb) * CITY_ROAD_FACTOR : null, min = null;
  const result = computeQuote({
    ...input,
    place: pa ? { text: pa.label, lat: pa.lat, lng: pa.lng } : input.place,
    dropoff: pb ? { text: pb.label, lat: pb.lat, lng: pb.lng } : input.dropoff,
    distanceKm: km,
    durationMin: min
  }, cfg, opts);
  keepTyped(result, "pickup", String(input.place?.text ?? ""));
  if (input.dropoff) keepTyped(result, "dropoff", String(input.dropoff.text ?? ""));
  return { result, found: pa, dropoffFound: pb, zoneChangedTo: null, outsideZones: false };
}

// supabase/functions/_shared/domain/crypto.ts
var enc = new TextEncoder();
function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function toBase64Url(buf) {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function sha256Hex(input) {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(input)));
}
async function hmacBase64Url(secret, message) {
  const key2 = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toBase64Url(await crypto.subtle.sign("HMAC", key2, enc.encode(message)));
}
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value;
  const keys = Object.keys(obj).filter((k) => obj[k] !== void 0).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}
async function deriveStatusToken(secret, operatorId, idempotencyKey) {
  return hmacBase64Url(secret, `status:${operatorId}:${idempotencyKey}`);
}
async function sessionHash(sessionId) {
  return sha256Hex(`session:${sessionId}`);
}
function randomId() {
  return crypto.randomUUID();
}

// supabase/functions/_shared/api/store.ts
var ApiError = class extends Error {
  constructor(status2, code, message, fields, extra) {
    super(message ?? code);
    this.status = status2;
    this.code = code;
    this.fields = fields;
    this.extra = extra;
  }
};

// supabase/functions/_shared/domain/pickupSuggest.ts
var AR_AIRPORTS = /* @__PURE__ */ new Set([
  "AEP",
  "EZE",
  "COR",
  "MDZ",
  "BRC",
  "IGR",
  "FTE",
  "USH",
  "SLA",
  "TUC",
  "NQN",
  "REL",
  "CRD",
  "RGL",
  "MDQ",
  "BHI",
  "ROS",
  "SFN",
  "PSS",
  "JUJ",
  "CTC",
  "LUQ",
  "RES",
  "CNQ",
  "PRA",
  "SDE",
  "VDM",
  "PMY",
  "EQS",
  "AFA",
  "RCU",
  "RGA",
  "UAQ",
  "IRJ",
  "RSA",
  "ESQ",
  "CPC",
  "VLG",
  "SST",
  "OYA",
  "CVH",
  "TDL",
  "GPO",
  "LGS",
  "VME"
]);
var DEFAULT_PICKUP_CFG = { checkinDomesticMin: 120, checkinInternationalMin: 180, marginMin: 10, peakExtraPercent: 35 };
function isPeak(utc, tz) {
  const local = utcToLocalTime(utc, tz);
  const day = (/* @__PURE__ */ new Date(`${utcToLocalDate(utc, tz)}T12:00:00Z`)).getUTCDay();
  if (day === 0 || day === 6) return false;
  return local >= "07:00" && local < "10:00" || local >= "17:00" && local < "20:00";
}
function suggestPickup(departureAt, international, driveMin, cfg = DEFAULT_PICKUP_CFG, tz) {
  const checkinMin = international ? cfg.checkinInternationalMin : cfg.checkinDomesticMin;
  const arriveBy = departureAt.getTime() - checkinMin * 6e4;
  const plain = new Date(arriveBy - (driveMin + cfg.marginMin) * 6e4);
  const trafficMin = isPeak(plain, tz) || isPeak(new Date(arriveBy), tz) ? Math.ceil(driveMin * cfg.peakExtraPercent / 100 / 5) * 5 : 0;
  let pickup = arriveBy - (driveMin + trafficMin + cfg.marginMin) * 6e4;
  pickup = Math.floor(pickup / 3e5) * 3e5;
  const at = new Date(pickup);
  return {
    pickupAt: at.toISOString(),
    pickupLocalDate: utcToLocalDate(at, tz),
    pickupLocalTime: utcToLocalTime(at, tz),
    departureAt: departureAt.toISOString(),
    international,
    checkinMin,
    driveMin,
    trafficMin,
    marginMin: cfg.marginMin
  };
}
function departureFromLocal(date, time, tz) {
  return localToUtc(date, time, tz);
}

// supabase/functions/_shared/api/handler.ts
var RateLimiter = class {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
  }
  hits = /* @__PURE__ */ new Map();
  allow(key2, nowMs) {
    const h = this.hits.get(key2);
    if (!h || h.resetAt <= nowMs) {
      this.hits.set(key2, { count: 1, resetAt: nowMs + this.windowMs });
      if (this.hits.size > 1e4) this.hits.clear();
      return true;
    }
    h.count++;
    return h.count <= this.limit;
  }
};
var SESSION_RE = /^[A-Za-z0-9_-]{16,128}$/;
var PHONE_RE = /^\+[1-9][0-9]{7,14}$/;
var EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
var REF_RE = /^STT-[A-Z0-9]{6}$/;
var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function cors(req, ctx) {
  const origin = req.headers.get("origin") ?? "";
  const allowed = ctx.allowedOrigins ?? ["*"];
  const allow = allowed.includes("*") ? "*" : allowed.includes(origin) ? origin : "";
  return {
    ...allow ? { "access-control-allow-origin": allow } : {},
    "access-control-allow-headers": "authorization, content-type, idempotency-key, x-session-id, x-status-token, x-request-id, apikey, x-client-info",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    vary: "origin"
  };
}
function json(status2, body, headers) {
  return new Response(JSON.stringify(body), { status: status2, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}
async function readJson(req) {
  const ct = req.headers.get("content-type") ?? "";
  if (!ct.includes("application/json")) throw new ApiError(400, "content_type_must_be_json");
  const text = await req.text();
  if (text.length > 2e4) throw new ApiError(400, "body_too_large");
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new ApiError(400, "malformed_json");
  }
}
function requireSession(req) {
  const s = req.headers.get("x-session-id") ?? "";
  if (!SESSION_RE.test(s)) throw new ApiError(400, "session_id_required", "X-Session-Id header (16\u2013128 url-safe chars) is required.");
  return s;
}
async function optionalActor(req, ctx, cfg) {
  const auth = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (!m) return null;
  const actor = await ctx.store.resolveActor(m[1], cfg.operatorId);
  return actor;
}
function isDispatcher(actor) {
  return !!actor && actor.roles.some((r) => r === "admin" || r === "dispatcher" || r === "agent");
}
async function loadCfg(ctx) {
  const cfg = await ctx.store.loadConfig(ctx.operatorSlug);
  if (!cfg) throw new ApiError(503, "operator_not_configured");
  return cfg;
}
function num(v) {
  return typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
}
function parseJourney(body) {
  const place = body.place ?? {};
  return {
    direction: body.direction,
    airport: String(body.airport ?? ""),
    zoneCode: String(body.zoneCode ?? ""),
    place: {
      text: String(place.text ?? ""),
      lat: place.lat === void 0 || place.lat === null ? null : num(place.lat),
      lng: place.lng === void 0 || place.lng === null ? null : num(place.lng)
    },
    ...body.dropoff && typeof body.dropoff === "object" ? (() => {
      const d = body.dropoff;
      const c = (v) => v === void 0 || v === null ? null : num(v);
      return { dropoff: { text: String(d.text ?? ""), lat: c(d.lat), lng: c(d.lng) } };
    })() : {},
    date: String(body.date ?? ""),
    time: String(body.time ?? ""),
    flightDesignator: body.flightDesignator ? String(body.flightDesignator) : null,
    passengers: num(body.passengers),
    largeBags: num(body.largeBags ?? 0),
    carryOn: num(body.carryOn ?? 0),
    vehicleClass: body.vehicleClass ? String(body.vehicleClass) : null,
    locale: body.locale === "en" ? "en" : "es-AR"
  };
}
async function getConfig(ctx) {
  const cfg = await loadCfg(ctx);
  const p = cfg.policy.config;
  return {
    operator: { slug: cfg.slug, name: cfg.name, timezone: cfg.timezone, demoMode: cfg.demoMode },
    vehicleClasses: cfg.vehicleClasses.filter((v) => v.active).sort((a, b) => a.sortOrder - b.sortOrder),
    airports: offeredAirports(cfg).map(({ id: _id, aliases: _al, ...a }) => ({ ...a, city: cityOfAirport(a) })),
    zones: cfg.zones.filter((z) => z.active).map((z) => ({ code: z.code, name: z.name, city: cityOfZone(z) })),
    policy: {
      version: cfg.policy.version,
      isDemo: cfg.policy.isDemo,
      leadTimeMinutes: p.lead_time_minutes,
      maxAdvanceDays: p.max_advance_days,
      quoteExpiryMinutes: p.quote_expiry_minutes,
      allowedPaymentModes: p.allowed_payment_modes,
      arrivalBufferMinutes: arrivalBuffers(cfg, p.arrival_buffer_minutes),
      cancellation: p.cancellation,
      waiting: p.waiting,
      turnaroundMinutes: p.turnaround_minutes,
      escalation: p.escalation
    }
  };
}
async function postQuote(req, ctx, now) {
  const session = requireSession(req);
  const body = await readJson(req);
  const cfg = await loadCfg(ctx);
  const actor = await optionalActor(req, ctx, cfg);
  const source = isDispatcher(actor) ? body.source === "phone" ? "phone" : "staff" : "web";
  const input = parseJourney(body);
  const zoneName = cfg.zones.find((z) => z.code === input.zoneCode)?.name;
  const result = input.direction === "city" ? (await quoteCity(input, cfg, { now }, ctx.geocoder ?? null, true)).result : (await quoteWithPlace(input, cfg, { now, allowMissingFlight: isDispatcher(actor) }, ctx.geocoder ?? null, zoneName, true)).result;
  if (result.kind === "invalid") {
    throw new ApiError(422, "invalid_journey", "The journey could not be quoted.", result.errors, { vehicleOptions: result.options ?? [] });
  }
  const expiresAt = addMinutes(now, cfg.policy.config.quote_expiry_minutes).toISOString();
  const { id } = await ctx.store.insertQuote({
    operatorId: cfg.operatorId,
    sessionHash: await sessionHash(actor ? `actor:${actor.userId}:${session}` : session),
    source,
    kind: result.kind,
    journey: result.journey,
    vehicleClass: result.vehicleClass,
    fare: result.kind === "priced" ? result.fare : null,
    policyId: cfg.policy.id,
    manualReasons: result.kind === "manual" ? result.reasons : [],
    expiresAt
  });
  return {
    quoteId: id,
    kind: result.kind,
    expiresAt,
    vehicleClass: result.vehicleClass,
    vehicleOptions: result.options,
    fare: result.kind === "priced" ? result.fare : null,
    chargeCurrency: result.kind === "priced" ? result.fare.currency : null,
    manualReasons: result.kind === "manual" ? result.reasons : [],
    review: result.journey,
    policyVersion: cfg.policy.version,
    isDemo: cfg.demoMode || cfg.policy.isDemo
  };
}
async function postPickupSuggestion(req, ctx, now) {
  const body = await readJson(req);
  const cfg = await loadCfg(ctx);
  const airport = cfg.airports.find((a) => a.iata === String(body.airport ?? "").toUpperCase() && a.active);
  if (!airport) throw new ApiError(422, "invalid_airport");
  const zone = cfg.zones.find((z) => z.code === String(body.zoneCode ?? "") && z.active) ?? null;
  const date = String(body.date ?? "");
  if (!isValidLocalDate(date)) throw new ApiError(422, "invalid_date");
  const flightNo = typeof body.flightDesignator === "string" ? body.flightDesignator.toUpperCase().replace(/\s+/g, "") : "";
  let departure = null, international = typeof body.international === "boolean" ? body.international : null;
  let flight = null;
  if (flightNo && /^[A-Z0-9]{2}\d{1,4}[A-Z]?$/.test(flightNo)) {
    const p = ctx.flights?.() ?? null;
    if (p?.departure) {
      const d = await p.departure(flightNo, airport.iata, date).catch(() => null);
      if (d) {
        departure = new Date(d.estimated ?? d.scheduled);
        if (d.destination) international = !AR_AIRPORTS.has(d.destination.toUpperCase());
        flight = {
          number: d.number,
          airline: d.airline,
          destination: d.destination,
          destinationCity: d.destinationCity,
          terminal: d.terminal,
          scheduled: d.scheduled,
          estimated: d.estimated
        };
      }
    }
  }
  if (!departure) {
    const time = String(body.departureTime ?? "");
    if (!isValidLocalTime(time)) {
      return { found: false, needTime: true, flightLookup: !!ctx.flights?.()?.departure };
    }
    departure = departureFromLocal(date, time, cfg.timezone);
  }
  if (departure.getTime() < now.getTime()) throw new ApiError(422, "departure_in_past");
  if (international === null) international = mostlyInternational(airport);
  const rules = cfg.fareRules.filter((r) => r.active && r.direction === "to_airport" && r.airportId === airport.id && (r.zoneId === (zone?.id ?? null) || r.zoneId === null));
  const driveMin = rules.length ? Math.max(...rules.map((r) => r.estDurationMin)) : 60;
  const pc = cfg.policy.config;
  const pcfg = {
    checkinDomesticMin: Number(pc.checkin_domestic_minutes ?? DEFAULT_PICKUP_CFG.checkinDomesticMin),
    checkinInternationalMin: Number(pc.checkin_international_minutes ?? DEFAULT_PICKUP_CFG.checkinInternationalMin),
    marginMin: Number(pc.pickup_margin_minutes ?? DEFAULT_PICKUP_CFG.marginMin),
    peakExtraPercent: Number(pc.peak_traffic_percent ?? DEFAULT_PICKUP_CFG.peakExtraPercent)
  };
  return { found: true, flight, ...suggestPickup(departure, international, driveMin, pcfg, cfg.timezone) };
}
async function postBooking(req, ctx, requestId) {
  const session = requireSession(req);
  const idempotencyKey = req.headers.get("idempotency-key") ?? "";
  if (idempotencyKey.length < 8 || idempotencyKey.length > 200) throw new ApiError(400, "idempotency_key_required");
  const body = await readJson(req);
  const cfg = await loadCfg(ctx);
  const actor = await optionalActor(req, ctx, cfg);
  const quoteId = String(body.quoteId ?? "");
  if (!UUID_RE.test(quoteId)) throw new ApiError(400, "invalid_quote_id");
  const c = body.contact ?? {};
  const contact = {
    name: String(c.name ?? "").trim(),
    phone: c.phone ? String(c.phone).replace(/[\s()-]/g, "") : null,
    email: c.email ? String(c.email).trim().toLowerCase() : null,
    locale: c.locale === "en" ? "en" : "es-AR"
  };
  const fields = [];
  if (contact.name.length < 2 || contact.name.length > 120) fields.push({ field: "contact.name", code: "required" });
  if (contact.phone && !PHONE_RE.test(contact.phone)) fields.push({ field: "contact.phone", code: "invalid_phone" });
  if (contact.email && !EMAIL_RE.test(contact.email)) fields.push({ field: "contact.email", code: "invalid_email" });
  if (!contact.phone && !contact.email) fields.push({ field: "contact.phone", code: "contact_unreachable" });
  const paymentMode = String(body.paymentMode ?? "");
  if (!["prepaid", "pay_on_pickup_cash", "pay_on_pickup_card"].includes(paymentMode)) fields.push({ field: "paymentMode", code: "invalid" });
  else if (!cfg.policy.config.allowed_payment_modes.includes(paymentMode)) fields.push({ field: "paymentMode", code: "payment_mode_not_allowed" });
  const notes = body.notes ? String(body.notes).slice(0, 1e3) : null;
  const flightExceptionReason = body.flightExceptionReason ? String(body.flightExceptionReason).slice(0, 300) : null;
  if (flightExceptionReason && !isDispatcher(actor)) throw new ApiError(403, "flight_exception_not_permitted");
  if (fields.length) throw new ApiError(422, "invalid_booking", "Please correct the highlighted fields.", fields);
  const requestHash = await sha256Hex(canonicalJson({ quoteId, contact, paymentMode, notes, flightExceptionReason }));
  const token = await deriveStatusToken(ctx.statusTokenSecret, cfg.operatorId, idempotencyKey);
  const result = await ctx.store.createBooking({
    operatorId: cfg.operatorId,
    quoteId,
    sessionHash: await sessionHash(actor ? `actor:${actor.userId}:${session}` : session),
    idempotencyKey,
    requestHash,
    contact,
    paymentMode,
    notes,
    statusTokenHash: await sha256Hex(token),
    actorId: actor?.userId ?? null,
    flightExceptionReason,
    requestId
  });
  const hotel = typeof body.hotel === "string" && /^[a-z0-9]{6,24}$/i.test(body.hotel) ? body.hotel : null;
  if (hotel && !result.replay && result.bookingId && ctx.store.tagReferral) {
    await ctx.store.tagReferral(result.bookingId, hotel).catch(() => false);
  }
  const ro = body.returnOf ?? null;
  if (ro && typeof ro.reference === "string" && REF_RE.test(ro.reference.toUpperCase()) && typeof ro.token === "string" && ro.token.length >= 20 && !result.replay && result.bookingId && ctx.store.linkReturn) {
    await ctx.store.linkReturn(result.bookingId, ro.reference.toUpperCase(), await sha256Hex(ro.token)).catch(() => false);
  }
  const statusUrl = `${ctx.publicAppUrl.replace(/\/$/, "")}/reserva/${result.reference}?t=${token}`;
  return {
    status: result.replay ? 200 : 201,
    body: { reference: result.reference, statusUrl, statusToken: token, bookingState: result.state, replay: result.replay }
  };
}
async function getBooking(req, ctx, reference, url2) {
  const token = req.headers.get("x-status-token") ?? url2.searchParams.get("t") ?? "";
  if (!REF_RE.test(reference) || token.length < 20) throw new ApiError(404, "booking_not_found");
  const view = await ctx.store.getBookingStatus(reference, await sha256Hex(token));
  if (!view) throw new ApiError(404, "booking_not_found");
  return view;
}
async function handle(req, ctx) {
  const requestId = req.headers.get("x-request-id") ?? randomId();
  const headers = { ...cors(req, ctx), "x-request-id": requestId };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  const now = (ctx.now ?? (() => /* @__PURE__ */ new Date()))();
  const url2 = new URL(req.url);
  const idx = url2.pathname.lastIndexOf("/api/");
  const path = idx >= 0 ? url2.pathname.slice(idx + 4) : url2.pathname;
  try {
    if (ctx.rateLimiter) {
      const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "local";
      const key2 = `${ip}:${req.headers.get("x-session-id") ?? ""}`;
      if (!ctx.rateLimiter.allow(key2, now.getTime())) throw new ApiError(429, "rate_limited");
    }
    if (req.method === "GET" && path === "/config") return json(200, await getConfig(ctx), headers);
    if (req.method === "POST" && path === "/quotes") return json(201, await postQuote(req, ctx, now), headers);
    if (req.method === "POST" && path === "/pickup-suggestion") return json(200, await postPickupSuggestion(req, ctx, now), headers);
    const pm = /^\/points\/([A-Za-z0-9]{6,24})$/.exec(path);
    if (req.method === "GET" && pm) {
      const p = ctx.store.pointByCode ? await ctx.store.pointByCode(pm[1].toLowerCase()) : null;
      if (!p) throw new ApiError(404, "point_not_found");
      return json(200, p, headers);
    }
    const hm = /^\/hotels\/([A-Za-z0-9]{6,24})$/.exec(path);
    if (req.method === "GET" && hm) {
      const h = ctx.store.hotelByCode ? await ctx.store.hotelByCode(hm[1].toLowerCase()) : null;
      if (!h) throw new ApiError(404, "hotel_not_found");
      return json(200, h, headers);
    }
    if (req.method === "POST" && path === "/bookings") {
      const r = await postBooking(req, ctx, requestId);
      return json(r.status, r.body, headers);
    }
    const m = /^\/bookings\/([A-Za-z0-9-]+)$/.exec(path);
    if (req.method === "GET" && m) return json(200, await getBooking(req, ctx, m[1].toUpperCase(), url2), headers);
    const sm = /^\/bookings\/([A-Za-z0-9-]+)\/(cancel|rating|arrival|at-point)$/.exec(path);
    if (sm) {
      const reference = sm[1].toUpperCase();
      const token = req.headers.get("x-status-token") ?? "";
      if (!REF_RE.test(reference) || token.length < 20) throw new ApiError(404, "booking_not_found");
      const hash = await sha256Hex(token);
      if (sm[2] === "cancel" && req.method === "GET") return json(200, await ctx.store.cancelTerms(reference, hash), headers);
      if (sm[2] === "cancel" && req.method === "POST") {
        const body = await readJson(req);
        const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 300) || null : null;
        return json(200, await ctx.store.cancelBooking(reference, hash, reason), headers);
      }
      if (sm[2] === "rating" && req.method === "POST") {
        const body = await readJson(req);
        const comment = typeof body.comment === "string" ? body.comment.trim().slice(0, 1e3) || null : null;
        return json(200, await ctx.store.rateBooking(reference, hash, Number(body.score), comment), headers);
      }
      if (sm[2] === "at-point" && req.method === "POST" && ctx.store.atPoint) {
        const body = await readJson(req);
        const code = String(body.code ?? "").toLowerCase();
        if (!/^[a-z0-9]{6,24}$/.test(code)) throw new ApiError(404, "point_not_found");
        return json(200, await ctx.store.atPoint(reference, hash, code), headers);
      }
      if (sm[2] === "arrival" && req.method === "POST" && ctx.store.arrivalUpdate) {
        const body = await readJson(req);
        const status2 = String(body.status ?? "");
        if (!["immigration", "baggage", "outside"].includes(status2)) throw new ApiError(422, "invalid_arrival_status");
        const door = typeof body.door === "string" ? body.door.trim().slice(0, 40) || null : null;
        return json(200, await ctx.store.arrivalUpdate(reference, hash, status2, door), headers);
      }
    }
    throw new ApiError(404, "not_found");
  } catch (e) {
    if (e instanceof ApiError) {
      return json(e.status, { error: { code: e.code, message: e.message, requestId, fields: e.fields, ...e.extra } }, headers);
    }
    console.error(JSON.stringify({ level: "error", requestId, path, error: String(e?.message ?? e).slice(0, 300) }));
    return json(500, { error: { code: "internal_error", message: "Unexpected error", requestId } }, headers);
  }
}

// supabase/functions/_shared/api/supabaseStore.ts
import { createClient } from "npm:@supabase/supabase-js@2";

// supabase/functions/_shared/api/configMapping.ts
function parseDateRange(r) {
  const m = /^[[(]([^,]*),([^)\]]*)[)\]]$/.exec(r.trim());
  if (!m) throw new Error(`bad daterange ${r}`);
  return { from: m[1] || "0001-01-01", to: m[2] ? m[2] : null };
}
function rowsToConfig(op, vc, ap, zn, fr, pol) {
  const airports = ap.map((a) => ({
    id: a.id,
    iata: a.iata,
    name: a.name,
    meetingPointEs: a.meeting_point_es,
    meetingPointEn: a.meeting_point_en,
    lat: a.lat,
    lng: a.lng,
    active: a.active,
    // Per-airport settings (2 Dec); absent on databases before that migration.
    ...a.city !== void 0 ? { city: a.city } : {},
    ...a.short_name !== void 0 ? { shortName: a.short_name } : {},
    ...Array.isArray(a.aliases) ? { aliases: a.aliases } : {},
    ...a.arrival_buffer_minutes !== void 0 ? { arrivalBufferMin: a.arrival_buffer_minutes } : {},
    ...a.departure_lead_minutes !== void 0 ? { departureLeadMin: a.departure_lead_minutes } : {},
    ...a.mostly_international !== void 0 ? { mostlyInternational: a.mostly_international } : {},
    ...a.sort_order !== void 0 ? { sortOrder: a.sort_order } : {}
  }));
  const config = { ...pol.config, arrival_buffer_minutes: arrivalBuffers({ airports }, pol.config?.arrival_buffer_minutes ?? {}) };
  return {
    operatorId: op.id,
    slug: op.slug,
    name: op.name,
    timezone: op.timezone,
    demoMode: op.demo_mode,
    vehicleClasses: vc.map((v) => ({
      code: v.code,
      labelEs: v.label_es,
      labelEn: v.label_en,
      maxPassengers: v.max_passengers,
      maxLargeBags: v.max_large_bags,
      maxCarryOn: v.max_carry_on,
      maxBagUnits: v.max_bag_units,
      sortOrder: v.sort_order,
      active: v.active
    })),
    airports,
    zones: zn.map((z) => ({ id: z.id, code: z.code, name: z.name, polygon: z.polygon, active: z.active, ...z.city !== void 0 ? { city: z.city } : {} })),
    fareRules: fr.map((f) => {
      const eff = parseDateRange(String(f.effective));
      return {
        id: f.id,
        direction: f.direction,
        airportId: f.airport_id,
        zoneId: f.zone_id,
        vehicleClass: f.vehicle_class,
        rank: f.rank,
        amountMinor: Number(f.amount_minor),
        taxesMinor: Number(f.taxes_minor),
        currency: f.currency,
        estDurationMin: f.est_duration_min,
        effectiveFrom: eff.from,
        effectiveTo: eff.to,
        version: f.version,
        active: f.active,
        isDemo: f.is_demo,
        perKmMinor: f.per_km_minor == null ? null : Number(f.per_km_minor),
        minTotalMinor: f.min_total_minor == null ? null : Number(f.min_total_minor)
      };
    }),
    policy: { id: pol.id, version: pol.version, label: pol.label, isDemo: pol.is_demo, config }
  };
}

// supabase/functions/_shared/api/supabaseStore.ts
var CONFIG_TTL_MS = 6e4;
var SupabaseStore = class {
  db;
  cache = null;
  constructor(url2, serviceRoleKey) {
    this.db = createClient(url2, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  }
  async loadConfig(slug) {
    if (this.cache && this.cache.slug === slug && Date.now() - this.cache.at < CONFIG_TTL_MS) return this.cache.cfg;
    const { data: op, error } = await this.db.from("operators").select("*").eq("slug", slug).maybeSingle();
    if (error) throw error;
    if (!op) return null;
    const [vc, ap, zn, fr, pol] = await Promise.all([
      this.db.from("vehicle_classes").select("*").eq("operator_id", op.id),
      this.db.from("airports").select("*").eq("operator_id", op.id),
      this.db.from("zones").select("*").eq("operator_id", op.id),
      this.db.from("fare_rules").select("*").eq("operator_id", op.id).eq("active", true),
      this.db.from("policies").select("*").eq("operator_id", op.id).lte("effective_from", (/* @__PURE__ */ new Date()).toISOString()).order("version", { ascending: false }).limit(1).maybeSingle()
    ]);
    for (const r of [vc, ap, zn, fr, pol]) if (r.error) throw r.error;
    if (!pol.data) return null;
    const cfg = rowsToConfig(op, vc.data, ap.data, zn.data, fr.data, pol.data);
    this.cache = { at: Date.now(), slug, cfg };
    return cfg;
  }
  async insertQuote(row) {
    const j = row.journey;
    const { data, error } = await this.db.from("quotes").insert({
      operator_id: row.operatorId,
      session_hash: row.sessionHash,
      source: row.source,
      kind: row.kind,
      direction: j.direction,
      airport_id: j.airportId,
      zone_id: j.zoneId,
      vehicle_class: row.vehicleClass,
      passengers: j.passengers,
      large_bags: j.largeBags,
      carry_on: j.carryOn,
      pickup_at: j.pickupAt,
      journey: j,
      fare: row.fare,
      amount_minor: row.fare?.totalMinor ?? null,
      currency: row.fare?.currency ?? null,
      fare_rule_id: row.fare?.fareRuleId ?? null,
      fare_rule_version: row.fare?.fareRuleVersion ?? null,
      policy_id: row.policyId,
      manual_reasons: row.manualReasons,
      expires_at: row.expiresAt
    }).select("id").single();
    if (error) throw error;
    return { id: data.id };
  }
  async createBooking(a) {
    const { data, error } = await this.db.rpc("create_booking_from_quote", {
      p_operator_id: a.operatorId,
      p_quote_id: a.quoteId,
      p_session_hash: a.sessionHash,
      p_idempotency_key: a.idempotencyKey,
      p_request_hash: a.requestHash,
      p_contact: a.contact,
      p_payment_mode: a.paymentMode,
      p_notes: a.notes,
      p_status_token_hash: a.statusTokenHash,
      p_actor_id: a.actorId,
      p_flight_exception_reason: a.flightExceptionReason,
      p_request_id: a.requestId
    });
    if (error) throw mapPgError(error);
    return { bookingId: data.booking_id, reference: data.reference, state: data.state, replay: data.replay };
  }
  async hotelByCode(code) {
    const { data, error } = await this.db.rpc("hotel_by_code", { p_code: code });
    if (error) throw mapPgError(error);
    return data ?? null;
  }
  async linkReturn(bookingId, outboundReference, outboundTokenHash) {
    const { data, error } = await this.db.rpc("booking_link_return", { p_booking: bookingId, p_outbound_ref: outboundReference, p_outbound_token_hash: outboundTokenHash });
    if (error) throw mapPgError(error);
    return data === true;
  }
  async tagReferral(bookingId, code) {
    const { data, error } = await this.db.rpc("booking_set_referral", { p_booking: bookingId, p_code: code });
    if (error) throw mapPgError(error);
    return data === true;
  }
  async getBookingStatus(reference, tokenHash) {
    const { data, error } = await this.db.rpc("get_booking_status", { p_reference: reference, p_status_token_hash: tokenHash });
    if (error) throw mapPgError(error);
    return data ?? null;
  }
  async cancelTerms(reference, tokenHash) {
    const { data, error } = await this.db.rpc("passenger_cancel_preview", { p_reference: reference, p_token_hash: tokenHash });
    if (error) throw mapPgError(error);
    return data;
  }
  async cancelBooking(reference, tokenHash, reason) {
    const { data, error } = await this.db.rpc("passenger_cancel", { p_reference: reference, p_token_hash: tokenHash, p_reason: reason });
    if (error) throw mapPgError(error);
    return data;
  }
  async rateBooking(reference, tokenHash, score, comment) {
    const { data, error } = await this.db.rpc("passenger_rate", { p_reference: reference, p_token_hash: tokenHash, p_score: score, p_comment: comment });
    if (error) throw mapPgError(error);
    return data;
  }
  async pointByCode(code) {
    const { data, error } = await this.db.rpc("pickup_point_public", { p_code: code });
    if (error) throw mapPgError(error);
    return data ?? null;
  }
  async atPoint(reference, tokenHash, code) {
    const { data, error } = await this.db.rpc("passenger_at_point", { p_reference: reference, p_token_hash: tokenHash, p_code: code });
    if (error) throw mapPgError(error);
    return data;
  }
  async arrivalUpdate(reference, tokenHash, status2, door) {
    const { data, error } = await this.db.rpc("passenger_arrival", { p_reference: reference, p_token_hash: tokenHash, p_status: status2, p_door: door });
    if (error) throw mapPgError(error);
    return data;
  }
  async resolveActor(bearer, operatorId) {
    const { data, error } = await this.db.auth.getUser(bearer);
    if (error || !data?.user) return null;
    const { data: rows } = await this.db.from("memberships").select("role").eq("operator_id", operatorId).eq("user_id", data.user.id).eq("active", true);
    const roles = (rows ?? []).map((r) => r.role);
    return roles.length ? { userId: data.user.id, roles } : null;
  }
};
function mapPgError(e) {
  if (e.code === "P0001" && e.message) {
    const status2 = Number(e.details) || 422;
    return new ApiError(status2, e.message, e.hint ?? e.message);
  }
  if (e.code === "23P01") return new ApiError(409, "schedule_conflict", "Driver or vehicle already has an overlapping job.");
  return new Error(`db_error:${e.code ?? "unknown"}`);
}

// supabase/functions/api/index.ts
import { createClient as createClient2 } from "npm:@supabase/supabase-js@2";

// supabase/functions/_shared/secrets.ts
function secretSource(db2, env, ttlMs = 3e4) {
  let vault = {};
  let at = 0;
  return {
    async refresh(force = false) {
      if (!force && Date.now() - at < ttlMs) return;
      at = Date.now();
      try {
        const { data, error } = await db2.rpc("secrets_for_functions");
        if (!error && data && typeof data === "object") vault = data;
      } catch {
      }
    },
    get(name) {
      return env(name) || vault[name] || "";
    }
  };
}

// supabase/functions/_shared/geo/known.ts
function typedName(q) {
  return q.replace(/,\s*(ciudad aut[oó]noma de buenos aires|buenos aires|caba|capital federal|argentina)\b.*$/i, "").replace(/^avenida\s+/i, "").trim();
}
function withKnownPlaces(geo2, lookup) {
  return {
    ...geo2,
    async find(text) {
      const name = typedName(String(text ?? ""));
      if (name.length >= 3 && !/\d/.test(name)) {
        const hit = await lookup(name).catch(() => null);
        if (hit && Number.isFinite(hit.lat) && Number.isFinite(hit.lng)) return { label: hit.label, lat: hit.lat, lng: hit.lng };
      }
      return geo2.find(text);
    }
  };
}

// supabase/functions/_shared/flights/aviationstack.ts
function localWallToUtc(stamp, tz) {
  if (!stamp) return null;
  const m = String(stamp).match(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d))?/);
  if (!m) return null;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  if (!tz) return new Date(wall).toISOString();
  try {
    const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const off = (t2) => {
      const p = Object.fromEntries(f.formatToParts(new Date(t2)).map((x) => [x.type, x.value]));
      return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t2;
    };
    let t = wall - off(wall);
    t = wall - off(t);
    return new Date(t).toISOString();
  } catch {
    return new Date(wall).toISOString();
  }
}
var localDate = (stamp) => String(stamp ?? "").slice(0, 10);
function status(f, side) {
  const s = String(f?.flight_status ?? "");
  const leg = side === "arr" ? f?.arrival : f?.departure;
  if (s === "cancelled") return "cancelled";
  if (s === "diverted") return "diverted";
  if (s === "landed") return side === "arr" ? "landed" : "departed";
  if (s === "active") return side === "arr" ? "en_route" : "departed";
  if (s === "scheduled") return (leg?.delay ?? 0) >= 15 ? "delayed" : "scheduled";
  return "unknown";
}
function normaliseAs(f, side) {
  const leg = side === "arr" ? f?.arrival : f?.departure;
  const far = side === "arr" ? f?.departure : f?.arrival;
  const scheduled = localWallToUtc(leg?.scheduled, leg?.timezone);
  const code = f?.flight?.iata ?? (f?.airline?.iata && f?.flight?.number ? `${f.airline.iata}${f.flight.number}` : null);
  if (!code || !scheduled) return null;
  const estimated = localWallToUtc(leg?.estimated_runway ?? leg?.estimated, leg?.timezone);
  const actual = localWallToUtc(leg?.actual_runway ?? leg?.actual, leg?.timezone);
  const pretty = String(code).toUpperCase().replace(/^([A-Z0-9]{2})(\d+[A-Z]?)$/, "$1 $2");
  return {
    number: pretty,
    airline: String(f?.airline?.name ?? "").trim(),
    other: { iata: far?.iata ?? null, city: String(far?.airport ?? "") },
    scheduled,
    estimated: estimated && estimated !== scheduled ? estimated : null,
    actual,
    status: status(f, side),
    terminal: leg?.terminal ?? null,
    gate: leg?.gate ?? null,
    belt: side === "arr" ? leg?.baggage ?? null : null
  };
}
function parseBoardAs(body, dir, from, to) {
  const seen = /* @__PURE__ */ new Set();
  return (body?.data ?? []).filter((f) => !f?.flight?.codeshared).map((f) => normaliseAs(f, dir)).filter((x) => {
    if (!x) return false;
    const t = new Date(x.estimated ?? x.scheduled).getTime();
    const k = `${x.number}|${x.scheduled}`;
    if (t < from || t > to || seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((a, b) => a.scheduled.localeCompare(b.scheduled));
}
function parseFlightAs(body, wantDate) {
  return (body?.data ?? []).map((f) => {
    const n = normaliseAs(f, "arr");
    if (!n) return null;
    return { ...n, airport: f?.arrival?.iata ?? "", date: localDate(f?.arrival?.scheduled) || f?.flight_date || "" };
  }).filter((x) => !!x && (!wantDate || x.date === wantDate));
}
function parseDepartureAs(body, airport, wantDate) {
  for (const f of body?.data ?? []) {
    if (String(f?.departure?.iata ?? "").toUpperCase() !== airport.toUpperCase()) continue;
    if (wantDate && localDate(f?.departure?.scheduled) !== wantDate) continue;
    const n = normaliseAs(f, "dep");
    if (!n) continue;
    return {
      number: n.number,
      airline: n.airline,
      scheduled: n.scheduled,
      estimated: n.estimated,
      destination: f?.arrival?.iata ?? null,
      destinationCity: String(f?.arrival?.airport ?? ""),
      terminal: n.terminal
    };
  }
  return null;
}
function parseRouteAs(body) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const f of body?.data ?? []) {
    if (f?.flight?.codeshared) continue;
    const a = normaliseAs(f, "arr");
    const departs = localWallToUtc(f?.departure?.scheduled, f?.departure?.timezone);
    if (!a || !departs || seen.has(a.number)) continue;
    seen.add(a.number);
    out.push({
      number: a.number,
      airline: a.airline,
      from: String(f?.departure?.iata ?? ""),
      to: String(f?.arrival?.iata ?? ""),
      departs,
      arrives: a.scheduled
    });
  }
  return out.sort((x, y) => x.arrives.localeCompare(y.arrives));
}
function aviationStack(cfg, fetchImpl = fetch, now = () => Date.now()) {
  let scheme = "https";
  async function get(path, params) {
    const q = new URLSearchParams({ access_key: cfg.key, ...params });
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetchImpl(`${scheme}://api.aviationstack.com/v1/${path}?${q}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(1e4) });
      const body = await r.json().catch(() => null);
      const code = body?.error?.code;
      if (code === "https_access_restricted" && scheme === "https") {
        scheme = "http";
        continue;
      }
      if (code) throw new Error(`flights_provider_${code}`);
      if (!r.ok) throw new Error(`flights_provider_${r.status}`);
      return body;
    }
    throw new Error("flights_provider_unreachable");
  }
  return {
    async board(iata, dir, offsetMinutes, durationMinutes) {
      const body = await get("flights", { [dir === "arr" ? "arr_iata" : "dep_iata"]: iata.toUpperCase(), limit: "100" });
      const from = now() + offsetMinutes * 6e4, to = from + durationMinutes * 6e4;
      return parseBoardAs(body, dir, from, to);
    },
    async flight(number, date) {
      const code = number.toUpperCase().replace(/\s+/g, "");
      const body = await get("flights", { flight_iata: code, limit: "10" });
      const hit = parseFlightAs(body, date);
      if (hit.length) return hit;
      try {
        return parseFlightAs(await get("flights", { flight_iata: code, flight_date: date, limit: "10" }), date);
      } catch {
        return [];
      }
    },
    async route(dep, arr) {
      const body = await get("flights", { dep_iata: dep.toUpperCase(), arr_iata: arr.toUpperCase(), limit: "100" });
      return parseRouteAs(body);
    },
    async departure(number, airport, date) {
      const code = number.toUpperCase().replace(/\s+/g, "");
      const hit = parseDepartureAs(await get("flights", { flight_iata: code, limit: "10" }), airport, date);
      if (hit) return hit;
      try {
        return parseDepartureAs(await get("flights", { flight_iata: code, flight_date: date, limit: "10" }), airport, date);
      } catch {
        return null;
      }
    }
  };
}

// supabase/functions/api/index.ts
function serviceKey() {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (keys) {
    const first = Object.values(JSON.parse(keys))[0];
    if (first) return first;
  }
  throw new Error("missing service role / secret key");
}
var url = Deno.env.get("SUPABASE_URL");
if (!url) throw new Error("missing SUPABASE_URL");
var key = serviceKey();
var store = new SupabaseStore(url, key);
var rateLimiter = new RateLimiter(Number(Deno.env.get("RATE_LIMIT_PER_MINUTE") ?? 60), 6e4);
var statusTokenSecret = Deno.env.get("STATUS_TOKEN_SECRET") ?? `status:${key}`;
var db = createClient2(url, key, { auth: { persistSession: false } });
var SEC = secretSource(db, (k) => Deno.env.get(k) ?? "");
var geoKey = "";
var geo = null;
var avKey = "";
var flights = null;
var depCache = /* @__PURE__ */ new Map();
function cachedFlights(p) {
  return {
    ...p,
    async departure(number, airport, date) {
      const k = `${number}|${airport}|${date}`;
      const hit = depCache.get(k);
      if (hit && Date.now() - hit.at < 30 * 6e4) return hit.v;
      const v = await p.departure?.(number, airport, date) ?? null;
      if (depCache.size > 500) depCache.clear();
      depCache.set(k, { at: Date.now(), v });
      return v;
    }
  };
}
Deno.serve(async (req) => {
  await SEC.refresh();
  const gk = SEC.get("GOOGLE_MAPS_API_KEY");
  if (gk !== geoKey) {
    geoKey = gk;
    geo = gk ? withKnownPlaces(googleGeocoder(gk), async (t) => {
      const { data } = await db.rpc("known_place_find", { p_operator: null, p_text: t });
      return data?.[0] ?? null;
    }) : null;
  }
  const ak = SEC.get("AVIATIONSTACK_API_KEY");
  if (ak !== avKey) {
    avKey = ak;
    flights = ak ? cachedFlights(aviationStack({ key: ak })) : null;
    depCache.clear();
  }
  return handle(req, {
    geocoder: geo,
    flights: () => flights,
    store,
    statusTokenSecret,
    operatorSlug: Deno.env.get("OPERATOR_SLUG") ?? "soytutaxi",
    publicAppUrl: Deno.env.get("PUBLIC_APP_URL") ?? req.headers.get("origin") ?? "",
    allowedOrigins: (Deno.env.get("ALLOWED_ORIGINS") ?? "*").split(",").map((s) => s.trim()),
    rateLimiter
  });
});
