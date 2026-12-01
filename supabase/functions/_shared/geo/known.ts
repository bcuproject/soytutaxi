// Places learned from completed trips (table known_places, migration 043): a name the passenger typed without a
// house number ("Plaza Serrano", "la plaza de los bares") that a driver already took someone to is placed from there,
// before Google is asked. Addresses with numbers always go to Google.
import type { GeoPlace, Geocoder } from "./google.ts";

export type KnownLookup = (text: string) => Promise<{ label: string; lat: number; lng: number } | null>;

/** The words as typed, without the ", Ciudad Autónoma de Buenos Aires"-style ending and "Avenida" added for Google. */
export function typedName(q: string): string {
  return q.replace(/,\s*(ciudad aut[oó]noma de buenos aires|buenos aires|caba|capital federal|argentina)\b.*$/i, "").replace(/^avenida\s+/i, "").trim();
}

export function withKnownPlaces(geo: Geocoder, lookup: KnownLookup): Geocoder {
  return {
    ...geo,
    async find(text) {
      const name = typedName(String(text ?? ""));
      if (name.length >= 3 && !/\d/.test(name)) {
        const hit = await lookup(name).catch(() => null);
        if (hit && Number.isFinite(hit.lat) && Number.isFinite(hit.lng)) return { label: hit.label, lat: hit.lat, lng: hit.lng } as GeoPlace;
      }
      return geo.find(text);
    },
  };
}
