// Address check with Google Maps (Places + Geocoding), for the WhatsApp bot, Sofía and the website.
// It finds the exact point of the address the passenger gave, so the booking carries map coordinates
// (driver map, navigation) and the zone matches where the address really is.
// Without GOOGLE_MAPS_API_KEY nothing changes: quotes work as before, without coordinates.
import { CITY_ROAD_FACTOR, computeQuote, kmBetween } from "../domain/quote.ts";
import { zoneFor, zonesContaining } from "../domain/geo.ts";
import type { JourneyInput, OperatorConfig } from "../domain/types.ts";
import { areaOnly } from "./areas.ts";
import { airportByIata, cityOfAirport, zonesForAirport } from "../domain/airports.ts";

export interface GeoPlace {
  label: string; lat: number; lng: number;
  /** Google only knows this place with ANOTHER house number than the one said ("Gorriti 359" → Espacio Gorriti, Gorriti 3914):
   *  never used silently, only offered as "¿Quisiste decir …?". */
  differs?: boolean;
}
/** Search around another city than Buenos Aires (the airport's city): its name and a point to bias to. */
export interface Near { city: string; lat: number; lng: number }

/** The airport's city for the map search, or undefined for Buenos Aires (searched exactly as before). */
export function nearAirport(cfg: Pick<OperatorConfig, "airports">, iata: string | null | undefined): Near | undefined {
  const a = airportByIata(cfg, iata);
  const city = cityOfAirport(a);
  return a && city !== "Buenos Aires" && Number.isFinite(a.lat) && Number.isFinite(a.lng) ? { city, lat: a.lat, lng: a.lng } : undefined;
}

export interface Geocoder {
  /** `near`: the address is in that city (another airport's), not Buenos Aires. */
  find(text: string, near?: Near): Promise<GeoPlace | null>;
  /** The centre of a neighbourhood ("Recoleta"): for a drop-off given only as a neighbourhood. */
  area?(name: string): Promise<GeoPlace | null>;
  /** Up to 3 places Google offers for a text, to let the passenger choose ("¿Cuál es?"). */
  candidates?(text: string, near?: Near): Promise<GeoPlace[]>;
  /** Road distance and driving time between two points (Google Routes); null if unavailable. */
  route?(a: { lat: number; lng: number }, b: { lat: number; lng: number }): Promise<{ km: number; min: number } | null>;
}

// deno-lint-ignore no-explicit-any
type Any = any;
const BA = { latitude: -34.6037, longitude: -58.3816 };
const POI_TYPES = ["establishment", "point_of_interest", "airport", "premise", "subpremise", "transit_station", "train_station", "intersection", "lodging"];
const PLACE_TYPES = ["airport", "train_station", "transit_station", "bus_station", "subway_station", "ferry_terminal", "establishment",
  "point_of_interest", "hospital", "university", "stadium", "lodging", "shopping_mall", "tourist_attraction",
  // City trips go to squares, parks, theatres, restaurants… (1 Dec: "Plaza Serrano" wasn't accepted).
  "park", "plaza", "square", "historical_landmark", "monument", "museum", "art_gallery", "church", "place_of_worship",
  "performing_arts_theater", "movie_theater", "cultural_center", "restaurant", "bar", "cafe", "night_club", "food",
  "store", "market", "library", "school", "embassy", "city_hall", "local_government_office", "casino", "zoo",
  "amusement_park", "gym", "event_venue", "convention_center", "hotel"];
/** Whole streets, neighbourhoods, towns: too broad to be where a car picks up or drops off. */
const BROAD_TYPES = ["route", "locality", "sublocality", "sublocality_level_1", "neighborhood", "political", "administrative_area_level_1",
  "administrative_area_level_2", "country", "postal_code", "colloquial_area"];

/** Hotel, station or landmark name (no house number, not a street). */
export function looksLikePlace(q: string): boolean {
  const s = q.trim();
  return !!s && !/\d/.test(s) && !/\b(y|esquina)\b|\s&\s/i.test(s) && !/^\s*(av\.?|avenida|calle|pasaje|boulevard|bv\.?)\s/i.test(s);
}

