// Address check with Google Maps (Places + Geocoding), for the WhatsApp bot, Sofía and the website.
// It finds the exact point of the address the passenger gave, so the booking carries map coordinates
// (driver map, navigation) and the zone matches where the address really is.
// Without GOOGLE_MAPS_API_KEY nothing changes: quotes work as before, without coordinates.
import { CITY_ROAD_FACTOR, computeQuote, kmBetween } from "../domain/quote.ts";
import { zoneFor, zonesContaining } from "../domain/geo.ts";
import type { JourneyInput, OperatorConfig } from "../domain/types.ts";

export interface GeoPlace {
  label: string; lat: number; lng: number;
  /** Google only knows this place with ANOTHER house number than the one said ("Gorriti 359" → Espacio Gorriti, Gorriti 3914):
   *  never used silently, only offered as "¿Quisiste decir …?". */
  differs?: boolean;
}
export interface Geocoder {
  find(text: string): Promise<GeoPlace | null>;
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

export function googleGeocoder(key: string, fetchImpl: typeof fetch = fetch): Geocoder {
  let warned = "";
  function warn(what: string, status: string, msg?: string) {
    // REQUEST_DENIED usually means that API isn't switched on for the key in Google Cloud: say so once per run.
    if (warned !== `${what}:${status}`) {
      warned = `${what}:${status}`;
      console.warn(`google ${what}: ${status}${msg ? ` (${String(msg).slice(0, 160)})` : ""}`);
    }
  }
  async function places(q: string): Promise<GeoPlace | null> {
    const r = await fetchImpl("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key, "x-goog-fieldmask": "places.displayName,places.formattedAddress,places.location,places.types" },
      body: JSON.stringify({ textQuery: q, regionCode: "ar", languageCode: "es", maxResultCount: 5, locationBias: { circle: { center: BA, radius: 50_000 } } }),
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
    const p = list.find((x: Any) => (x.types ?? []).some((t: string) => PLACE_TYPES.includes(t)))
      ?? list.find((x: Any) => (x.types ?? []).length > 0 && !(x.types ?? []).every((t: string) => BROAD_TYPES.includes(t)));
    if (!p) console.log(JSON.stringify({ geo: "places_miss", q: q.slice(0, 80), got: list.slice(0, 3).map((x: Any) => ({ name: x.displayName?.text ?? "", types: (x.types ?? []).slice(0, 5) })) }));
    return p ? tidy(p) : null;
  }
  async function geocode(q: string): Promise<GeoPlace | null> {
    const u = new URL("https://maps.googleapis.com/maps/api/geocode/json");
    u.searchParams.set("address", /buenos aires|argentina|caba|tigre/i.test(q) ? q : `${q}, Buenos Aires, Argentina`);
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
  return {
    route,
    async find(text) {
      const q = String(text ?? "").trim().slice(0, 200);
      if (q.length < 3) return null;
      if (looksLikePlace(q)) {
        const p = await places(q);
        if (p) return p;
      }
      // Addresses: Geocoding first; if it can't place the door (or is switched off for the key), Places — which only
      // counts a hit at the same house number, else offers its best guess as "differs".
      return (await geocode(q)) ?? (looksLikePlace(q) ? null : await places(q));
    },
  };
}

export type QuoteResult = ReturnType<typeof computeQuote>;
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
  // A zone name helps Google with short addresses ("Honduras 5600" → in Palermo).
  const query = zoneName && !new RegExp(zoneName.split(/[ /(]/)[0], "i").test(input.place.text) ? `${input.place.text}, ${zoneName}` : input.place.text;
  let found = await geo.find(query).catch(() => null) ?? (query !== input.place.text ? await geo.find(input.place.text).catch(() => null) : null);
  if (found?.differs) {      // never swap the house number silently
    return { result: plain(), found: null, zoneChangedTo: null, outsideZones: false, suggestion: found.label };
  }
  found = found ?? null;
  if (!found) return { result: plain(), found: null, zoneChangedTo: null, outsideZones: false };
  const at = { ...input, place: { text: found.label, lat: found.lat, lng: found.lng } };
  let result = computeQuote(at, cfg, opts);
  let zoneChangedTo: string | null = null, outsideZones = false;
  if (result.kind === "invalid" && result.errors.some((e) => e.field === "place.coordinates")) {
    // keepZone (website): the passenger chose the zone and saw its price; keep it and only save the point.
    const inside = keepZone ? [] : zonesContaining(found.lng, found.lat, cfg.zones);
    const near = keepZone || inside.length ? undefined : zoneFor(found.lng, found.lat, cfg.zones);
    if (inside.length) {
      zoneChangedTo = inside[0].code;
      result = computeQuote({ ...at, zoneCode: inside[0].code }, cfg, opts);
    } else if (near) {
      // Just past a zone's edge: priced as the nearest zone, with Google's confirmed point.
      if (near.code !== input.zoneCode) zoneChangedTo = near.code;
      result = computeQuote({ ...input, zoneCode: near.code, place: { text: found.label } }, cfg, opts);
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
  return { result, found, zoneChangedTo, outsideZones };
}

/** Streets are longer than a straight line: used when Google Routes isn't available for the key. */

/**
 * City trip quote: both addresses found on the map, then the road distance between them. An address the map
 * can't place (or only at another house number) is reported so the caller can be asked again; without a map
 * key, or if the caller insists, it's a manual quote for the team.
 */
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
  const ga = given(input.place), gb = given(input.dropoff);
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
  return { result, found: pa, dropoffFound: pb, zoneChangedTo: null, outsideZones: false };
}
