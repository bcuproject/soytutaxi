// Despacho → Cuentas: pickup-point QR codes. Put one at each airport bay, hotel door or public spot.
// Scanning it: a passenger with a trip tells the driver "I'm here" (exact point on the map); anyone else can
// book a taxi from that point.
import { useCallback, useEffect, useState } from "react";
import QRCode from "qrcode";
import { backend, CommandError, type PickupPointRow } from "../lib/backend";
import { findAddress } from "../lib/geocode";
import { useConfig } from "../pages/BookingPage";
import { Button, Input, Select } from "./ui";

const KIND_ES: Record<PickupPointRow["kind"], string> = { airport_bay: "🛬 Bahía / salida de aeropuerto", hotel: "🏨 Hotel", public: "📍 Lugar público" };
const linkFor = (code: string) => `${location.origin}${import.meta.env.BASE_URL}p/${code}`.replace(/([^:])\/\//g, "$1/");

export function PickupPointsPanel() {
  const cfg = useConfig();
  const [rows, setRows] = useState<PickupPointRow[]>([]);
  const [form, setForm] = useState({ kind: "airport_bay" as PickupPointRow["kind"], name: "", detail: "", airport: "EZE", zoneCode: "", where: "", lat: "", lng: "" });
  const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(() => backend.pickupPoints().then(setRows).catch(() => setRows([])), []);
  useEffect(() => { load(); }, [load]);

  async function save() {
    setMsg(null);
    let lat = Number(form.lat), lng = Number(form.lng);
    if ((!form.lat || !form.lng) && form.where.trim()) {
      const pt = await findAddress(form.where);
      if (pt) { lat = pt.lat; lng = pt.lng; }
    }
    if (!form.name.trim() || !Number.isFinite(lat) || !Number.isFinite(lng) || (!lat && !lng)) {
      setMsg("Poné un nombre y la ubicación (dirección, o latitud y longitud — en Google Maps: clic derecho sobre el punto)."); return;
    }
    try {
      await backend.savePickupPoint({ kind: form.kind, name: form.name.trim(), detail: form.detail.trim() || null, lat, lng,
        airport: form.kind === "airport_bay" ? form.airport : null, zoneCode: form.kind === "airport_bay" ? null : form.zoneCode || null });
      setMsg("Punto creado ✓ — imprimí el cartel con el QR.");
      setForm((f) => ({ ...f, name: "", detail: "", where: "", lat: "", lng: "" }));
      load();
    } catch (e) { setMsg(e instanceof CommandError ? e.code : String(e)); }
  }

  async function print(r: PickupPointRow) {
    const link = linkFor(r.code);
    const img = await QRCode.toDataURL(link, { margin: 1, width: 600 });
    const w = window.open("", "_blank");
    if (!w) return;
    const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(r.name)} · Traslados</title>
      <style>body{font-family:system-ui,sans-serif;text-align:center;padding:36px;color:#111}h1{font-size:34px;margin:8px 0 2px}
      h2{font-weight:500;color:#444;margin:0 0 20px}img{width:340px;height:340px}p{font-size:19px;margin:6px 0}.y{background:#f5c400;display:inline-block;padding:6px 14px;border-radius:8px;font-weight:700}</style></head>
      <body><div class="y">Traslados</div><h1>${esc(r.name)}</h1><h2>${esc(r.detail ?? "")}</h2><img src="${img}" alt="QR">
      <p><b>¿Tenés un viaje? Escaneá y tu chofer sabe que estás acá.</b></p><p><b>Have a trip? Scan and your driver knows you're here.</b></p>
      <p>¿Necesitás un taxi? Escaneá y reservá · Need a taxi? Scan to book</p>
      <p style="font-size:13px;color:#666">${esc(link)}</p><script>onload=()=>setTimeout(()=>print(),300)</script></body></html>`);
    w.document.close();
  }

  if (!cfg) return null;
  return (
    <section className="mt-8 rounded-2xl border border-ink-800 p-5" data-testid="pickup-points">
      <h2 className="text-lg font-semibold">Puntos de encuentro con QR</h2>
      <p className="mt-1 text-sm text-ink-400">Un cartel con QR en cada bahía del aeropuerto, puerta de hotel o lugar público. El pasajero con viaje lo escanea y su chofer recibe el punto exacto en el mapa; cualquiera puede reservar desde ahí.</p>

      <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as PickupPointRow["kind"] })} aria-label="Tipo">
          {(Object.keys(KIND_ES) as PickupPointRow["kind"][]).map((k) => <option key={k} value={k}>{KIND_ES[k]}</option>)}
        </Select>
        <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Nombre (ej. Bahía A3 · Ezeiza)" data-testid="pp-name" />
        <Input value={form.detail} onChange={(e) => setForm({ ...form, detail: e.target.value })} placeholder="Detalle (ej. Terminal A, puerta 5)" />
        {form.kind === "airport_bay" ? (
          <Select value={form.airport} onChange={(e) => setForm({ ...form, airport: e.target.value })} aria-label="Aeropuerto">
            {cfg.airports.map((a) => <option key={a.iata} value={a.iata}>{a.iata} · {a.name}</option>)}
          </Select>
        ) : (
          <Select value={form.zoneCode} onChange={(e) => setForm({ ...form, zoneCode: e.target.value })} aria-label="Zona">
            <option value="">Zona…</option>
            {cfg.zones.map((z) => <option key={z.code} value={z.code}>{z.name}</option>)}
          </Select>
        )}
        <Input value={form.where} onChange={(e) => setForm({ ...form, where: e.target.value })} placeholder="Dirección (para ubicarlo)" className="sm:col-span-2" />
        <Input value={form.lat} onChange={(e) => setForm({ ...form, lat: e.target.value })} placeholder="Latitud (opcional)" data-testid="pp-lat" />
        <Input value={form.lng} onChange={(e) => setForm({ ...form, lng: e.target.value })} placeholder="Longitud (opcional)" data-testid="pp-lng" />
      </div>
      <div className="mt-2 flex items-center gap-3">
        <Button onClick={save} data-testid="pp-save">Crear punto</Button>
        {msg && <span className="text-sm text-ink-200" role="status">{msg}</span>}
      </div>

      <div className="mt-5 divide-y divide-ink-800 rounded-xl border border-ink-800">
        {rows.length === 0 && <div className="p-4 text-sm text-ink-500">Todavía no hay puntos.</div>}
        {rows.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center gap-3 p-3 text-sm" data-testid="pp-row">
            <div className="min-w-0 flex-1">
              <div className="font-semibold">{KIND_ES[r.kind].split(" ")[0]} {r.name}{!r.active && <span className="ml-2 text-xs text-ink-500">(desactivado)</span>}</div>
              <div className="text-xs text-ink-400">{[r.detail, r.airport ?? r.zoneCode].filter(Boolean).join(" · ")} · {r.scans30d} avisos en 30 días</div>
              <div className="truncate font-mono text-xs text-cab-400">{linkFor(r.code)}</div>
            </div>
            <Button variant="outline" className="py-1.5 text-xs" onClick={() => print(r)}>🖨 Imprimir cartel</Button>
            <Button variant="ghost" className="py-1.5 text-xs" onClick={() => backend.savePickupPoint({ ...r, active: !r.active }).then(load)}>{r.active ? "Desactivar" : "Activar"}</Button>
          </div>
        ))}
      </div>
    </section>
  );
}