/** A geocoding hit is only useful if it found the door (or a named place), not just the street or the city. */
export function isPrecise(q: string, top: Any): boolean {
  const types: string[] = top?.types ?? [];
  const comps: Any[] = top?.address_components ?? [];
  const hasDoor = comps.some((c) => (c.types ?? []).includes("street_number"));
  const isPoi = types.some((t) => POI_TYPES.includes(t));
  if (/\d/.test(q) && !/\by\b|\besquina\b|\s&\s/i.test(q)) {
    if (!hasDoor && !isPoi) return false;
    const want = doorOf(q);
    const got = comps.find((c) => (c.types ?? []).includes("street_number"))?.long_name;
    if (hasDoor && want && got && !String(got).split(/\D+/).includes(want) && !isPoi) return false;
    return true;
  }
  if (/\by\b|\besquina\b|\s&\s/i.test(q)) return types.includes("intersection") || hasDoor || isPoi;
  if (top?.partial_match && !isPoi) return false;
  return isPoi || hasDoor;
}

/** The house number in what was said ("Gorriti 3944, Palermo" → "3944"), or null. Argentine addresses put the
 *  number after the street, and some streets have a number in their name: "Av. 9 de Julio 1000" → "1000",
 *  "25 de Mayo 300" → "300". Floor and flat ("piso 4 depto B") and postcodes are not the door. */
export function doorOf(q: string): string | null {
  if (/\by\b|\besquina\b|\s&\s/i.test(q)) return null;
  const s = String(q).split(/\b(?:piso|p\.|dpto\.?|depto\.?|departamento|timbre|torre|unidad|of\.|oficina|apto\.?|pb)\b/i)[0]
    .replace(/\b[A-Z]\d{4}[A-Z]{0,3}\b/g, " ");
  const nums = [...s.matchAll(/\b(\d{1,5})\b(?!\s+de\s)/gi)].map((m) => m[1]);
  return nums.length ? nums[nums.length - 1] : null;
}

/** Does Google's address carry that exact house number? ("Gorriti 3944, C1172 CABA" has 3944; "Gorriti 3914" doesn't.) */
export function hasDoor(addr: string, door: string): boolean {
  return new RegExp(`(^|[^\\d])${door}([^\\d]|$)`).test(String(addr ?? "").replace(/\b[A-Z]\d{4}[A-Z]{0,3}\b/g, " "));
}

/** "Hotel Alvear, Av. Alvear 1891, C1129 CABA, Argentina" without repeating the name. */
export function placeLabel(name: string, addr: string): string {
  const tidy = (x: string) => String(x ?? "").replace(/\s+/g, " ").replace(/\s*,\s*/g, ", ").trim().replace(/^,+|,+$/g, "").trim();
  const n = tidy(name), a = tidy(addr).replace(/, Argentina$/i, "");
  if (!n) return a;
  if (!a || a.toLowerCase().startsWith(n.toLowerCase())) return a || n;
  return `${n}, ${a}`;
}

// ---------------------------------------------------------------------------------------------- does it match?
/** Lower case, no accents, Google's street abbreviations written out ("Av. Sta. Fe" = "avenida santa fe"). */
const ABBR: Record<string, string> = { av: "avenida", avda: "avenida", sta: "santa", sto: "santo", gral: "general", pres: "presidente",
  pte: "presidente", dr: "doctor", dra: "doctora", tte: "teniente", cnel: "coronel", ing: "ingeniero", cap: "capitan", mtro: "maestro",
  hno: "hermano", fray: "fray", sgto: "sargento", cmte: "comandante", alte: "almirante", bme: "bartolome" };
const fold = (x: string) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/\b([a-z]{2,5})\./g, (m, w) => (ABBR[w] ? ABBR[w] + " " : m)).replace(/\b(av|sta|gral|pte|dr|tte|cnel)\b/g, (w) => ABBR[w] ?? w);
/** Words that say nothing about which place it is. */
const GENERIC = new Set(("avenida av avda calle pasaje pje boulevard bulevar diagonal plaza plazoleta hotel hostel restaurante restaurant bar cafe "
  + "ciudad autonoma buenos aires capital federal provincia argentina caba barrio entre esquina altura numero frente cerca "
  + "del las los para desde hasta casa depto departamento piso local edificio torre terminal estacion hospital sanatorio clinica "
  + "teatro museo iglesia shopping centro street road").split(" "));
