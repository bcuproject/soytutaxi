// Flight data from AviationStack, normalised to the same shape as AeroDataBox (see aerodatabox.ts).
// Quirk: AviationStack writes each airport's LOCAL time with a "+00:00" suffix; the real offset comes from
// the airport's `timezone`, so times are converted here. The free plan has no HTTPS: we try HTTPS first and
// fall back to HTTP only when the API says HTTPS isn't in the plan.
import type { RouteFlight } from "./search.ts";
import type { DepartureInfo, BoardFlight, FlightInfo, FlightProvider, FlightStatus } from "./aerodatabox.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

/** "2026-11-29T07:25:00+00:00" read as wall-clock time in `tz` → UTC ISO. */
export function localWallToUtc(stamp: string | null | undefined, tz: string | null | undefined): string | null {
  if (!stamp) return null;
  const m = String(stamp).match(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d))?/);
  if (!m) return null;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  if (!tz) return new Date(wall).toISOString();
  try {
    // Offset of tz at that moment: format the instant in tz and compare.
    const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const off = (t: number) => {
      const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
      return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t;
    };
    let t = wall - off(wall);
    t = wall - off(t); // second pass handles DST edges
    return new Date(t).toISOString();
  } catch {
    return new Date(wall).toISOString();
  }
}

const localDate = (stamp: string | null | undefined) => String(stamp ?? "").slice(0, 10);

function status(f: Any, side: "arr" | "dep"): FlightStatus {
  const s = String(f?.flight_status ?? "");
  const leg = side === "arr" ? f?.arrival : f?.departure;
  if (s === "cancelled") return "cancelled";
  if (s === "diverted") return "diverted";
  if (s === "landed") return side === "arr" ? "landed" : "departed";
  if (s === "active") return side === "arr" ? "en_route" : "departed";
  if (s === "scheduled") return (leg?.delay ?? 0) >= 15 ? "delayed" : "scheduled";
  return "unknown";
}

export function normaliseAs(f: Any, side: "arr" | "dep"): BoardFlight | null {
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
    belt: side === "arr" ? leg?.baggage ?? null : null,
  };
}

export function parseBoardAs(body: Any, dir: "arr" | "dep", from: number, to: number): BoardFlight[] {
  const seen = new Set<string>();
  return (body?.data ?? [])
    .filter((f: Any) => !f?.flight?.codeshared)
    .map((f: Any) => normaliseAs(f, dir))
    .filter((x: BoardFlight | null): x is BoardFlight => {
      if (!x) return false;
      const t = new Date(x.estimated ?? x.scheduled).getTime();
      const k = `${x.number}|${x.scheduled}`;
      if (t < from || t > to || seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a: BoardFlight, b: BoardFlight) => a.scheduled.localeCompare(b.scheduled));
}

export function parseFlightAs(body: Any, wantDate: string): FlightInfo[] {
  return (body?.data ?? []).map((f: Any) => {
    const n = normaliseAs(f, "arr");
    if (!n) return null;
    return { ...n, airport: f?.arrival?.iata ?? "", date: localDate(f?.arrival?.scheduled) || f?.flight_date || "" };
  }).filter((x: FlightInfo | null): x is FlightInfo => !!x && (!wantDate || x.date === wantDate));
}

/** The flight leaving `airport` on `wantDate` (local), from an AviationStack flights answer. */
export function parseDepartureAs(body: Any, airport: string, wantDate: string): DepartureInfo | null {
  for (const f of body?.data ?? []) {
    if (String(f?.departure?.iata ?? "").toUpperCase() !== airport.toUpperCase()) continue;
    if (wantDate && localDate(f?.departure?.scheduled) !== wantDate) continue;
    const n = normaliseAs(f, "dep");
    if (!n) continue;
    return { number: n.number, airline: n.airline, scheduled: n.scheduled, estimated: n.estimated,
             destination: f?.arrival?.iata ?? null, destinationCity: String(f?.arrival?.airport ?? ""), terminal: n.terminal };
  }
  return null;
}

/** AviationStack /flights rows for one route → one entry per operated flight (no codeshares), UTC times. */
export function parseRouteAs(body: Any): RouteFlight[] {
  const seen = new Set<string>();
  const out: RouteFlight[] = [];
  for (const f of body?.data ?? []) {
    if (f?.flight?.codeshared) continue;
    const a = normaliseAs(f, "arr");
    const departs = localWallToUtc(f?.departure?.scheduled, f?.departure?.timezone);
    if (!a || !departs || seen.has(a.number)) continue;
    seen.add(a.number);
    out.push({ number: a.number, airline: a.airline, from: String(f?.departure?.iata ?? ""), to: String(f?.arrival?.iata ?? ""),
      departs, arrives: a.scheduled });
  }
  return out.sort((x, y) => x.arrives.localeCompare(y.arrives));
}

export function aviationStack(cfg: { key: string }, fetchImpl: typeof fetch = fetch, now = () => Date.now()): FlightProvider {
  let scheme: "https" | "http" = "https";
  async function get(path: string, params: Record<string, string>) {
    const q = new URLSearchParams({ access_key: cfg.key, ...params });
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetchImpl(`${scheme}://api.aviationstack.com/v1/${path}?${q}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      const body = await r.json().catch(() => null);
      const code = body?.error?.code;
      if (code === "https_access_restricted" && scheme === "https") { scheme = "http"; continue; }
      if (code) throw new Error(`flights_provider_${code}`);
      if (!r.ok) throw new Error(`flights_provider_${r.status}`);
      return body;
    }
    throw new Error("flights_provider_unreachable");
  }
  return {
    async board(iata, dir, offsetMinutes, durationMinutes) {
      const body = await get("flights", { [dir === "arr" ? "arr_iata" : "dep_iata"]: iata.toUpperCase(), limit: "100" });
      const from = now() + offsetMinutes * 60_000, to = from + durationMinutes * 60_000;
      return parseBoardAs(body, dir, from, to);
    },
    async flight(number, date) {
      const code = number.toUpperCase().replace(/\s+/g, "");
      // Today's/yesterday's flights come from the live list; other dates from the schedule (paid plans).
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
      // Live flights on a route (today's and tomorrow's on our plan). Codeshares are left out: one row per real flight.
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
    },
  };
}
