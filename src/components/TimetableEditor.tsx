// A driver's weekly hours and time off. Used by the driver (app → Mi horario) and by staff (Despacho → Choferes).
// Trips are only offered when the WHOLE trip fits inside these hours (and outside any time off).
import { useEffect, useState } from "react";
import { CommandError, type Timetable } from "../lib/backend";
import { cx } from "../lib/format";
import { Button, Input } from "./ui";

// Monday first; weekday numbers as stored (0 = Sunday)
export const DAYS: [number, string][] = [[1, "Lunes"], [2, "Martes"], [3, "Miércoles"], [4, "Jueves"], [5, "Viernes"], [6, "Sábado"], [0, "Domingo"]];
const SHORT: Record<number, string> = { 1: "L", 2: "M", 3: "X", 4: "J", 5: "V", 6: "S", 0: "D" };
type Shift = Timetable["shifts"][number];
type Off = Timetable["timeOff"][number];

/** "L–V 05:00–14:00 · S 08:00–12:00" (or "Sin horario"). */
export function timetableSummary(t?: Timetable | null): string {
  if (!t || !t.shifts.length) return "Sin horario cargado";
  const byHours = new Map<string, number[]>();
  for (const s of t.shifts) byHours.set(`${s.start}–${s.end}`, [...(byHours.get(`${s.start}–${s.end}`) ?? []), s.weekday]);
  const order = [1, 2, 3, 4, 5, 6, 0];
  return [...byHours.entries()].map(([h, ds]) => {
    const idx = [...new Set(ds)].map((d) => order.indexOf(d)).sort((a, b) => a - b);
    const runs: string[] = [];
    for (let i = 0; i < idx.length; i++) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1] === idx[j] + 1) j++;
      runs.push(j - i >= 2 ? `${SHORT[order[idx[i]]]}–${SHORT[order[idx[j]]]}` : idx.slice(i, j + 1).map((k) => SHORT[order[k]]).join(","));
      i = j;
    }
    return `${runs.join(",")} ${h}`;
  }).join(" · ");
}