const SAID_TOWNS = /\b(tigre|olivos|vicente lopez|san isidro|martinez|acassuso|beccar|florida|munro|sarandi|avellaneda|lanus|quilmes|banfield|lomas de zamora|adrogue|moron|haedo|ramos mejia|san justo|castelar|ituzaingo|hurlingham|caseros|san martin|villa ballester|pilar|nordelta|escobar|la plata|bernal|wilde|temperley|burzaco|canning|monte grande)\b/;

/** The words of the passenger's text that name the place (street or place name), without numbers or generic words. */
export function nameWords(typed: string): string[] {
  return fold(typed).replace(/,\s*(ciudad autonoma de buenos aires|buenos aires|caba|capital federal|argentina)\b.*$/, "")
    .split(/[^a-z0-9ñ]+/).filter((w) => w.length >= 4 && !/\d/.test(w) && !GENERIC.has(w));
}

/**
 * Is Google's answer about the place the passenger named? At least one of their name words must be in Google's
 * label (allowing a typo: same first 5 letters), and a town they named must be in it. "Córdoba 1280" → "Córdoba
 * 1280, Sarandí" matches the street; "rechtsstraat 81" → "Recht Boomssloot 81" wouldn't (BlackCabUnite's rule).
 */
export function matchesTyped(typed: string, label: string): boolean {
  const l = fold(label), words = nameWords(typed);
  const town = SAID_TOWNS.exec(fold(typed))?.[1];
  if (town && !l.includes(town)) return false;
  if (!words.length) return true;
  const lw = l.split(/[^a-z0-9ñ]+/).filter(Boolean);
  // A typo is fine ("corrientez" = "corrientes"): up to 1 letter off, 2 for long words.
  return words.some((w) => lw.includes(w) || lw.some((x) => w.length >= 5 && Math.abs(x.length - w.length) <= 2 && editDistance(w, x) <= (w.length >= 8 ? 2 : 1)));
}

/**
 * A place asked for by name ("hotel Córdoba", "Sheraton") — no house number — is only that place if one of the
 * typed name words is in the found place's NAME (the label before its first comma), not merely in its street or
 * city. Addresses (with a number) and labels with no separate name keep the plain matchesTyped rule.
 */
export function matchesPlaceName(typed: string, label: string): boolean {
  if (!looksLikePlace(typed)) return true;
  const parts = String(label ?? "").split(",");
  if (parts.length < 2 || /\d/.test(parts[0])) return true;    // a plain address ("Gorriti 3944, …"): no place name
  const words = nameWords(typed.split(",")[0]);
  if (!words.length) return true;
  const nw = fold(parts[0]).split(/[^a-z0-9ñ]+/).filter(Boolean);
  return words.some((w) => nw.includes(w) || nw.some((x) => w.length >= 5 && Math.abs(x.length - w.length) <= 2 && editDistance(w, x) <= (w.length >= 8 ? 2 : 1)));
}

/** The typed place name is just the city's name plus generic words ("hotel Córdoba", "hotel Mendoza"). */
export function onlyCityName(typed: string, near?: Near): boolean {
  if (!looksLikePlace(typed)) return false;
  const words = nameWords(typed.split(",")[0]);
  const city = fold(near?.city ?? "Buenos Aires").split(/[^a-z0-9ñ]+/).filter(Boolean);
  return words.length > 0 && words.every((w) => city.includes(w));
}
/** Google's place name is what was typed (generic words like "hotel" aside): "Hotel Córdoba" = "Córdoba Hotel". */
export function sameName(typed: string, label: string): boolean {
  const key = (x: string) => fold(x).split(/[^a-z0-9ñ]+/).filter((w) => w && !GENERIC.has(w)).sort().join(" ");
  return key(typed.split(",")[0]) === key(String(label ?? "").split(",")[0]);
}

function editDistance(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
  }
  return d[b.length];
}

/**
 * Local names Google doesn't know as a place, with a searchable spot for each. 1 Dec: "Plaza Serrano" and its
 * official name "Plazoleta Julio Cortázar" both return only the street Serrano; the corner Jorge Luis Borges y Honduras
 * is the plazoleta itself (-34.5885, -58.4305, checked live).
 */
