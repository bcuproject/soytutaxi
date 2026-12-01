/** Special requests and "as soon as possible", shared by the WhatsApp chat and Sofía's phone tools. */
import { addMinutes, utcToLocalDate, utcToLocalTime } from "./time.ts";

export interface Needs { wheelchair?: { folding?: boolean; transfer?: boolean }; childSeat?: boolean }

/** "♿ Silla de ruedas, plegable, puede pasar al asiento · 👶 Sillita para bebé" (drivers read the Spanish one). */
export function needsText(n: Needs | null | undefined, lang: "es" | "en" = "es"): string {
  const out: string[] = [], en = lang === "en";
  if (n?.wheelchair) {
    const w = n.wheelchair;
    out.push([en ? "♿ Wheelchair" : "♿ Silla de ruedas", w.folding === true ? (en ? "folding" : "plegable") : w.folding === false ? (en ? "NOT folding" : "NO plegable") : "",
      w.transfer === true ? (en ? "can move to the seat" : "puede pasar al asiento") : w.transfer === false ? (en ? "can't move to the seat" : "no puede pasar al asiento") : ""]
      .filter(Boolean).join(", "));
  }
  if (n?.childSeat) out.push(en ? "👶 Child seat" : "👶 Sillita para bebé");
  return out.join(" · ");
}

/** A wheelchair that doesn't fold, or a passenger who can't move to the seat, needs an adapted vehicle: a person arranges it. */
export const needsAdaptedVehicle = (n: Needs | null | undefined) => n?.wheelchair?.folding === false || n?.wheelchair?.transfer === false;

/** The earliest pickup that can be booked: now + the booking notice (at least 20 min), rounded up to 5 minutes. */
export function earliestPickup(now: Date, leadMinutes: number, tz: string): { date: string; time: string } {
  const at = new Date(Math.ceil(addMinutes(now, Math.max(leadMinutes, 20)).getTime() / 300_000) * 300_000);
  return { date: utcToLocalDate(at, tz), time: utcToLocalTime(at, tz) };
}
