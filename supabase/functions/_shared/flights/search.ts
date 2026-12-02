// Flights on WhatsApp (2 Dec): find the passenger's arriving flight, look up any flight's status, and search and
// "buy" airline tickets. Live data comes from the flight provider (AviationStack) where our plan has it (flights
// of today and tomorrow). What we don't have yet is SIMULATED, always labelled as such:
//  * schedules further ahead (AviationStack "future schedules" needs a higher plan),
//  * ticket offers and orders (needs a ticketing partner such as Duffel, and an agency licence),
//  * a flight's status when the provider can't answer (rate limit) — demo operators only.
// The simulation is deterministic (same route and day → same flights), so a passenger sees consistent answers.

export interface City { iata: string; name: string; en?: string; country: string; lat: number; lng: number; words: string[] }

/** Cities passengers name, with their main airport. Buenos Aires is EZE for international flights, AEP for domestic. */
export const CITIES: City[] = [
  { iata: "EZE", name: "Buenos Aires", country: "AR", lat: -34.82, lng: -58.54, words: ["buenos aires", "bs as", "bsas", "ezeiza", "capital federal", "caba"] },
  { iata: "AEP", name: "Buenos Aires (Aeroparque)", country: "AR", lat: -34.56, lng: -58.42, words: ["aeroparque", "jorge newbery"] },
  { iata: "BRC", name: "Bariloche", country: "AR", lat: -41.15, lng: -71.16, words: ["bariloche", "san carlos de bariloche"] },
  { iata: "MDZ", name: "Mendoza", country: "AR", lat: -32.83, lng: -68.79, words: ["mendoza"] },
  { iata: "COR", name: "Córdoba", country: "AR", lat: -31.32, lng: -64.21, words: ["cordoba"] },
  { iata: "SLA", name: "Salta", country: "AR", lat: -24.86, lng: -65.49, words: ["salta"] },
  { iata: "IGR", name: "Iguazú", country: "AR", lat: -25.74, lng: -54.47, words: ["iguazu", "cataratas", "puerto iguazu"] },
  { iata: "USH", name: "Ushuaia", country: "AR", lat: -54.84, lng: -68.30, words: ["ushuaia"] },
  { iata: "FTE", name: "El Calafate", country: "AR", lat: -50.28, lng: -72.05, words: ["calafate", "el calafate"] },
  { iata: "NQN", name: "Neuquén", country: "AR", lat: -38.95, lng: -68.16, words: ["neuquen"] },
  { iata: "TUC", name: "Tucumán", country: "AR", lat: -26.84, lng: -65.10, words: ["tucuman"] },
  { iata: "MDQ", name: "Mar del Plata", country: "AR", lat: -37.93, lng: -57.57, words: ["mar del plata"] },
  { iata: "ROS", name: "Rosario", country: "AR", lat: -32.90, lng: -60.79, words: ["rosario"] },
  { iata: "MVD", name: "Montevideo", country: "UY", lat: -34.84, lng: -56.03, words: ["montevideo"] },
  { iata: "PDP", name: "Punta del Este", country: "UY", lat: -34.86, lng: -55.09, words: ["punta del este"] },
  { iata: "SCL", name: "Santiago de Chile", en: "Santiago", country: "CL", lat: -33.39, lng: -70.79, words: ["santiago de chile", "santiago", "chile"] },
  { iata: "GRU", name: "São Paulo", country: "BR", lat: -23.43, lng: -46.47, words: ["sao paulo", "san pablo"] },
  { iata: "GIG", name: "Río de Janeiro", en: "Rio de Janeiro", country: "BR", lat: -22.81, lng: -43.25, words: ["rio de janeiro", "rio"] },
  { iata: "FLN", name: "Florianópolis", country: "BR", lat: -27.67, lng: -48.55, words: ["florianopolis", "floripa"] },
  { iata: "SSA", name: "Salvador de Bahía", country: "BR", lat: -12.91, lng: -38.33, words: ["salvador de bahia", "salvador", "bahia"] },
  { iata: "LIM", name: "Lima", country: "PE", lat: -12.02, lng: -77.11, words: ["lima", "peru"] },
  { iata: "BOG", name: "Bogotá", country: "CO", lat: 4.70, lng: -74.15, words: ["bogota", "colombia"] },
  { iata: "ASU", name: "Asunción", country: "PY", lat: -25.24, lng: -57.52, words: ["asuncion", "paraguay"] },
  { iata: "PTY", name: "Panamá", en: "Panama City", country: "PA", lat: 9.07, lng: -79.38, words: ["panama"] },
  { iata: "MEX", name: "Ciudad de México", en: "Mexico City", country: "MX", lat: 19.44, lng: -99.07, words: ["ciudad de mexico", "mexico df", "mexico city", "mexico"] },
  { iata: "CUN", name: "Cancún", country: "MX", lat: 21.04, lng: -86.87, words: ["cancun"] },
  { iata: "PUJ", name: "Punta Cana", country: "DO", lat: 18.57, lng: -68.36, words: ["punta cana"] },
  { iata: "MIA", name: "Miami", country: "US", lat: 25.79, lng: -80.29, words: ["miami"] },
  { iata: "JFK", name: "Nueva York", en: "New York", country: "US", lat: 40.64, lng: -73.78, words: ["nueva york", "new york", "nyc", "ny"] },
  { iata: "ATL", name: "Atlanta", country: "US", lat: 33.64, lng: -84.43, words: ["atlanta"] },
  { iata: "DFW", name: "Dallas", country: "US", lat: 32.90, lng: -97.04, words: ["dallas"] },
  { iata: "IAH", name: "Houston", country: "US", lat: 29.99, lng: -95.34, words: ["houston"] },
  { iata: "MAD", name: "Madrid", country: "ES", lat: 40.49, lng: -3.57, words: ["madrid", "espana", "spain"] },
  { iata: "BCN", name: "Barcelona", country: "ES", lat: 41.30, lng: 2.08, words: ["barcelona"] },
  { iata: "FCO", name: "Roma", en: "Rome", country: "IT", lat: 41.80, lng: 12.25, words: ["roma", "rome", "italia", "italy"] },
  { iata: "CDG", name: "París", en: "Paris", country: "FR", lat: 49.01, lng: 2.55, words: ["paris", "francia", "france"] },
  { iata: "LHR", name: "Londres", en: "London", country: "GB", lat: 51.47, lng: -0.45, words: ["londres", "london", "inglaterra", "england"] },
  { iata: "FRA", name: "Fráncfort", en: "Frankfurt", country: "DE", lat: 50.03, lng: 8.57, words: ["francfort", "frankfurt", "alemania", "germany"] },
  { iata: "AMS", name: "Ámsterdam", en: "Amsterdam", country: "NL", lat: 52.31, lng: 4.76, words: ["amsterdam", "holanda"] },
  { iata: "DOH", name: "Doha", country: "QA", lat: 25.27, lng: 51.61, words: ["doha", "qatar"] },
  { iata: "DXB", name: "Dubái", en: "Dubai", country: "AE", lat: 25.25, lng: 55.36, words: ["dubai"] },
];

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