export const LOCAL_PLACES: { names: RegExp; name: string; search: string }[] = [
  { names: /^(la )?(plaza serrano|plazoleta (julio )?cortazar|plaza cortazar)\b/, name: "Plaza Serrano", search: "Jorge Luis Borges y Honduras, Ciudad Autónoma de Buenos Aires" },
];

export function localPlace(q: string): { name: string; search: string } | null {
  const t = q.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  return LOCAL_PLACES.find((p) => p.names.test(t)) ?? null;
}

export function googleGeocoder(key: string, fetchImpl: typeof fetch = fetch): Geocoder {
  let warned = "";
  function warn(what: string, status: string, msg?: string) {
    // REQUEST_DENIED usually means that API isn't switched on for the key in Google Cloud: say so once per run.
    if (warned !== `${what}:${status}`) {
      warned = `${what}:${status}`;
      console.warn(`google ${what}: ${status}${msg ? ` (${String(msg).slice(0, 160)})` : ""}`);
    }
  }
  /** Places search bias: Buenos Aires, or the other airport's city. */
  const bias = (near?: Near) => ({ circle: { center: near ? { latitude: near.lat, longitude: near.lng } : BA, radius: near ? 40_000 : 50_000 } });
  async function places(q: string, near?: Near): Promise<GeoPlace | null> {
    const r = await fetchImpl("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key, "x-goog-fieldmask": "places.displayName,places.formattedAddress,places.location,places.types" },
      body: JSON.stringify({ textQuery: q, regionCode: "ar", languageCode: "es", maxResultCount: 5, locationBias: bias(near) }),
      signal: AbortSignal.timeout(6000),
    }).catch(() => null);
    if (r && !r.ok) warn("places", String(r.status), await r.text().catch(() => ""));
    const j = r?.ok ? await r.json().catch(() => null) : null;
    const list: Any[] = (j?.places ?? []).filter((x: Any) => x.location);
    const door = doorOf(q);
    const tidy = (p: Any, differs = false): GeoPlace => ({ label: placeLabel(p.displayName?.text ?? "", p.formattedAddress ?? ""),
      lat: p.location.latitude, lng: p.location.longitude, ...(differs ? { differs: true } : {}) });
    if (door) {
      // An address with a house number: only a hit at THAT number counts (a building, hotel or the address itself).
      const same = list.find((x) => hasDoor(x.formattedAddress ?? "", door));
      if (same) return tidy(same);
      const other = list.find((x) => (x.types ?? []).some((t: string) => PLACE_TYPES.includes(t)));
      return other ? tidy(other, true) : null;
    }
    // A name (no house number): the best match that is a place people go to; else Google's best match that isn't
    // a whole street, neighbourhood or town. Misses are logged with what Google returned, to see why.
    const named = (x: Any) => matchesPlaceName(q, placeLabel(x.displayName?.text ?? "", x.formattedAddress ?? ""));
    const isPlace = (x: Any) => (x.types ?? []).some((t: string) => PLACE_TYPES.includes(t));
    const p = list.find((x: Any) => isPlace(x) && named(x))
      ?? list.find((x: Any) => isPlace(x))
      ?? list.find((x: Any) => (x.types ?? []).length > 0 && !(x.types ?? []).every((t: string) => BROAD_TYPES.includes(t)));
    if (!p) console.log(JSON.stringify({ geo: "places_miss", q: q.slice(0, 80), got: list.slice(0, 3).map((x: Any) => ({ name: x.displayName?.text ?? "", types: (x.types ?? []).slice(0, 5) })) }));
    return p ? tidy(p) : null;
  }
  async function geocode(q: string, near?: Near): Promise<GeoPlace | null> {
    const u = new URL("https://maps.googleapis.com/maps/api/geocode/json");
    const plain = (x: string) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    u.searchParams.set("address", near
      ? (plain(q).includes(plain(near.city)) || /argentina/i.test(q) ? q : `${q}, ${near.city}, Argentina`)
      : /buenos aires|argentina|caba|tigre/i.test(q) ? q : `${q}, Buenos Aires, Argentina`);
    u.searchParams.set("region", "ar");
    u.searchParams.set("components", "country:AR");
    u.searchParams.set("language", "es");
    u.searchParams.set("key", key);
    const r = await fetchImpl(u, { signal: AbortSignal.timeout(6000) }).catch(() => null);
    const j = r?.ok ? await r.json().catch(() => null) : null;
    if (!r?.ok) warn("geocode", String(r?.status ?? "no answer"));
    else if (j?.status && j.status !== "OK" && j.status !== "ZERO_RESULTS") warn("geocode", j.status, j.error_message);
    const top = j?.results?.[0];
    if (top && !isPrecise(q, top)) console.log(JSON.stringify({ geo: "geocode_imprecise", q: q.slice(0, 80), types: (top.types ?? []).slice(0, 5) }));
    if (!top || !isPrecise(q, top)) return null;
    return { label: placeLabel("", top.formatted_address), lat: top.geometry.location.lat, lng: top.geometry.location.lng };
  }
  async function route(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
    const r = await fetchImpl("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key, "x-goog-fieldmask": "routes.distanceMeters,routes.duration" },
      body: JSON.stringify({ origin: { location: { latLng: { latitude: a.lat, longitude: a.lng } } },
        destination: { location: { latLng: { latitude: b.lat, longitude: b.lng } } }, travelMode: "DRIVE", routingPreference: "TRAFFIC_UNAWARE" }),
      signal: AbortSignal.timeout(6000),
    }).catch(() => null);
    if (r && !r.ok) warn("routes", String(r.status), await r.text().catch(() => ""));
    const j = r?.ok ? await r.json().catch(() => null) : null;
    const rt = j?.routes?.[0];
    if (!rt?.distanceMeters) return null;
    return { km: rt.distanceMeters / 1000, min: Math.round(parseFloat(String(rt.duration ?? "0")) / 60) };
  }
  async function findRaw(q: string, near?: Near): Promise<GeoPlace | null> {
      const local = near ? null : localPlace(q);    // the hand-made places are all in Buenos Aires
      if (local) {
        const hit = await geocode(local.search);
        if (hit) return { ...hit, label: `${local.name}, ${hit.label}` };
      }
      if (looksLikePlace(q)) {
        const p = await places(q, near);
        if (p) return p;
      }
      // Addresses: Geocoding first; if it can't place the door (or is switched off for the key), Places — which only
      // counts a hit at the same house number, else offers its best guess as "differs".
      return (await geocode(q, near)) ?? (looksLikePlace(q) ? null : await places(q, near));
  }
  return {
    route,
    async find(text, near) {
      const q = String(text ?? "").trim().slice(0, 200);
      if (q.length < 3) return null;
      const hit = await findRaw(q, near);
      // Google answered about another street or town than the one named: only offered as "¿Quisiste decir…?".
      if (hit && !hit.differs && !matchesTyped(q, hit.label)) {
        console.log(JSON.stringify({ geo: "name_mismatch", q: q.slice(0, 80), got: hit.label.slice(0, 80) }));
        return { ...hit, differs: true };
      }
      // A hotel or place NAME must be in the found place's name, not just in its address: 3 Dec "hotel Córdoba" in
      // Córdoba became "Hostel Alvear, Gral. Alvear 158, X5000 Córdoba" because the city is in the address.
      if (hit && !hit.differs && !matchesPlaceName(q, hit.label)) {
        console.log(JSON.stringify({ geo: "place_name_mismatch", q: q.slice(0, 80), got: hit.label.slice(0, 80) }));
        return { ...hit, differs: true };
      }
      // A name that is only the city's ("hotel Córdoba" in Córdoba: NH Córdoba Urbano? NH Córdoba Panorama?) names no
      // one place: unless Google has a place with exactly that name, the passenger chooses from the list.
      if (hit && !hit.differs && onlyCityName(q, near) && !sameName(q, hit.label)) {
        console.log(JSON.stringify({ geo: "place_name_generic", q: q.slice(0, 80), got: hit.label.slice(0, 80) }));
        return { ...hit, differs: true };
      }
      return hit;
    },
    async area(name) {
      const u = new URL("https://maps.googleapis.com/maps/api/geocode/json");
      u.searchParams.set("address", `${name}, Ciudad Autónoma de Buenos Aires, Argentina`);
      u.searchParams.set("components", "country:AR");
      u.searchParams.set("language", "es");
      u.searchParams.set("key", key);
      const r = await fetchImpl(u, { signal: AbortSignal.timeout(6000) }).catch(() => null);
      const top = (r?.ok ? await r.json().catch(() => null) : null)?.results?.[0];
      if (!top?.geometry?.location) return null;
      return { label: `${name} (barrio)`, lat: top.geometry.location.lat, lng: top.geometry.location.lng };
    },
    async candidates(text, near) {
      const q = String(text ?? "").trim().slice(0, 200);
      if (q.length < 3) return [];
      const r = await fetchImpl("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key, "x-goog-fieldmask": "places.displayName,places.formattedAddress,places.location,places.types" },
        body: JSON.stringify({ textQuery: q, regionCode: "ar", languageCode: "es", maxResultCount: 6, locationBias: bias(near) }),
        signal: AbortSignal.timeout(6000),
      }).catch(() => null);
      const j = r?.ok ? await r.json().catch(() => null) : null;
      const seen = new Set<string>();
      return ((j?.places ?? []) as Any[])
        .filter((x) => x.location && (x.types ?? []).length && !(x.types ?? []).every((t: string) => BROAD_TYPES.includes(t)))
        .map((x) => ({ label: placeLabel(x.displayName?.text ?? "", x.formattedAddress ?? ""), lat: x.location.latitude, lng: x.location.longitude }))
        .filter((c) => !seen.has(c.label) && seen.add(c.label))
        .slice(0, 3);
    },
  };
}

