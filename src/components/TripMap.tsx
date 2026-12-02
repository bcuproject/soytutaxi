import { useEffect, useMemo, useRef, useState } from "react";
import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import type { DriverJob } from "../lib/backend";

// Driver's map: OpenFreeMap (OpenStreetMap data, Liberty style with 3D buildings) drawn with MapLibre,
// addresses found with OSM's Nominatim, route from OSRM. No keys, no usage fees.
// Shows where the driver is, the pickup (A) and the drop-off (B); in navigation view the camera
// tilts and turns with the car.

export type Pt = { lat: number; lng: number };
type Me = Pt & { heading: number | null };

const BA: Pt = { lat: -34.6037, lng: -58.3816 };
const AIRPORTS: { re: RegExp; pt: Pt }[] = [
  { re: /\bEZE\b|ezeiza/i, pt: { lat: -34.8222, lng: -58.5358 } },
  { re: /\bAEP\b|aeroparque|jorge newbery/i, pt: { lat: -34.5592, lng: -58.4156 } },
  // Other cities (demo, 2 Dec) — the airports table is the source; these are only map pins.
  { re: /\bBRC\b|teniente (luis )?candelaria/i, pt: { lat: -41.1512, lng: -71.1578 } },
  { re: /\bMDZ\b|plumerillo/i, pt: { lat: -32.8317, lng: -68.7929 } },
  { re: /\bCOR\b|taravella|pajas blancas/i, pt: { lat: -31.3236, lng: -64.2080 } },
];

// ---- addresses → coordinates (Nominatim), cached on the phone so each address is looked up once
const GEO_KEY = "stt_geo_v1";
const geoCache: Record<string, Pt | null> = (() => { try { return JSON.parse(localStorage.getItem(GEO_KEY) ?? "{}"); } catch { return {}; } })();
let geoQueue: Promise<unknown> = Promise.resolve();

export async function geocode(label: string): Promise<Pt | null> {
  const key = label.trim().toLowerCase();
  if (!key) return null;
  if (key in geoCache) return geoCache[key];
  const airport = AIRPORTS.find((a) => a.re.test(label));
  if (airport) return airport.pt;
  // Nominatim allows one request per second: queue them.
  const run = geoQueue.then(async () => {
    const q = new URLSearchParams({
      q: /buenos aires|argentina/i.test(label) ? label : `${label}, Buenos Aires, Argentina`,
      format: "json", limit: "1", countrycodes: "ar", viewbox: "-59.2,-34.2,-57.9,-35.1", bounded: "1",
    });
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?${q}`, { headers: { "Accept-Language": "es" } });
      const j = (await r.json()) as { lat: string; lon: string }[];
      const pt = j[0] ? { lat: Number(j[0].lat), lng: Number(j[0].lon) } : null;
      geoCache[key] = pt;
      try { localStorage.setItem(GEO_KEY, JSON.stringify(geoCache)); } catch { /* full */ }
      return pt;
    } catch { return null; }
    finally { await new Promise((res) => setTimeout(res, 1100)); }
  });
  geoQueue = run;
  return run;
}

function usePoint(place: DriverJob["pickup"] | undefined): Pt | null {
  const [pt, setPt] = useState<Pt | null>(null);
  const label = place?.label ?? "";
  const lat = place?.lat, lng = place?.lng;
  useEffect(() => {
    if (lat != null && lng != null) { setPt({ lat, lng }); return; }
    let live = true;
    setPt(null);
    if (label) geocode(label).then((p) => { if (live) setPt(p); });
    return () => { live = false; };
  }, [label, lat, lng]);
  return pt;
}

// ---- route (OSRM on OpenStreetMap data)
type Route = { line: [number, number][]; km: number; min: number }; // line is [lng, lat]
async function route(a: Pt, b: Pt): Promise<Route | null> {
  try {
    const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=full&geometries=geojson`);
    const j = await r.json();
    const rt = j.routes?.[0];
    if (!rt) return null;
    return { line: rt.geometry.coordinates as [number, number][], km: rt.distance / 1000, min: rt.duration / 60 };
  } catch { return null; }
}
const meters = (a: Pt, b: Pt) => {
  const R = 6371e3, r = Math.PI / 180;
  const x = (b.lng - a.lng) * r * Math.cos(((a.lat + b.lat) / 2) * r), y = (b.lat - a.lat) * r;
  return Math.sqrt(x * x + y * y) * R;
};

