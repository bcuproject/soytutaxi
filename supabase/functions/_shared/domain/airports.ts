// Airports are configuration (airports table), not code (2 Dec: Bariloche, Mendoza and Córdoba added as demo).
// Everything that offers, names or matches an airport goes through here, so a new airport needs only data:
// its airports row (city, short name, aliases, timings), its zones (same city) and its fare rules.
import type { Airport, OperatorConfig, Zone } from "./types.ts";

export const DEFAULT_CITY = "Buenos Aires";
/** City trips are stored against this place; it is never offered as an airport. */
export const CITY_PLACE_IATA = "CIU";

export const cityOfAirport = (a: Pick<Airport, "city"> | null | undefined): string => a?.city || DEFAULT_CITY;
export const cityOfZone = (z: Pick<Zone, "city"> | null | undefined): string => z?.city || DEFAULT_CITY;

const order = (a: Airport) => a.sortOrder ?? (a.iata === "EZE" ? 10 : a.iata === "AEP" ? 20 : 100);

/** Airports passengers can choose, in the configured order (Buenos Aires first). */
export function offeredAirports(cfg: Pick<OperatorConfig, "airports">): Airport[] {
  return cfg.airports.filter((a) => a.active && a.iata !== CITY_PLACE_IATA)
    .sort((a, b) => order(a) - order(b) || a.iata.localeCompare(b.iata));
}

export function airportByIata(cfg: Pick<OperatorConfig, "airports">, iata: string | null | undefined): Airport | undefined {
  const code = String(iata ?? "").toUpperCase();
  return code ? cfg.airports.find((a) => a.iata === code) : undefined;
}

/** The zones an airport serves: the active zones of its city. Unknown airport: every active zone. */
export function zonesForAirport(cfg: Pick<OperatorConfig, "airports" | "zones">, iata: string | null | undefined): Zone[] {
  const active = cfg.zones.filter((z) => z.active);
  const airport = airportByIata(cfg, iata);
  if (!airport) return active;
  const city = cityOfAirport(airport);
  return active.filter((z) => cityOfZone(z) === city);
}

/** Label on a WhatsApp button (≤ 20 characters). */
export function airportButton(a: Airport): string {
  return (a.shortName || (a.iata === "EZE" ? "Ezeiza (EZE)" : a.iata === "AEP" ? "Aeroparque (AEP)" : a.iata)).slice(0, 20);
}

/** "Ezeiza", "Bariloche": the short name without the code, for sentences. */
export function airportSpokenName(a: Airport): string {
  const short = a.shortName?.replace(/\s*\([A-Z]{3}\)\s*$/, "").trim();
  return short || (a.iata === "EZE" ? "Ezeiza" : a.iata === "AEP" ? "Aeroparque" : a.name);
}

/** "Ezeiza, Aeroparque, Bariloche, Mendoza o Córdoba" (es) / "… or Córdoba" (en). */
export function airportsSentence(cfg: Pick<OperatorConfig, "airports">, lang: "es" | "en"): string {
  const names = offeredAirports(cfg).map(airportSpokenName);
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} ${lang === "en" ? "or" : "o"} ${names[names.length - 1]}`;
}

/** Minutes before a departing flight we suggest leaving (Ezeiza 3 h, Aeroparque 2 h unless configured). */
export function departureLeadMinutes(a: Airport | null | undefined): number {
  if (a?.departureLeadMin) return a.departureLeadMin;
  return a?.iata === "AEP" ? 120 : 180;
}

/** Usually international flights (check-in time): configured, else Ezeiza only. */
export function mostlyInternational(a: Airport): boolean {
  return a.mostlyInternational ?? a.iata === "EZE";
}

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** An airport named in a message by one of its configured aliases (longest alias first), or null. */
export function airportFromAliases(text: string, airports: Airport[]): string | null {
  const t = norm(text);
  const pairs = airports.filter((a) => a.active && a.iata !== CITY_PLACE_IATA)
    .flatMap((a) => (a.aliases ?? []).map((al) => [norm(al), a.iata] as const))
    .filter(([al]) => al.length >= 3)
    .sort((a, b) => b[0].length - a[0].length);
  for (const [alias, iata] of pairs) if (new RegExp(`\\b${escape(alias)}\\b`).test(t)) return iata;
  return null;
}

/** Arrival wait per airport: the policy's value, else the airport's own setting. */
export function arrivalBuffers(cfg: Pick<OperatorConfig, "airports">, policy: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const a of cfg.airports) if (a.arrivalBufferMin != null) out[a.iata] = a.arrivalBufferMin;
  return { ...out, ...policy };
}

/** The airport a zone belongs to when its city has exactly one (Godoy Cruz → MDZ); Buenos Aires has two: none. */
export function airportForZone(cfg: Pick<OperatorConfig, "airports" | "zones">, zoneCode: string | null | undefined): Airport | undefined {
  const zone = cfg.zones.find((z) => z.code === zoneCode);
  if (!zone) return undefined;
  const same = offeredAirports(cfg).filter((a) => cityOfAirport(a) === cityOfZone(zone));
  return same.length === 1 ? same[0] : undefined;
}