export const cityByIata = (iata: string | null | undefined) => CITIES.find((c) => c.iata === String(iata ?? "").toUpperCase());
export const cityName = (c: City, lang: "es" | "en") => (lang === "en" && c.en) || c.name;

/** The cities named in a text, in the order they appear (longest name wins: "santiago de chile" over "santiago"). */
export function citiesIn(text: string): City[] {
  const t = ` ${norm(text)} `;
  const hits: { at: number; len: number; city: City }[] = [];
  for (const c of CITIES) {
    for (const w of [...c.words, c.iata.toLowerCase()]) {
      if (w.length < 3 && w !== c.iata.toLowerCase()) continue;
      const i = t.indexOf(` ${w} `);
      if (i >= 0 && (w !== c.iata.toLowerCase() || /\b[A-Z]{3}\b/.test(text))) hits.push({ at: i, len: w.length, city: c });
    }
  }
  hits.sort((a, b) => a.at - b.at || b.len - a.len);
  const out: City[] = [];
  let end = -1;
  for (const h of hits) {
    if (h.at < end) continue;                       // inside a longer match
    if (!out.some((c) => c.iata === h.city.iata)) out.push(h.city);
    end = h.at + h.len + 1;
  }
  return out;
}

/** "de Madrid a Ezeiza" / "a Madrid" / "from Rome to Buenos Aires": origin and destination (origin defaults to us). */
export function routeIn(text: string, home = "EZE"): { from?: City; to?: City } {
  const t = norm(text);
  const cities = citiesIn(text);
  if (!cities.length) return {};
  const fromKw = /\b(de|desde|from|saliendo de|leaving)\s+([a-z ]+)/.exec(t);
  const toKw = /\b(a|hacia|para|hasta|to|rumbo a)\s+([a-z ]+)/.exec(t);
  let from: City | undefined, to: City | undefined;
  if (cities.length >= 2) {
    [from, to] = cities;
    // "a Madrid desde Buenos Aires": the destination came first.
    if (fromKw && toKw && toKw.index < fromKw.index) [to, from] = cities;
  } else if (fromKw && citiesIn(fromKw[2]).length && !(toKw && citiesIn(toKw[2]).length && toKw.index < fromKw.index)) {
    from = cities[0];
  } else {
    to = cities[0];
  }
  if (!from && to && to.iata !== home && to.iata !== "AEP") from = cityByIata(home);
  if (!to && from && from.iata !== home && from.iata !== "AEP") to = cityByIata(home);
  return { from, to };
}