// ---- markers (plain elements, kept upright on the tilted map)
function pinEl(text: string): HTMLDivElement {
  const el = document.createElement("div");
  el.style.cssText = "width:30px;height:30px;border-radius:50% 50% 50% 0;transform-origin:center;border:2px solid #0a0a0a;box-shadow:0 2px 6px rgba(0,0,0,.5);display:grid;place-items:center";
  el.innerHTML = `<span style="font:800 13px Inter,system-ui;color:#0a0a0a">${text}</span>`;
  const wrap = document.createElement("div");
  wrap.appendChild(el);
  return wrap;
}
function setPinColor(wrap: HTMLElement, bg: string) {
  const el = wrap.firstChild as HTMLElement;
  el.style.background = bg; el.style.transform = "rotate(-45deg)";
  (el.firstChild as HTMLElement).style.transform = "rotate(45deg)";
}
/** The driver: a Buenos Aires taxi seen from above (black body, yellow roof), nose pointing where the car goes. */
export function taxiEl(size = 40): HTMLDivElement {
  const el = document.createElement("div");
  el.style.cssText = `width:${size}px;height:${size}px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.6))`;
  el.innerHTML = `<svg viewBox="0 0 40 40" width="${size}" height="${size}" aria-label="Tu auto">
    <circle cx="20" cy="20" r="19" fill="rgba(245,196,0,.18)" stroke="rgba(245,196,0,.55)" stroke-width="1"/>
    <rect x="12.5" y="6" width="15" height="28" rx="6" fill="#111" stroke="#f5c400" stroke-width="1.6"/>
    <path d="M14.5 13.5 Q20 10.5 25.5 13.5 L24.6 17 Q20 15.6 15.4 17 Z" fill="#7cc4ff"/>
    <rect x="14.6" y="18" width="10.8" height="8.5" rx="2" fill="#f5c400"/>
    <path d="M15.4 28.5 Q20 30 24.6 28.5 L25.2 31 Q20 32.6 14.8 31 Z" fill="#7cc4ff" opacity=".8"/>
    <circle cx="15.2" cy="7.6" r="1.3" fill="#fff8d0"/><circle cx="24.8" cy="7.6" r="1.3" fill="#fff8d0"/>
    <path d="M20 0.8 L23 5 L17 5 Z" fill="#f5c400"/>
  </svg>`;
  return el;
}
const meEl = () => taxiEl(40);

export const STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";
type View = "nav" | "overview";

