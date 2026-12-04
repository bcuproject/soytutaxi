// Driver rota (Despacho → Choferes → Turnos): who works each hour of the next 7 days, from every driver's weekly
// hours and time off. Same rules as dispatch (app.driver_works_at): a range that ends at or before it starts runs
// past midnight; time off always wins; a driver with no hours at all counts as available unless the policy
// requires a timetable.
import type { Timetable } from "./backend";

export interface RotaDriver { id: string; name: string; tt: Timetable | null }
export type Cell = "works" | "off" | "time_off" | "no_timetable";

const toMin = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };

/** Local wall time → UTC instant in a time zone (probing the offset; fine for Argentina, which has no DST). */
export function zonedToUtc(date: string, minutes: number, tz: string): Date {
  const guess = new Date(`${date}T00:00:00Z`);
  guess.setUTCMinutes(minutes);
  const local = new Date(guess.toLocaleString("en-US", { timeZone: tz }));
  const utc = new Date(guess.toLocaleString("en-US", { timeZone: "UTC" }));
  return new Date(guess.getTime() - (local.getTime() - utc.getTime()));
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const weekday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();

/** Does the weekly timetable cover local minute `m` of `date`? (overnight ranges belong to the day they start) */
export function onShift(tt: Timetable, date: string, m: number): boolean {
  const wd = weekday(date), prev = (wd + 6) % 7;
  return tt.shifts.some((s) => {
    const a = toMin(s.start), b = toMin(s.end);
    if (b > a) return s.weekday === wd && m >= a && m < b;
    return (s.weekday === wd && m >= a) || (s.weekday === prev && m < b);   // past midnight
  });
}

export function onTimeOff(tt: Timetable, at: Date): boolean {
  return tt.timeOff.some((o) => new Date(o.from) <= at && at < new Date(o.to));
}

/** What a driver is doing in the hour starting at local `hour` of `date`. */
export function cellAt(d: RotaDriver, date: string, hour: number, tz: string): Cell {
  const tt = d.tt;
  if (!tt || (!tt.shifts.length && !tt.timeOff.length)) return "no_timetable";
  const mid = zonedToUtc(date, hour * 60 + 30, tz);
  if (onTimeOff(tt, mid)) return "time_off";
  return onShift(tt, date, hour * 60) && onShift(tt, date, hour * 60 + 59) ? "works" : "off";
}

/** Drivers working in each hour of a day (no-timetable drivers count unless a timetable is required). */
export function coverage(drivers: RotaDriver[], date: string, tz: string, requireTimetable = false): number[] {
  return Array.from({ length: 24 }, (_, h) => drivers.filter((d) => {
    const c = cellAt(d, date, h, tz);
    return c === "works" || (c === "no_timetable" && !requireTimetable);
  }).length);
}

/** Runs of hours with nobody working: [{date, from, to}] (to = exclusive hour, 24 = midnight). */
export function gaps(drivers: RotaDriver[], dates: string[], tz: string, requireTimetable = false): { date: string; from: number; to: number }[] {
  const out: { date: string; from: number; to: number }[] = [];
  for (const date of dates) {
    const cov = coverage(drivers, date, tz, requireTimetable);
    let start = -1;
    for (let h = 0; h <= 24; h++) {
      const empty = h < 24 && cov[h] === 0;
      if (empty && start < 0) start = h;
      if (!empty && start >= 0) { out.push({ date, from: start, to: h }); start = -1; }
    }
  }
  return out;
}

/** The ranges a driver works on a date, as "05:00–14:00" (overnight ranges shown on the day they start). */
export function dayRanges(tt: Timetable | null, date: string): string[] {
  if (!tt) return [];
  const wd = weekday(date);
  return tt.shifts.filter((s) => s.weekday === wd).sort((a, b) => toMin(a.start) - toMin(b.start)).map((s) => `${s.start}–${s.end}`);
}

/** Time off that touches a local date, as "todo el día" or "hasta 14:00" / "desde 09:00". */
export function dayTimeOff(tt: Timetable | null, date: string, tz: string): { label: string; note: string | null } | null {
  if (!tt) return null;
  const start = zonedToUtc(date, 0, tz), end = zonedToUtc(addDays(date, 1), 0, tz);
  const o = tt.timeOff.find((x) => new Date(x.from) < end && new Date(x.to) > start);
  if (!o) return null;
  const f = new Date(o.from), t = new Date(o.to);
  const hm = (d: Date) => new Intl.DateTimeFormat("es-AR", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
  const label = f <= start && t >= end ? "Ausente todo el día" : f <= start ? `Ausente hasta ${hm(t)}` : t >= end ? `Ausente desde ${hm(f)}` : `Ausente ${hm(f)}–${hm(t)}`;
  return { label, note: o.note ?? null };
}
