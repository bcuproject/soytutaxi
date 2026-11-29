// Trips this browser has opened (status links), so a pickup-point QR scanned later can tell the right driver
// "I'm here" without asking for anything. Kept on this device only; light convenience, never relied on.
export interface MyTrip { ref: string; token: string; pickupAt: string }
const KEY = "stt_my_trips_v1";

export function rememberTrip(t: MyTrip) {
  try {
    const list = myTrips().filter((x) => x.ref !== t.ref);
    list.unshift(t);
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, 5)));
  } catch { /* storage blocked: fine */ }
}

/** Trips around now (12 h ago … 48 h ahead), closest first. */
export function myTrips(now = Date.now()): MyTrip[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]") as MyTrip[];
    return list.filter((t) => t && t.ref && t.token && new Date(t.pickupAt).getTime() - now > -12 * 3600_000 && new Date(t.pickupAt).getTime() - now < 48 * 3600_000)
      .sort((a, b) => Math.abs(new Date(a.pickupAt).getTime() - now) - Math.abs(new Date(b.pickupAt).getTime() - now));
  } catch { return []; }
}

export const WHATSAPP_NUMBER = "5491163692528";