export function TripMap({ me, job }: { me: Me | null; job: DriverJob | null }) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const ready = useRef(false);
  const mk = useRef<{ me?: maplibregl.Marker; a?: maplibregl.Marker; b?: maplibregl.Marker }>({});
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [big, setBig] = useState(false);
  const [view, setView] = useState<View>("nav");
  const [follow, setFollow] = useState(true);
  const [threeD, setThreeD] = useState(true);
  const pickup = usePoint(job?.pickup);
  const dropoff = usePoint(job?.dropoff);
  const onboard = job?.tripStage === "onboard";
  const target = job ? (onboard ? dropoff : pickup) : null;

  // Route from where the driver is to the next stop (or pickup → drop-off before the shift starts).
  const [rt, setRt] = useState<Route | null>(null);
  const routed = useRef<{ from: Pt; to: Pt; at: number } | null>(null);
  useEffect(() => {
    const from = me ?? (onboard ? null : pickup);
    const to = me ? target : dropoff;
    if (!from || !to) { setRt(null); routed.current = null; return; }
    const prev = routed.current;
    // Only ask again when the stop changes, the driver moved 300 m, or a minute passed.
    if (prev && meters(prev.to, to) < 20 && meters(prev.from, from) < 300 && Date.now() - prev.at < 60_000) return;
    routed.current = { from, to, at: Date.now() };
    let live = true;
    route(from, to).then((r) => { if (live) setRt(r); });
    return () => { live = false; };
  }, [me?.lat, me?.lng, target?.lat, target?.lng, pickup?.lat, dropoff?.lat, onboard]);

  // Create the map once.
  useEffect(() => {
    if (!box.current || map.current) return;
    let m: maplibregl.Map;
    try {
      m = new maplibregl.Map({
        container: box.current, style: STYLE_URL, center: [BA.lng, BA.lat], zoom: 11,
        pitch: 0, maxPitch: 75, antialias: true, attributionControl: false,
      });
    } catch { setFailed(true); return; } // no WebGL on this phone
    m.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-left");
    m.addControl(new maplibregl.NavigationControl({ visualizePitch: true, showZoom: true }), "bottom-right");
    // The driver moved the map by hand: stop following until they press "Centrar".
    m.on("dragstart", () => setFollow(false));
    m.on("load", () => {
      if (m.getLayer("building-3d")) m.setPaintProperty("building-3d", "fill-extrusion-opacity", 0.85);
      m.addSource("route", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      m.addSource("leg", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      const firstLabel = m.getStyle().layers?.find((l) => l.type === "symbol")?.id;
      m.addLayer({ id: "leg", type: "line", source: "leg", paint: { "line-color": "#6b7280", "line-width": 2, "line-dasharray": [2, 3] } }, firstLabel);
      m.addLayer({ id: "route-casing", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#0a0a0a", "line-width": 9, "line-opacity": 0.5 } }, firstLabel);
      m.addLayer({ id: "route", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#f5c400", "line-width": 6 } }, firstLabel);
      ready.current = true; setLoaded(true);
    });
    map.current = m;
    return () => { m.remove(); map.current = null; ready.current = false; mk.current = {}; };
  }, []);

  useEffect(() => { const t = setTimeout(() => map.current?.resize(), 250); return () => clearTimeout(t); }, [big]);

  // 3D buildings on/off.
  useEffect(() => {
    const m = map.current;
    if (!m || !loaded || !m.getLayer("building-3d")) return;
    m.setLayoutProperty("building-3d", "visibility", threeD ? "visible" : "none");
  }, [threeD, loaded]);

  // Markers and lines.
  useEffect(() => {
    const m = map.current;
    if (!m || !loaded) return;
    const put = (key: "me" | "a" | "b", pt: Pt | null, make: () => HTMLElement, opts: maplibregl.MarkerOptions) => {
      const cur = mk.current[key];
      if (!pt) { cur?.remove(); delete mk.current[key]; return cur; }
      if (cur) { cur.setLngLat([pt.lng, pt.lat]); return cur; }
      const x = new maplibregl.Marker({ element: make(), ...opts }).setLngLat([pt.lng, pt.lat]).addTo(m);
      mk.current[key] = x;
      return x;
    };
    const a = put("a", pickup, () => pinEl("A"), { anchor: "bottom", pitchAlignment: "viewport", rotationAlignment: "viewport" });
    if (a) setPinColor(a.getElement(), onboard ? "#9ca3af" : "#f5c400");
    const b = put("b", dropoff, () => pinEl("B"), { anchor: "bottom", pitchAlignment: "viewport", rotationAlignment: "viewport" });
    if (b) setPinColor(b.getElement(), onboard ? "#f5c400" : "#22c55e");
    // The arrow lies flat on the map and points where the car is heading.
    const meMk = put("me", me, meEl, { anchor: "center", pitchAlignment: "map", rotationAlignment: "map" });
    meMk?.setRotation(me?.heading ?? 0);

    (m.getSource("route") as maplibregl.GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features: rt ? [{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: rt.line } }] : [],
    });
    (m.getSource("leg") as maplibregl.GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features: job && pickup && dropoff && me && !onboard
        ? [{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [[pickup.lng, pickup.lat], [dropoff.lng, dropoff.lat]] } }] : [],
    });
  }, [loaded, me?.lat, me?.lng, me?.heading, pickup, dropoff, rt, onboard, job?.assignmentId]);

  // Camera: navigation (behind the car, tilted, turning with it) or overview (whole trip, flat).
  const pts = useMemo(() => [me, pickup, dropoff].filter(Boolean) as Pt[], [me?.lat, me?.lng, pickup, dropoff]);
  useEffect(() => {
    const m = map.current;
    if (!m || !loaded || !follow) return;
    if (view === "nav" && me) {
      m.easeTo({ center: [me.lng, me.lat], zoom: 16.5, pitch: threeD ? 58 : 0, bearing: me.heading ?? m.getBearing(), duration: 900 });
      return;
    }
    if (pts.length >= 2) {
      const bounds = pts.reduce((bb, p) => bb.extend([p.lng, p.lat]), new maplibregl.LngLatBounds([pts[0].lng, pts[0].lat], [pts[0].lng, pts[0].lat]));
      m.fitBounds(bounds, { padding: { top: 130, bottom: 40, left: 40, right: 150 }, maxZoom: 15.5, pitch: 0, bearing: 0, duration: 800 });
    } else if (pts.length === 1) m.easeTo({ center: [pts[0].lng, pts[0].lat], zoom: 15, pitch: 0, bearing: 0, duration: 800 });
  }, [loaded, follow, view, threeD, me?.lat, me?.lng, me?.heading, pts]);

  // A new trip or stage: follow again.
  useEffect(() => { setFollow(true); }, [job?.assignmentId, job?.tripStage]);

  const missing = job && ((!pickup && job.pickup.label) || (!dropoff && job.dropoff.label));
  const btn = "min-h-[2.5rem] rounded-xl bg-ink-950/90 px-3 py-2 text-sm font-bold text-white shadow-lg";
  const arrive = rt && me ? new Date(Date.now() + rt.min * 60_000).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit", hour12: false }) : null;
  return (
    <div className="relative mb-3 overflow-hidden rounded-2xl border border-ink-800" data-testid="trip-map">
      <div ref={box} style={{ height: big ? "68vh" : 300 }} className="w-full bg-ink-900" />
      {failed && <div className="absolute inset-0 grid place-items-center p-6 text-center text-sm text-ink-300">Este teléfono no puede mostrar el mapa.</div>}
      <div className="pointer-events-none absolute inset-x-2 top-2 z-10 flex items-start justify-between gap-2">
        <div className="pointer-events-auto rounded-xl bg-ink-950/90 px-3 py-2 shadow-lg">
          {rt ? <>
            <div className="flex items-baseline gap-2"><b className="text-2xl font-extrabold leading-none text-cab-400">{Math.max(1, Math.round(rt.min))} min</b>
              <span className="text-sm font-semibold text-ink-200">{rt.km.toFixed(1)} km</span></div>
            <div className="mt-0.5 text-xs font-semibold text-ink-200">{me ? (job ? (onboard ? "hasta el destino" : "hasta la búsqueda") : "") : "duración del viaje"}{arrive ? ` · llegás ${arrive}` : ""}</div>
          </> : !me ? <span className="text-sm text-ink-200">Iniciá el turno para ver tu ubicación</span>
            : <span className="text-sm text-ink-200">{job ? "Calculando ruta…" : "Tu ubicación"}</span>}
          {missing && <div className="text-xs font-semibold text-amber-300">Dirección no encontrada en el mapa</div>}
        </div>
        <div className="pointer-events-auto flex flex-col items-end gap-1.5">
          <button type="button" onClick={() => setBig((v) => !v)} className={btn}>{big ? "Achicar" : "Agrandar"}</button>
          {me && <button type="button" onClick={() => { setView((v) => (v === "nav" ? "overview" : "nav")); setFollow(true); }} className={btn}>
            {view === "nav" ? "Ver todo" : "Navegación"}</button>}
          <button type="button" onClick={() => setThreeD((v) => !v)} className={btn} aria-pressed={threeD}>{threeD ? "2D" : "3D"}</button>
          {!follow && <button type="button" onClick={() => setFollow(true)} className="min-h-[2.5rem] rounded-xl bg-cab-500 px-3 py-2 text-sm font-extrabold text-ink-950 shadow-lg">Centrar</button>}
        </div>
      </div>
    </div>
  );
}
