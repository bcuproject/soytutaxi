import type { Ring, Zone } from "./types.ts";

/** Ray-casting point-in-polygon on [lng, lat] rings (outer ring only). */
export function pointInRing(lng: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersects = (yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function pointInZone(lng: number, lat: number, zone: Zone): boolean {
  return zone.polygon.length > 0 && pointInRing(lng, lat, zone.polygon[0]);
}

/** All active zones containing the point (zones may legitimately touch or overlap at borders). */
export function zonesContaining(lng: number, lat: number, zones: Zone[]): Zone[] {
  return zones.filter((z) => z.active && pointInZone(lng, lat, z));
}

/** Distance in km from a point to a zone's edge (0 inside). Flat-earth approximation: fine at city scale. */
export function kmToZone(lng: number, lat: number, zone: Zone): number {
  if (pointInZone(lng, lat, zone)) return 0;
  const ring = zone.polygon[0] ?? [];
  const kx = 111.32 * Math.cos((lat * Math.PI) / 180), ky = 110.57;
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const ax = (ring[j][0] - lng) * kx, ay = (ring[j][1] - lat) * ky, bx = (ring[i][0] - lng) * kx, by = (ring[i][1] - lat) * ky;
    const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

/** The zone a point is in, or else the nearest active zone within `maxKm` (an address just past a zone's edge,
 *  e.g. Gorriti 3944 fifty metres south of Palermo's box). Undefined when it's really outside. */
export function zoneFor(lng: number, lat: number, zones: Zone[], maxKm = 1.5): Zone | undefined {
  const inside = zonesContaining(lng, lat, zones)[0];
  if (inside) return inside;
  let best: Zone | undefined, bestKm = Infinity;
  for (const z of zones) {
    if (!z.active || !z.polygon.length) continue;
    const km = kmToZone(lng, lat, z);
    if (km < bestKm) { bestKm = km; best = z; }
  }
  return bestKm <= maxKm ? best : undefined;
}

export function isValidLatLng(lat: unknown, lng: unknown): lat is number {
  return typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng)
    && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}
