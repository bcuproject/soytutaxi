// A driver's home address (their start point for early-morning trips) and next of kin for emergencies.
// Shown to the driver (their own) and to admins. Dispatchers never see it: only the area and drive times.
import { useEffect, useState } from "react";
import type { DriverPrivate } from "../lib/backend";
import { findAddress } from "../lib/geocode";
import { Button, Field, Input } from "./ui";

export function DriverPrivateForm({ load, save, compact = false }: {
  load: () => Promise<DriverPrivate>; save: (p: DriverPrivate) => Promise<DriverPrivate>; compact?: boolean;
}) {
  const [p, setP] = useState<DriverPrivate | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [found, setFound] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);

  useEffect(() => {
    load().then(setP, (e) => { if ((e as { code?: string }).code === "forbidden") setDenied(true); else setP({}); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);   // load once (callers pass inline functions)
  if (denied) return null;
  if (!p) return <p className="text-xs text-ink-500">…</p>;
  const set = (k: keyof DriverPrivate) => (e: { target: { value: string } }) => setP({ ...p, [k]: e.target.value });

  async function locate() {
    setFound(null); setMsg(null);
    const pt = await findAddress(p!.homeAddress ?? "");
    if (!pt) { setMsg({ ok: false, text: "No encontramos esa dirección en el mapa. Probá con calle, número y barrio." }); return; }
    setP({ ...p!, homeLat: pt.lat, homeLng: pt.lng });
    setFound(pt.label.split(",").slice(0, 3).join(","));
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setMsg(null);
    try {
      let next = p!;
      if (next.homeAddress && next.homeLat == null) {          // not located yet: try once before saving
        const pt = await findAddress(next.homeAddress);
        if (pt) next = { ...next, homeLat: pt.lat, homeLng: pt.lng };
      }
      const r = await save(next);
      setP(r); setFound(null);
      setMsg({ ok: true, text: r.homeArea ? `Guardado ✓ · zona: ${r.homeArea}` : "Guardado ✓" });
    } catch (x) {
      setMsg({ ok: false, text: (x as Error).message });
    } finally { setBusy(false); }
  }

  return (
    <form onSubmit={submit} className="grid gap-3" data-testid="driver-private">
      {!compact && <p className="text-xs text-ink-400">Solo lo ven la administración y vos. Tu domicilio sirve para darte viajes de madrugada cerca de tu casa; despacho solo ve la zona.</p>}
      <Field label="Domicilio">
        <div className="flex gap-2">
          <Input value={p.homeAddress ?? ""} onChange={(e) => setP({ ...p, homeAddress: e.target.value, homeLat: null, homeLng: null })}
            placeholder="Av. Cabildo 2100, Belgrano" autoComplete="street-address" data-testid="home-address" />
          <Button type="button" variant="outline" className="shrink-0 py-2 text-xs" onClick={locate}>📍 Ubicar</Button>
        </div>
      </Field>
      <p className="-mt-2 text-xs text-ink-500">
        {found ? `Encontrado: ${found}` : p.homeLat != null ? `📍 Ubicado en el mapa${p.homeArea ? ` · zona ${p.homeArea}` : ""}` : "Sin ubicar todavía"}
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Contacto de emergencia"><Input value={p.kinName ?? ""} onChange={set("kinName")} placeholder="Nombre" data-testid="kin-name" /></Field>
        <Field label="Teléfono"><Input type="tel" value={p.kinPhone ?? ""} onChange={set("kinPhone")} placeholder="+54 9 11 …" data-testid="kin-phone" /></Field>
        <Field label="Relación"><Input value={p.kinRelation ?? ""} onChange={set("kinRelation")} placeholder="esposa, hermano…" /></Field>
      </div>
      {msg && <p role={msg.ok ? "status" : "alert"} className={msg.ok ? "text-sm text-emerald-300" : "text-sm text-red-300"}>{msg.text}</p>}
      <div><Button type="submit" disabled={busy} data-testid="private-save">{busy ? "Guardando…" : "Guardar datos"}</Button></div>
    </form>
  );
}