const toLocalInput = (iso: string) => {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

const ERR: Record<string, string> = {
  invalid_timetable: "Revisá los horarios: cada turno necesita hora de inicio y de fin distintas.",
  invalid_time_off: "Revisá la ausencia: el fin tiene que ser después del inicio, y en el futuro (máximo 120 días).",
  forbidden: "Solo el chofer, admin o despacho pueden cambiar este horario.",
};

export function TimetableEditor({ load, save, compact = false }: {
  load: () => Promise<Timetable>; save: (t: Timetable) => Promise<Timetable>; compact?: boolean;
}) {
  const [t, setT] = useState<Timetable | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [off, setOff] = useState<{ from: string; to: string; note: string }>({ from: "", to: "", note: "" });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load().then(setT, () => setT({ shifts: [], timeOff: [] })); }, []);
  if (!t) return <p className="text-xs text-ink-500">…</p>;

  const dayShifts = (w: number) => t.shifts.map((s, i) => ({ s, i })).filter((x) => x.s.weekday === w);
  const setShift = (i: number, patch: Partial<Shift>) => setT({ ...t, shifts: t.shifts.map((s, k) => (k === i ? { ...s, ...patch } : s)) });
  const addShift = (w: number) => setT({ ...t, shifts: [...t.shifts, { weekday: w, start: dayShifts(w).at(-1)?.s.end ?? "05:00", end: "14:00" }] });
  const removeShift = (i: number) => setT({ ...t, shifts: t.shifts.filter((_, k) => k !== i) });
  const copyWeekdays = () => {
    const mon = dayShifts(1).map((x) => x.s);
    if (!mon.length) return;
    setT({ ...t, shifts: [...t.shifts.filter((s) => s.weekday < 1 || s.weekday > 5), ...[1, 2, 3, 4, 5].flatMap((w) => mon.map((s) => ({ ...s, weekday: w })))] });
  };
  const addOff = () => {
    if (!off.from || !off.to) return;
    setT({ ...t, timeOff: [...t.timeOff, { from: new Date(off.from).toISOString(), to: new Date(off.to).toISOString(), note: off.note || null }] });
    setOff({ from: "", to: "", note: "" });
  };

  async function submit() {
    setBusy(true); setMsg(null);
    try {
      const r = await save({ shifts: t!.shifts, timeOff: t!.timeOff.map(({ from, to, note }) => ({ from, to, note })) });
      setT(r);
      setMsg({ ok: true, text: "Horario guardado ✓" });
    } catch (e) {
      const code = e instanceof CommandError ? e.code : "";
      setMsg({ ok: false, text: ERR[code] ?? (e as Error).message });
    } finally { setBusy(false); }
  }

  return (
    <div className="grid gap-4" data-testid="timetable">
      {!compact && <p className="text-xs text-ink-400">Solo te ofrecemos viajes que entran completos en tu horario. Un turno que termina antes de empezar (22:00–06:00) sigue al día siguiente.</p>}
      {t.requireTimetable === false && !t.shifts.length && (
        <p className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-200">Sin horario cargado: por ahora se te ofrecen viajes a cualquier hora.</p>
      )}
      <div className="divide-y divide-ink-800 rounded-xl border border-ink-800">
        {DAYS.map(([w, name]) => {
          const ds = dayShifts(w);
          return (
            <div key={w} className="flex flex-wrap items-center gap-2 px-3 py-2" data-testid={`day-${w}`}>
              <span className={cx("w-24 text-sm", ds.length ? "font-semibold text-white" : "text-ink-500")}>{name}</span>
              {!ds.length && <span className="text-xs text-ink-500">libre</span>}
              {ds.map(({ s, i }) => (
                <span key={i} className="flex items-center gap-1">
                  <Input type="time" value={s.start} onChange={(e) => setShift(i, { start: e.target.value })} className="w-[6.5rem] py-1.5 text-sm" aria-label={`${name} desde`} />
                  <span className="text-ink-500">–</span>
                  <Input type="time" value={s.end} onChange={(e) => setShift(i, { end: e.target.value })} className="w-[6.5rem] py-1.5 text-sm" aria-label={`${name} hasta`} />
                  {s.end <= s.start && <span className="text-[11px] text-sky-300">+1 día</span>}
                  <button type="button" onClick={() => removeShift(i)} className="px-1 text-ink-500 hover:text-red-300" aria-label="Quitar turno">✕</button>
                </span>
              ))}
              <button type="button" onClick={() => addShift(w)} className="ml-auto rounded-lg px-2 py-1 text-xs text-cab-400 hover:bg-ink-800" data-testid={`add-${w}`}>
                + {ds.length ? "otro turno" : "trabajo"}
              </button>
            </div>
          );
        })}
      </div>
      {dayShifts(1).length > 0 && (
        <button type="button" onClick={copyWeekdays} className="-mt-2 justify-self-start text-xs text-ink-400 underline">Copiar el horario del lunes a martes–viernes</button>
      )}

      <div>
        <p className="mb-2 text-sm font-semibold text-white">Ausencias</p>
        {t.timeOff.length === 0 && <p className="text-xs text-ink-500">Ninguna cargada.</p>}
        <ul className="space-y-1">
          {t.timeOff.map((o: Off, i) => (
            <li key={i} className="flex items-center justify-between gap-2 rounded-lg bg-ink-900 px-3 py-1.5 text-sm">
              <span>{new Date(o.from).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" })} → {new Date(o.to).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" })}
                {o.note && <span className="text-ink-400"> · {o.note}</span>}</span>
              <button type="button" onClick={() => setT({ ...t, timeOff: t.timeOff.filter((_, k) => k !== i) })} className="text-ink-500 hover:text-red-300" aria-label="Quitar ausencia">✕</button>
            </li>
          ))}
        </ul>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="text-xs text-ink-400">Desde<Input type="datetime-local" value={off.from} min={toLocalInput(new Date().toISOString())} onChange={(e) => setOff({ ...off, from: e.target.value })} className="py-1.5 text-sm" /></label>
          <label className="text-xs text-ink-400">Hasta<Input type="datetime-local" value={off.to} min={off.from || undefined} onChange={(e) => setOff({ ...off, to: e.target.value })} className="py-1.5 text-sm" /></label>
          <label className="text-xs text-ink-400">Motivo<Input value={off.note} onChange={(e) => setOff({ ...off, note: e.target.value })} placeholder="vacaciones, médico…" className="py-1.5 text-sm" /></label>
          <Button type="button" variant="outline" className="py-1.5 text-xs" disabled={!off.from || !off.to || off.to <= off.from} onClick={addOff}>+ Agregar ausencia</Button>
        </div>
      </div>

      {msg && <p role={msg.ok ? "status" : "alert"} className={msg.ok ? "text-sm text-emerald-300" : "text-sm text-red-300"}>{msg.text}</p>}
      <div><Button type="button" disabled={busy} onClick={submit} data-testid="timetable-save">{busy ? "Guardando…" : "Guardar horario"}</Button></div>
    </div>
  );
}