export type QuoteResult = ReturnType<typeof computeQuote>;

/** The booking keeps what the passenger typed ("Plaza Serrano") next to Google's label: names learned from completed
 *  trips (known_places) are looked up by those words. */
function keepTyped(result: QuoteResult, side: "pickup" | "dropoff", typed: string) {
  const j = (result as { journey?: { pickup: { originalText?: string }; dropoff: { originalText?: string } } }).journey;
  if (j && typed.trim()) j[side].originalText = typed.trim().slice(0, 300);
}
export interface PlacedQuote {
  result: QuoteResult;
  /** What Google found (null: not found, or no key). */
  found: GeoPlace | null;
  /** The address is in another of our zones than the one given; the quote uses that zone. */
  zoneChangedTo: string | null;
  /** Google found it, but outside every zone we serve. */
  outsideZones: boolean;
  /** Not found as said, but Google has this place with another house number: ask "¿Quisiste decir …?". */
  suggestion?: string | null;
}

/**
 * Quote with the address checked on Google. Never blocks a booking because of the map: if the point falls in
 * another zone the quote uses that zone; if it is outside all zones the quote keeps the given zone and the
 * point is still saved (unverified) for the driver map.
 */
export async function quoteWithPlace(input: JourneyInput, cfg: OperatorConfig, opts: Parameters<typeof computeQuote>[2],
  geo: Geocoder | null, zoneName?: string, keepZone = false): Promise<PlacedQuote> {
  const plain = () => computeQuote(input, cfg, opts);
  if (!geo || !input.place?.text) return { result: plain(), found: null, zoneChangedTo: null, outsideZones: false };
  // The address is searched in the airport's city (Bariloche, Mendoza…); Buenos Aires as before. Only that city's
  // zones can take the address.
  const near = nearAirport(cfg, input.airport);
  const cityZones = zonesForAirport(cfg, input.airport);
  // A zone name helps Google with short addresses ("Honduras 5600" → in Palermo).
  const query = zoneName && !new RegExp(zoneName.split(/[ /(]/)[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(input.place.text) ? `${input.place.text}, ${zoneName}` : input.place.text;
  let found = await geo.find(query, near).catch(() => null) ?? (query !== input.place.text ? await geo.find(input.place.text, near).catch(() => null) : null);
  if (found?.differs) {      // never swap the house number silently
    return { result: plain(), found: null, zoneChangedTo: null, outsideZones: false, suggestion: found.label };
  }
  found = found ?? null;
  if (!found) return { result: plain(), found: null, zoneChangedTo: null, outsideZones: false };
  const at = { ...input, place: { text: found.label, lat: found.lat, lng: found.lng } };
  let result = computeQuote(at, cfg, opts);
  let zoneChangedTo: string | null = null, outsideZones = false;
  // A neighbourhood that isn't one of our zones ("Caballito"): the zone comes from where the address is on the map
  // (3 Dec: Gainza 1053, Caballito was refused as "no service" although it's next to Palermo).
  const unknownZone = !cfg.zones.some((z) => z.active && z.code === input.zoneCode);
  if (result.kind === "invalid" && result.errors.some((e) => e.field === "place.coordinates" || (unknownZone && e.field === "zoneCode"))) {
    // keepZone (website): the passenger chose the zone and saw its price; keep it and only save the point.
    const inside = keepZone ? [] : zonesContaining(found.lng, found.lat, cityZones);
    const nearest = keepZone || inside.length ? undefined : zoneFor(found.lng, found.lat, cityZones);
    if (inside.length) {
      zoneChangedTo = inside[0].code;
      result = computeQuote({ ...at, zoneCode: inside[0].code }, cfg, opts);
    } else if (nearest) {
      // Just past a zone's edge: priced as the nearest zone, with Google's confirmed point.
      if (nearest.code !== input.zoneCode) zoneChangedTo = nearest.code;
      result = computeQuote({ ...input, zoneCode: nearest.code, place: { text: found.label } }, cfg, opts);
      if (result.kind !== "invalid") {
        const city = result.journey.direction === "from_airport" ? result.journey.dropoff : result.journey.pickup;
        city.lat = found.lat; city.lng = found.lng; city.verified = true;
      }
    } else {
      outsideZones = !keepZone;
      result = computeQuote({ ...input, place: { text: found.label } }, cfg, opts);
      if (result.kind !== "invalid") {
        const city = result.journey.direction === "from_airport" ? result.journey.dropoff : result.journey.pickup;
        city.lat = found.lat; city.lng = found.lng; city.verified = false;
      }
    }
  }
  keepTyped(result, input.direction === "from_airport" ? "dropoff" : "pickup", input.place.text);
  return { result, found, zoneChangedTo, outsideZones };
}

/** Streets are longer than a straight line: used when Google Routes isn't available for the key. */

/**
 * City trip quote: both addresses found on the map, then the road distance between them. An address the map
 * can't place (or only at another house number) is reported so the caller can be asked again; without a map
 * key, or if the caller insists, it's a manual quote for the team.
 */
/** The centre of a neighbourhood: Google's, else the middle of the operator's zone of that name. */
async function areaCentre(name: string, cfg: OperatorConfig, geo: Geocoder): Promise<GeoPlace | null> {
  const fromGoogle = await geo.area?.(name).catch(() => null);
  if (fromGoogle) return fromGoogle;
  const zone = cfg.zones.find((z) => z.name.toLowerCase() === name.toLowerCase());
  const ring = zone?.polygon?.[0];
  if (!ring?.length) return null;
  const lng = ring.reduce((a, p) => a + p[0], 0) / ring.length, lat = ring.reduce((a, p) => a + p[1], 0) / ring.length;
  return { label: `${name} (barrio)`, lat, lng };
}

/** A place in the City of Buenos Aires: its postcode starts with C ("C1055AAP"); the Province's start with B. */
export const inCaba = (g: GeoPlace | null): g is GeoPlace =>
  !!g && /\bC\d{4}[A-Z]{0,3}\b|aut[oó]noma de buenos aires|\bCABA\b/i.test(g.label) && !/provincia de buenos aires/i.test(g.label);

/** The passenger named the city, the province or a town, so the address is searched as written. */
const NAMES_A_PLACE = /\b(buenos aires|caba|capital federal|ciudad autonoma|provincia|argentina|tigre|olivos|vicente lopez|san isidro|martinez|acassuso|beccar|florida|munro|sarandi|avellaneda|lanus|quilmes|banfield|lomas de zamora|adrogue|ezeiza|moron|haedo|ramos mejia|san justo|castelar|ituzaingo|hurlingham|caseros|san martin|villa ballester|pilar|nordelta|escobar|la plata|bernal|wilde|temperley|burzaco|canning|monte grande)\b/;

export async function quoteCity(input: JourneyInput, cfg: OperatorConfig, opts: Parameters<typeof computeQuote>[2], geo: Geocoder | null,
  confirmed = false): Promise<PlacedQuote & { dropoffFound: GeoPlace | null; dropoffSuggestion?: string | null }> {
  if (!geo) return { result: computeQuote(input, cfg, opts), found: null, dropoffFound: null, zoneChangedTo: null, outsideZones: false };
  // City trips are in the city (CABA): "Córdoba 1280" is Av. Córdoba 1280 in CABA, not Calle Córdoba in Sarandí
  // (1 Dec, "…, Buenos Aires" matched the Province). The Province is searched only if CABA has no such address,
  // or when the passenger names a town or the province themselves.
  const look = async (t: string): Promise<GeoPlace | null> => {
    const q = t.trim();
    if (q.length < 3) return null;
    const find = (x: string) => geo.find(x).catch(() => null);
    if (NAMES_A_PLACE.test(q.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""))) return find(q);
    // Google ignores ", CABA" when a street of that name exists in the Province: "Córdoba 1280, CABA" still gives
    // Calle Córdoba 1280 in Sarandí, while "Avenida Córdoba 1280, CABA" gives the city one (tested live, 1 Dec).
    // So a result only counts if it's in the city (postcode C…), then the same as "Avenida …", then the Province.
    const caba = `, Ciudad Autónoma de Buenos Aires`;
    const first = await find(`${q}${caba}`);
    if (inCaba(first)) return first;
    if (!/^(av\.?|avda\.?|avenida|calle|pasaje|pje\.?|bv\.?|boulevard|bulevar|diagonal|diag\.?)\s/i.test(q)) {
      const avenida = await find(`Avenida ${q}${caba}`);
      if (inCaba(avenida)) return avenida;
    }
    return first ?? find(`${q}, Buenos Aires`);
  };
  // A point the passenger already gave (a shared location 📍) is used as it is; only typed addresses go to the map.
  const given = (p: JourneyInput["place"] | null | undefined): GeoPlace | null =>
    p && typeof p.lat === "number" && typeof p.lng === "number" ? { label: String(p.text ?? ""), lat: p.lat, lng: p.lng } as GeoPlace : null;
  const ga = given(input.place);
  // A drop-off that is only a neighbourhood ("a Recoleta") is enough: priced to its centre (the door is sorted on the
  // way). A pickup always needs the door; the chat and Sofía ask for it before quoting.
  const dropArea = !given(input.dropoff) && input.dropoff?.text ? areaOnly(String(input.dropoff.text), cfg.zones.map((z) => z.name)) : null;
  const gb = given(input.dropoff) ?? (dropArea ? await areaCentre(dropArea, cfg, geo) : null);
  const [a, b] = await Promise.all([ga ?? look(String(input.place?.text ?? "")), gb ?? look(String(input.dropoff?.text ?? ""))]);
  const sure = (g: GeoPlace | null) => (g && !g.differs ? g : null);
  const pa = sure(a), pb = sure(b);
  if ((!pa || !pb) && !confirmed) {
    return { result: computeQuote({ ...input, distanceKm: null }, cfg, opts), found: pa, dropoffFound: pb, zoneChangedTo: null, outsideZones: false,
      suggestion: a?.differs ? a.label : null, dropoffSuggestion: b?.differs ? b.label : null };
  }
  // Distance: straight line (haversine) x 1.35 for now (owner's choice, 1 Dec). Google's road distance (geo.route,
  // Routes API) is kept in the code but not called until that API is switched on for the key.
  const km = pa && pb ? kmBetween(pa, pb) * CITY_ROAD_FACTOR : null, min: number | null = null;
  const result = computeQuote({
    ...input,
    place: pa ? { text: pa.label, lat: pa.lat, lng: pa.lng } : input.place,
    dropoff: pb ? { text: pb.label, lat: pb.lat, lng: pb.lng } : input.dropoff,
    distanceKm: km, durationMin: min,
  }, cfg, opts);
  keepTyped(result, "pickup", String(input.place?.text ?? ""));
  if (input.dropoff) keepTyped(result, "dropoff", String(input.dropoff.text ?? ""));
  return { result, found: pa, dropoffFound: pb, zoneChangedTo: null, outsideZones: false };
}
