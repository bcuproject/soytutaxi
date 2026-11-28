// Address → map point with OpenStreetMap's Nominatim (no key), limited to Buenos Aires.
export interface Pt { lat: number; lng: number; label: string }

export async function findAddress(text: string): Promise<Pt | null> {
  const t = text.trim();
  if (t.length < 4) return null;
  const q = new URLSearchParams({
    q: /buenos aires|argentina/i.test(t) ? t : `${t}, Buenos Aires, Argentina`,
    format: "json", limit: "1", countrycodes: "ar", viewbox: "-59.4,-34.0,-57.8,-35.2", bounded: "1",
  });
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?${q}`, { headers: { "Accept-Language": "es" } });
    const j = (await r.json()) as { lat: string; lon: string; display_name: string }[];
    return j[0] ? { lat: Number(j[0].lat), lng: Number(j[0].lon), label: j[0].display_name } : null;
  } catch {
    return null;
  }
}
