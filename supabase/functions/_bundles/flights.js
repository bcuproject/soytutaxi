// supabase/functions/flights/index.ts
import { createClient } from "npm:@supabase/supabase-js@2";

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

// supabase/functions/_shared/flights/aerodatabox.ts
var STATUS = {
  Expected: "scheduled",
  CheckIn: "scheduled",
  Unknown: "unknown",
  Boarding: "boarding",
  GateClosed: "boarding",
  Departed: "departed",
  EnRoute: "en_route",
  Delayed: "delayed",
  Approaching: "approaching",
  Arrived: "landed",
  Canceled: "cancelled",
  CanceledUncertain: "cancelled",
  Diverted: "diverted"
};
var utc = (t) => t?.utc ? new Date(String(t.utc).replace(" ", "T").replace(/Z?$/, "Z")).toISOString() : null;
function normalise(f, side, other) {
  const scheduled = utc(side?.scheduledTime);
  if (!f?.number || !scheduled) return null;
  const estimated = utc(side?.revisedTime) ?? utc(side?.predictedTime);
  return {
    number: String(f.number).trim(),
    airline: String(f.airline?.name ?? "").trim(),
    other: { iata: other?.airport?.iata ?? null, city: String(other?.airport?.municipalityName ?? other?.airport?.shortName ?? other?.airport?.name ?? "") },
    scheduled,
    estimated: estimated && estimated !== scheduled ? estimated : null,
    actual: utc(side?.runwayTime),
    status: STATUS[String(f.status)] ?? "unknown",
    terminal: side?.terminal ?? null,
    gate: side?.gate ?? null,
    belt: side?.baggageBelt ?? null
  };
}
function parseBoard(body, dir) {
  const list = (dir === "arr" ? body?.arrivals : body?.departures) ?? [];
  return list.filter((f) => !f?.isCargo && f?.codeshareStatus !== "IsCodeshared").map((f) => dir === "arr" ? normalise(f, f.arrival ?? f.movement, f.departure ?? { airport: f.movement?.airport }) : normalise(f, f.departure ?? f.movement, f.arrival ?? { airport: f.movement?.airport })).filter((x) => !!x).sort((a, b) => a.scheduled.localeCompare(b.scheduled));
}
function parseFlight(body) {
  return (Array.isArray(body) ? body : []).map((f) => {
    const n = normalise(f, f.arrival, f.departure);
    if (!n) return null;
    const local = String(f.arrival?.scheduledTime?.local ?? "").slice(0, 10);
    return { ...n, airport: f.arrival?.airport?.iata ?? "", date: local };
  }).filter((x) => !!x);
}
function aeroDataBox(cfg, fetchImpl = fetch) {
  const base = cfg.via === "rapidapi" ? "https://aerodatabox.p.rapidapi.com" : "https://prod.api.market/api/v1/aedbx/aerodatabox";
  const headers = cfg.via === "rapidapi" ? { "x-rapidapi-key": cfg.key, "x-rapidapi-host": "aerodatabox.p.rapidapi.com" } : { "x-api-market-key": cfg.key };
  async function get(path) {
    const r = await fetchImpl(`${base}${path}`, { headers: { ...headers, accept: "application/json" }, signal: AbortSignal.timeout(1e4) });
    if (r.status === 204) return null;
    if (!r.ok) throw new Error(`flights_provider_${r.status}`);
    return await r.json();
  }
  return {
    async board(iata, dir, offsetMinutes, durationMinutes) {
      const q = new URLSearchParams({
        offsetMinutes: String(offsetMinutes),
        durationMinutes: String(durationMinutes),
        direction: dir === "arr" ? "Arrival" : "Departure",
        withLeg: "true",
        withCancelled: "true",
        withCodeshared: "false",
        withCargo: "false",
        withPrivate: "false",
        withLocation: "false"
      });
      return parseBoard(await get(`/flights/airports/iata/${encodeURIComponent(iata)}?${q}`), dir);
    },
    async flight(number, localDate2) {
      const q = new URLSearchParams({ dateLocalRole: "Arrival", withAircraftImage: "false", withLocation: "false" });
      return parseFlight(await get(`/flights/number/${encodeURIComponent(number)}/${localDate2}?${q}`));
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

// supabase/functions/_shared/flights/service.ts
var AIRPORTS = ["EZE", "AEP"];
var BOARD_TTL_S = 300;
async function cached(db2, key, now, ttlS, load) {
  const hit = await db2.get(key);
  if (hit && new Date(hit.expiresAt) > now) return { value: hit.payload, fetchedAt: hit.fetchedAt, stale: false };
  try {
    const value = await load();
    await db2.put(key, value, new Date(now.getTime() + ttlS * 1e3).toISOString());
    return { value, fetchedAt: now.toISOString(), stale: false };
  } catch (e) {
    if (hit) return { value: hit.payload, fetchedAt: hit.fetchedAt, stale: true, error: String(e.message) };
    throw e;
  }
}
async function board(db2, provider2, airport, direction, now, allowed = AIRPORTS) {
  if (!allowed.includes(airport)) throw new Error("invalid_airport");
  if (!provider2) return { airport, direction, fetchedAt: null, stale: false, flights: [], error: "flights_not_configured" };
  try {
    const r = await cached(
      db2,
      `board:${airport}:${direction}`,
      now,
      BOARD_TTL_S,
      () => provider2.board(airport, direction, direction === "arr" ? -60 : -30, 480)
    );
    return { airport, direction, fetchedAt: r.fetchedAt, stale: r.stale, flights: r.value, ...r.stale ? { error: "provider_unavailable" } : {} };
  } catch {
    return { airport, direction, fetchedAt: null, stale: false, flights: [], error: "provider_unavailable" };
  }
}
async function myFlights(db2, provider2, jobs, now) {
  const relevant = jobs.filter((j) => j.direction === "from_airport" && j.flight && j.flightDate && j.state !== "cancelled" && new Date(j.pickupAt).getTime() > now.getTime() - 3 * 36e5 && new Date(j.pickupAt).getTime() < now.getTime() + 30 * 36e5).sort((a, b) => a.pickupAt.localeCompare(b.pickupAt));
  const out = [];
  for (const j of relevant) {
    const base = { reference: j.reference, airport: j.airport, pickupAt: j.pickupAt, flight: j.flight, flightDate: j.flightDate };
    if (!provider2) {
      out.push({ ...base, info: null, fetchedAt: null, error: "flights_not_configured", shiftMinutes: null });
      continue;
    }
    const soon = Math.abs(new Date(j.pickupAt).getTime() - now.getTime()) < 6 * 36e5;
    try {
      const r = await cached(db2, `flight:${j.flight}:${j.flightDate}`, now, soon ? 180 : 1800, () => provider2.flight(j.flight, j.flightDate));
      const legs = r.value;
      const info = legs.find((l) => l.airport === j.airport) ?? legs[legs.length - 1] ?? null;
      const moved = info ? info.actual ?? info.estimated : null;
      out.push({
        ...base,
        info,
        fetchedAt: r.fetchedAt,
        shiftMinutes: info && moved ? Math.round((new Date(moved).getTime() - new Date(info.scheduled).getTime()) / 6e4) : null,
        ...r.stale ? { error: "provider_unavailable" } : !info ? { error: "flight_not_found" } : {}
      });
    } catch {
      out.push({ ...base, info: null, fetchedAt: null, error: "provider_unavailable", shiftMinutes: null });
    }
  }
  return out;
}
async function trackFlights(db2, provider2, targets, apply, now, notFound) {
  const out = { checked: 0, proposed: 0, review: 0, failed: 0, notFound: 0, error: null };
  if (!provider2) return out;
  const groups = /* @__PURE__ */ new Map();
  for (const t of targets) {
    if (t.checked_at && now.getTime() - new Date(t.checked_at).getTime() < (t.interval_minutes - 1) * 6e4) continue;
    const k = `${t.flight}|${t.local_date}`;
    groups.set(k, [...groups.get(k) ?? [], t]);
  }
  for (const [k, list] of groups) {
    const [flight, date] = k.split("|");
    let legs;
    try {
      const r = await cached(db2, `flight:${flight}:${date}`, now, Math.max(60, (list[0].interval_minutes - 1) * 60), () => provider2.flight(flight, date));
      if (r.stale) {
        out.failed++;
        out.error ??= (r.error ?? "provider_unavailable").slice(0, 200);
        continue;
      }
      legs = r.value;
    } catch (e) {
      out.failed++;
      out.error ??= String(e?.message ?? e).slice(0, 200);
      continue;
    }
    if (!legs.length && notFound) {
      for (const t of list) {
        await notFound(t.booking_id);
        out.notFound++;
      }
      continue;
    }
    for (const t of list) {
      const toUs = legs.filter((l) => l.airport === t.airport);
      const leg = toUs[0] ?? legs[legs.length - 1];
      if (!leg) continue;
      const ambiguous = toUs.length > 1 && new Set(toUs.map((l) => l.scheduled)).size > 1;
      const kind = leg.actual ? "runway_plus_taxi" : leg.estimated ? "gate" : "scheduled";
      const arrival = leg.actual ?? leg.estimated ?? leg.scheduled;
      const r = await apply(t.booking_id, leg.status, arrival, kind, toUs.length ? t.airport : leg.airport || null, ambiguous);
      out.checked++;
      if (r.outcome === "proposed") out.proposed++;
      if (r.outcome === "review") out.review++;
    }
  }
  return out;
}

// supabase/functions/flights/index.ts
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
var db = createClient(Deno.env.get("SUPABASE_URL"), serviceKey(), { auth: { persistSession: false } });
var OPERATOR = Deno.env.get("OPERATOR_SLUG") ?? "soytutaxi";
var SEC = secretSource(db, (k) => Deno.env.get(k) ?? "");
var provider = null;
var providerKey = "";
async function loadProvider() {
  await SEC.refresh();
  const av = SEC.get("AVIATIONSTACK_API_KEY"), adb = SEC.get("FLIGHTS_API_KEY");
  const key = av ? `av:${av}` : adb ? `adb:${adb}` : "";
  if (key !== providerKey) {
    providerKey = key;
    provider = av ? aviationStack({ key: av }) : adb ? aeroDataBox({ key: adb, via: SEC.get("FLIGHTS_PROVIDER") === "rapidapi" ? "rapidapi" : "apimarket" }) : null;
  }
}
var CORS = {
  "access-control-allow-origin": Deno.env.get("ALLOWED_ORIGINS") ?? "*",
  "access-control-allow-headers": "authorization, content-type, apikey, x-client-info",
  "access-control-allow-methods": "GET, POST, OPTIONS"
};
var json = (status2, body) => new Response(JSON.stringify(body), { status: status2, headers: { ...CORS, "content-type": "application/json" } });
var cache = {
  async get(key) {
    const { data } = await db.from("flight_cache").select("payload, fetched_at, expires_at").eq("key", key).maybeSingle();
    return data ? { payload: data.payload, fetchedAt: data.fetched_at, expiresAt: data.expires_at } : null;
  },
  async put(key, payload, expiresAt) {
    await db.from("flight_cache").upsert({ key, payload, fetched_at: (/* @__PURE__ */ new Date()).toISOString(), expires_at: expiresAt });
  }
};
Deno.serve(async (req) => {
  await loadProvider();
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const url = new URL(req.url);
  if (req.method === "POST" && url.pathname.endsWith("/track")) {
    const { data: ok } = await db.rpc("wa_outbox_key_ok", { p_key: req.headers.get("x-outbox-key") ?? "" });
    if (!ok) return json(401, { error: { code: "unauthenticated" } });
    const { data: targets, error } = await db.rpc("flight_tracking_targets");
    if (error) return json(500, { error: { code: "internal" } });
    const r = await trackFlights(cache, provider, targets ?? [], async (id, status2, arrival, kind, airport, ambiguous) => {
      const { data, error: e } = await db.rpc("flight_tracking_apply", {
        p_booking: id,
        p_status: status2,
        p_arrival: arrival,
        p_kind: kind,
        p_arrival_airport: airport,
        p_ambiguous: ambiguous
      });
      if (e) throw new Error(e.message);
      return data;
    }, /* @__PURE__ */ new Date(), async (id) => {
      const { error: e } = await db.rpc("flight_tracking_not_found", { p_booking: id });
      if (e) throw new Error(e.message);
    });
    if (r.checked || r.failed || r.notFound) console.log(JSON.stringify({ fn: "flights", track: r }));
    return json(200, r);
  }
  if (req.method !== "GET") return json(405, { error: { code: "method_not_allowed" } });
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!bearer) return json(401, { error: { code: "unauthenticated" } });
  const { data: u } = await db.auth.getUser(bearer);
  if (!u?.user) return json(401, { error: { code: "unauthenticated" } });
  const { data: op } = await db.from("operators").select("id").eq("slug", OPERATOR).single();
  if (!op) return json(503, { error: { code: "operator_not_configured" } });
  const [{ data: roles }, { data: driver }] = await Promise.all([
    db.from("memberships").select("role").eq("operator_id", op.id).eq("user_id", u.user.id).eq("active", true),
    db.from("drivers").select("id").eq("operator_id", op.id).eq("auth_user_id", u.user.id).eq("active", true).eq("approval_status", "approved").maybeSingle()
  ]);
  const staff = (roles ?? []).some((r) => ["admin", "dispatcher", "agent"].includes(r.role));
  if (!staff && !driver) return json(403, { error: { code: "forbidden" } });
  const now = /* @__PURE__ */ new Date();
  if (url.pathname.endsWith("/board")) {
    const airport = (url.searchParams.get("airport") ?? "EZE").toUpperCase();
    const dir = url.searchParams.get("dir") === "dep" ? "dep" : "arr";
    const { data: aps } = await db.from("airports").select("iata").eq("operator_id", op.id).eq("active", true).neq("iata", "CIU");
    const allowed = (aps ?? []).map((a) => a.iata);
    if (!allowed.includes(airport)) return json(400, { error: { code: "invalid_airport" } });
    return json(200, await board(cache, provider, airport, dir, now, allowed));
  }
  if (url.pathname.endsWith("/mine")) {
    if (!driver) return json(200, { flights: [], configured: !!provider });
    const { data: rows } = await db.from("assignments").select("state, bookings!inner(reference, direction, flight_designator, flight_local_arrival_date, agreed_pickup_at, state, airports!inner(iata))").eq("driver_id", driver.id).neq("state", "released");
    const jobs = (rows ?? []).map((r) => ({
      reference: r.bookings.reference,
      direction: r.bookings.direction,
      airport: r.bookings.airports.iata,
      flight: r.bookings.flight_designator,
      flightDate: r.bookings.flight_local_arrival_date,
      pickupAt: r.bookings.agreed_pickup_at,
      state: r.bookings.state
    }));
    return json(200, { flights: await myFlights(cache, provider, jobs, now), configured: !!provider });
  }
  return json(404, { error: { code: "not_found" } });
});