export const domestic = (a: City, b: City) => a.country === "AR" && b.country === "AR";
/** Buenos Aires' airport for a trip: Aeroparque for domestic (and Montevideo/Punta del Este), Ezeiza otherwise. */
export function buenosAiresFor(other: City): City {
  return cityByIata(other.country === "AR" || ["MVD", "PDP"].includes(other.iata) ? "AEP" : "EZE")!;
}

function km(a: City, b: City) {
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

// Small deterministic hash → numbers (same input → same "random" flights).
function seed(s: string) { let h = 2166136261; for (const ch of s) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return () => { h = Math.imul(h ^ (h >>> 15), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909); h ^= h >>> 16; return (h >>> 0) / 4294967296; }; }

const AIRLINES: Record<string, { code: string; name: string }[]> = {
  AR: [{ code: "AR", name: "Aerolíneas Argentinas" }, { code: "FO", name: "Flybondi" }, { code: "WJ", name: "JetSMART" }],
  SA: [{ code: "AR", name: "Aerolíneas Argentinas" }, { code: "LA", name: "LATAM" }, { code: "G3", name: "GOL" }, { code: "H2", name: "SKY" }, { code: "JA", name: "JetSMART" }, { code: "AV", name: "Avianca" }, { code: "CM", name: "Copa Airlines" }],
  US: [{ code: "AA", name: "American Airlines" }, { code: "DL", name: "Delta" }, { code: "UA", name: "United" }, { code: "AR", name: "Aerolíneas Argentinas" }],
  EU: [{ code: "IB", name: "Iberia" }, { code: "UX", name: "Air Europa" }, { code: "AR", name: "Aerolíneas Argentinas" }, { code: "AF", name: "Air France" }, { code: "KL", name: "KLM" }, { code: "LH", name: "Lufthansa" }, { code: "BA", name: "British Airways" }, { code: "AZ", name: "ITA Airways" }],
  ME: [{ code: "QR", name: "Qatar Airways" }, { code: "EK", name: "Emirates" }],
};
const region = (c: City) => c.country === "AR" ? "AR" : ["US"].includes(c.country) ? "US" : ["ES", "IT", "FR", "GB", "DE", "NL"].includes(c.country) ? "EU"
  : ["QA", "AE"].includes(c.country) ? "ME" : "SA";

export interface RouteFlight {
  number: string;               // "AR 1134"
  airline: string;
  from: string; to: string;     // IATA
  departs: string;              // ISO UTC
  arrives: string;              // ISO UTC
  /** Simulated (not live data): always shown to the passenger as such. */
  simulated?: boolean;
}

const pad = (n: number) => String(n).padStart(2, "0");
/** Local wall time (YYYY-MM-DD, HH:MM) in a time zone → ISO UTC (offset found by probing; fine for our zones). */
export function zonedToUtc(date: string, time: string, tz: string): string {
  const guess = new Date(`${date}T${time}:00Z`);
  const local = new Date(guess.toLocaleString("en-US", { timeZone: tz }));
  const utcAsLocal = new Date(guess.toLocaleString("en-US", { timeZone: "UTC" }));
  return new Date(guess.getTime() - (local.getTime() - utcAsLocal.getTime())).toISOString();
}
export function localParts(iso: string, tz: string): { date: string; time: string } {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

const TZ: Record<string, string> = { AR: "America/Argentina/Buenos_Aires", UY: "America/Montevideo", CL: "America/Santiago", BR: "America/Sao_Paulo",
  PE: "America/Lima", CO: "America/Bogota", PY: "America/Asuncion", PA: "America/Panama", MX: "America/Mexico_City", DO: "America/Santo_Domingo",
  US: "America/New_York", ES: "Europe/Madrid", IT: "Europe/Rome", FR: "Europe/Paris", GB: "Europe/London", DE: "Europe/Berlin", NL: "Europe/Amsterdam",
  QA: "Asia/Qatar", AE: "Asia/Dubai" };
export const tzOf = (c: City) => (c.iata === "CUN" ? "America/Cancun" : c.iata === "DFW" || c.iata === "IAH" ? "America/Chicago" : TZ[c.country] ?? "UTC");

/**
 * Simulated timetable for a route on a day (departures that day, local time at the origin): 2 to 5 flights, the
 * airlines that fly that kind of route, a plausible duration from the distance.
 */
export function simulatedRoute(from: City, to: City, date: string): RouteFlight[] {
  if (from.iata === to.iata) return [];
  const r = seed(`${from.iata}-${to.iata}-${date}`);
  const dist = km(from, to);
  const minutes = Math.round((dist / 820) * 60 + 35 + (dist > 3000 ? 30 : 0));
  const reg = region(from.country === "AR" ? to : from);
  const lines = domestic(from, to) ? AIRLINES.AR : AIRLINES[reg];
  const count = dist > 6000 ? 2 + Math.floor(r() * 2) : 3 + Math.floor(r() * 3);
  const out: RouteFlight[] = [];
  const used = new Set<string>();
  for (let i = 0; i < count; i++) {
    const al = lines[Math.floor(r() * lines.length)];
    const hour = dist > 6000 ? [9, 12, 20, 22, 23][Math.floor(r() * 5)] : 6 + Math.floor((i * 16) / count + r() * 3);
    const min = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55][Math.floor(r() * 12)];
    let num = `${al.code} ${(domestic(from, to) ? 1000 : 100) + Math.floor(r() * (domestic(from, to) ? 900 : 8900))}`;
    while (used.has(num)) num = `${al.code} ${Number(num.split(" ")[1]) + 2}`;
    used.add(num);
    const departs = zonedToUtc(date, `${pad(Math.min(hour, 23))}:${pad(min)}`, tzOf(from));
    out.push({ number: num, airline: al.name, from: from.iata, to: to.iata, departs,
      arrives: new Date(new Date(departs).getTime() + minutes * 60_000).toISOString(), simulated: true });
  }
  return out.sort((a, b) => a.departs.localeCompare(b.departs));
}

/** Flights landing at `to` on a local date (at `to`), from `from`: live first, else simulated. */
export async function arrivalsOn(from: City, to: City, date: string, live?: (dep: string, arr: string) => Promise<RouteFlight[]>):
  Promise<{ flights: RouteFlight[]; simulated: boolean }> {
  const onDay = (f: RouteFlight) => localParts(f.arrives, tzOf(to)).date === date;
  if (live) {
    try {
      const got = (await live(from.iata, to.iata)).filter(onDay);
      if (got.length) return { flights: got, simulated: false };
    } catch { /* rate limit, plan limit: simulate */ }
  }
  // Simulated: departures of that day and the day before that land on the date.
  const prev = new Date(`${date}T12:00:00Z`); prev.setUTCDate(prev.getUTCDate() - 1);
  const flights = [...simulatedRoute(from, to, prev.toISOString().slice(0, 10)), ...simulatedRoute(from, to, date)].filter(onDay);
  return { flights, simulated: true };
}

// ------------------------------------------------------------------------------------------- tickets (simulated)
export interface TicketOffer extends RouteFlight { id: string; priceMinor: number; currency: string; cabin: "economy"; bags: string }

/** Simulated fares for a route and day (per passenger), cheapest first. */
export function simulatedOffers(from: City, to: City, date: string): TicketOffer[] {
  const dist = km(from, to);
  return simulatedRoute(from, to, date).map((f, i) => {
    const r = seed(`${f.number}-${date}-fare`);
    const base = domestic(from, to) ? 45 + dist * 0.07 : 120 + dist * 0.085;
    const usd = Math.round((base * (0.8 + r() * 0.5)) / 5) * 5;
    return { ...f, id: `${f.number.replace(" ", "")}-${date}-${i}`, priceMinor: usd * 100, currency: "USD", cabin: "economy" as const,
      bags: domestic(from, to) ? "equipaje de mano" : "1 valija de 23 kg" };
  }).sort((a, b) => a.priceMinor - b.priceMinor);
}

/** A booking code that looks like an airline's (6 letters/digits), from the order id. */
export function demoPnr(id: string): string {
  const r = seed(id), abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from({ length: 6 }, () => abc[Math.floor(r() * abc.length)]).join("");
}

// ------------------------------------------------------------------------------------------------- status
export interface StatusInfo {
  flight: string; airline: string | null; from: string | null; to: string | null; date: string;
  status: string; scheduled: string | null; estimated: string | null; landed: string | null; terminal: string | null; belt: string | null;
  simulated?: boolean;
}

/**
 * Demo only: a plausible status when the provider can't answer right now (rate limit). Always marked simulated.
 * The flight lands at one of our airports from a city the airline flies to; the status follows the clock.
 */
export function simulatedStatus(number: string, date: string, now: Date, home = "EZE"): StatusInfo {
  const code = number.toUpperCase().replace(/\s+/g, "");
  const r = seed(`${code}-${date}-status`);
  const pool = CITIES.filter((c) => !["EZE", "AEP", home].includes(c.iata));
  const from = pool[Math.floor(r() * pool.length)];
  const to = cityByIata(domestic(from, cityByIata(home) ?? from) ? "AEP" : home) ?? cityByIata("EZE")!;
  const time = `${pad(5 + Math.floor(r() * 18))}:${pad([0, 10, 15, 25, 30, 40, 45, 55][Math.floor(r() * 8)])}`;
  const sched = zonedToUtc(date, time, tzOf(to));
  const delay = r() < 0.3 ? 15 + Math.floor(r() * 60) : 0;
  const eta = new Date(new Date(sched).getTime() + delay * 60_000).toISOString();
  const diff = (new Date(eta).getTime() - now.getTime()) / 60_000;
  const status = diff < -20 ? "landed" : diff < 240 ? "en_route" : delay ? "delayed" : "scheduled";
  return { flight: code.replace(/^([A-Z0-9]{2})(\d+)$/, "$1 $2"), airline: null, from: from.iata, to: to.iata, date, status,
    scheduled: time, estimated: delay ? localParts(eta, tzOf(to)).time : null, landed: status === "landed" ? localParts(eta, tzOf(to)).time : null,
    terminal: to.iata === "EZE" ? ["A", "B", "C"][Math.floor(r() * 3)] : null, belt: status === "landed" ? String(1 + Math.floor(r() * 8)) : null, simulated: true };
}
