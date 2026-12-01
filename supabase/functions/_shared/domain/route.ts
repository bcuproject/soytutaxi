/**
 * The one-line route of a booking for staff screens, drivers and Sofía: "EZE → Palermo", "Palermo → AEP",
 * and for city trips "🏙️ Av. Corrientes 1659 → Puerto Madero" (or "🏙️ Palermo" when only the zone is known).
 */
export function routeLabel(r: {
  direction: string; airport?: string | null; zone?: string | null;
  pickup?: string | null; dropoff?: string | null;
}): string {
  const short = (s?: string | null) => (s ?? "").split(",")[0].trim();
  if (r.direction === "city") {
    const a = short(r.pickup) || r.zone || "Ciudad", b = short(r.dropoff);
    return b ? `🏙️ ${a} → ${b}` : `🏙️ ${a}`;
  }
  return r.direction === "from_airport" ? `${r.airport ?? ""} → ${r.zone ?? ""}` : `${r.zone ?? ""} → ${r.airport ?? ""}`;
}
