// Despacho → Choferes → Turnos (3 Dec): the week's rota. Every driver × the next 7 days (hours and time off, as the
// drivers enter them in the app), coverage by hour with the gaps in red, and who is working right now. A row opens
// the driver's timetable to change it.
import { useCallback, useEffect, useMemo, useState } from "react";
import { backend, type AdminDriver, type Timetable } from "../lib/backend";
import { addDays, cellAt, coverage, dayRanges, dayTimeOff, gaps, type RotaDriver } from "../lib/rota";
import { cx } from "../lib/format";
import { TimetableEditor } from "./TimetableEditor";

const TZ = "America/Argentina/Buenos_Aires";
const todayLocal = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
const dayLabel = (date: string, i: number) => i === 0 ? "Hoy" : i === 1 ? "Mañana"
  : new Intl.DateTimeFormat("es-AR", { weekday: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));
const covCls = (n: number) => n === 0 ? "bg-red-500/80" : n === 1 ? "bg-amber-400/80" : "bg-emerald-500/70";
const hh = (h: number) => `${String(h % 24).padStart(2, "0")}:00`;

export function DriverRota() {
  const [drivers, setDrivers] = useState<AdminDriver[] | null>(null);
  const [tts, setTts] = useState<Record<string, Timetable>>({});
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    backend.adminDrivers().then(setDrivers, (e) => setErr((e as Error).message));
    backend.timetables().then(setTts).catch(() => {});
  }, []);
  useEffect(() => { load(); }, [load]);

  const dates = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(todayLocal(), i)), []);
  const rows: RotaDriver[] = useMemo(() => (drivers ?? []).filter((d) => d.active && d.status === "approved")
    .map((d) => ({ id: d.id, name: d.fullName, tt: tts[d.id] ?? null })), [drivers, tts]);
  const require = Object.values(tts).some((t) => t.requireTimetable);
  const holes = useMemo(() => gaps(rows, dates, TZ, require), [rows, dates, require]);
  const noTt = rows.filter((r) => !r.tt || (!r.tt.shifts.length && !r.tt.timeOff.length));

  if (err) return <p className="text-sm text-red-300">{err}</p>;
  if (!drivers) return <p className="text-sm text-ink-400">Cargando…</p>;
  // Working right now: on their hours this hour (and not away); drivers without hours aren't listed here.
  const hourNow = Number(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hourCycle: "h23" }).format(new Date()));
  const working = rows.filter((r) => cellAt(r, dates[0], hourNow, TZ) === "works");

  return (
    <div className="space-y-4" data-testid="driver-rota">
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-ink-800 bg-ink-900/60 px-4 py-3 text-sm">
        <span className="font-semibold text-white">🟢 Trabajando ahora:</span>
        {working.length ? working.map((w) => <span key={w.id} className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-emerald-200">{w.name}</span>)
          : <span className={noTt.length ? "text-ink-300" : "text-red-300"}>{noTt.length ? "nadie con horario cargado en esta hora" : "nadie en horario"}</span>}
        <span className="ml-auto text-xs text-ink-400">Los choferes cargan su horario en la app (📅 Horario). Te avisamos por WhatsApp cuando lo cambian.</span>
      </div>

      {holes.length > 0 && (
        <div className="rounded-xl border border-red-500/40 bg-red-500/5 px-4 py-3 text-sm" data-testid="rota-gaps">
          <div className="font-semibold text-red-200">🕳️ Horas sin choferes ({holes.length})</div>
          <div className="mt-1 flex flex-wrap gap-2 text-red-100">
            {holes.map((g) => <span key={`${g.date}-${g.from}`} className="rounded-md bg-red-500/15 px-2 py-0.5">
              {dayLabel(g.date, dates.indexOf(g.date))} {hh(g.from)}–{g.to === 24 ? "24:00" : hh(g.to)}</span>)}
          </div>
        </div>
      )}
      {noTt.length > 0 && (
        <p className="text-xs text-amber-300">{noTt.length} chofer(es) sin horario cargado ({noTt.map((r) => r.name).join(", ")}): {require
          ? "no reciben viajes hasta cargarlo." : "cuentan como disponibles a toda hora."}</p>
      )}

      <div className="overflow-x-auto rounded-xl border border-ink-800">
        <table className="w-full min-w-[760px] text-sm">
          <thead className="bg-ink-900 text-left text-xs uppercase tracking-wide text-ink-400">
            <tr><th className="px-3 py-2">Chofer</th>{dates.map((d, i) => <th key={d} className="px-2 py-2">{dayLabel(d, i)}</th>)}</tr>
          </thead>
          <tbody>
            <tr className="border-t border-ink-800 bg-ink-900/40">
              <td className="px-3 py-2 text-xs text-ink-400">Cobertura por hora<br /><span className="text-ink-500">🟥 0 · 🟨 1 · 🟩 2+</span></td>
              {dates.map((d) => {
                const cov = coverage(rows, d, TZ, require);
                return (
                  <td key={d} className="px-2 py-2">
                    <div className="flex h-4 gap-px" aria-label={`Cobertura ${d}`}>
                      {cov.map((n, h) => <span key={h} title={`${hh(h)} · ${n} chofer(es)`} className={cx("flex-1 rounded-[1px]", covCls(n))} />)}
                    </div>
                    <div className="mt-0.5 flex justify-between text-[9px] text-ink-500"><span>0</span><span>12</span><span>24</span></div>
                  </td>
                );
              })}
            </tr>
            {rows.map((r) => (
              <RotaRow key={r.id} r={r} dates={dates} open={open === r.id} onToggle={() => setOpen(open === r.id ? null : r.id)} onSaved={load} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RotaRow({ r, dates, open, onToggle, onSaved }: { r: RotaDriver; dates: string[]; open: boolean; onToggle: () => void; onSaved: () => void }) {
  return (
    <>
      <tr className="cursor-pointer border-t border-ink-800 hover:bg-ink-900" onClick={onToggle} data-testid="rota-row">
        <td className="px-3 py-2 font-medium text-white">{r.name}{!r.tt?.shifts.length && <span className="block text-xs font-normal text-ink-500">sin horario</span>}</td>
        {dates.map((d) => {
          const ranges = dayRanges(r.tt, d), off = dayTimeOff(r.tt, d, TZ);
          return (
            <td key={d} className="px-2 py-2 align-top text-xs">
              {off && <div className="mb-0.5 rounded bg-red-500/15 px-1 py-0.5 text-red-200" title={off.note ?? ""}>{off.label}</div>}
              {ranges.length ? ranges.map((x) => <div key={x} className="tabular-nums text-emerald-200">{x}</div>)
                : <span className="text-ink-600">{r.tt?.shifts.length ? "franco" : "—"}</span>}
            </td>
          );
        })}
      </tr>
      {open && (
        <tr className="border-t border-ink-800 bg-ink-950">
          <td colSpan={dates.length + 1} className="px-3 py-3">
            <TimetableEditor compact load={() => backend.timetable(r.id)} save={async (t) => { const x = await backend.saveTimetable(t, r.id); onSaved(); return x; }} />
          </td>
        </tr>
      )}
    </>
  );
}
