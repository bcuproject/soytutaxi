import { useEffect, useRef, useState } from "react";
import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { geocode, STYLE_URL, taxiEl, type Pt } from "./TripMap";

// Work map for the Bolsa and Ofertas tabs: every open trip as a pin at its pickup (the airport, or the
// neighbourhood for trips to the airport) with time and earnings, plus where the driver is. Tapping a pin
// picks that trip in the list below. OpenFreeMap tiles via MapLibre, no keys.

export interface WorkPin {
  id: string;
  /** Where the trip starts: "EZE"/"AEP" or a neighbourhood ("Palermo"). */
  pickup: string;
  time: string;
  price: string;
  kind: "offer" | "board";
}

function pinEl(p: WorkPin, selected: boolean): HTMLDivElement {
  const el = document.createElement("div");
  const offer = p.kind === "offer";
  el.style.cssText = [
    "cursor:pointer;display:flex;flex-direction:column;align-items:center;transform-origin:bottom center",
    selected ? "transform:scale(1.15);z-index:2" : "",
  ].join(";");
  el.innerHTML = `
    <div style="font:800 14px/1.1 Inter,system-ui,sans-serif;padding:5px 8px;border-radius:12px;white-space:nowrap;
      background:${offer ? "#f5c400" : "#121212"};color:${offer ? "#0a0a0a" : "#ffffff"};
      border:2px solid ${selected ? "#ffffff" : offer ? "#0a0a0a" : "#f5c400"};box-shadow:0 3px 10px rgba(0,0,0,.55)">
      ${p.time}<span style="font-weight:700;opacity:.85"> · ${p.price}</span>
    </div>
    <div style="width:0;height:0;border-left:7px solid transparent;border-right:7px solid transparent;
      border-top:9px solid ${offer ? "#0a0a0a" : "#f5c400"};margin-top:-1px"></div>`;
  el.setAttribute("role", "button");
  el.setAttribute("aria-label", `${p.kind === "offer" ? "Oferta" : "Viaje de la bolsa"} ${p.time}, ${p.price}, desde ${p.pickup}`);
  return el;
}

export function WorkMap({ me, pins, selected, onSelect }: {
  me: { lat: number; lng: number; heading: number | null } | null;
  pins: WorkPin[];
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const markers = useRef<maplibregl.Marker[]>([]);
  const meMk = useRef<maplibregl.Marker | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [where, setWhere] = useState<Record<string, Pt | null>>({});
  const [zoomTick, setZoomTick] = useState(0);
  const fitted = useRef("");

  // Pickup places → coordinates (airports are built in; neighbourhoods are looked up once and cached).
  const places = Array.from(new Set(pins.map((p) => p.pickup))).sort().join("|");
  useEffect(() => {
    let live = true;
    for (const label of places ? places.split("|") : []) {
      if (label in where) continue;
      geocode(label).then((pt) => { if (live) setWhere((w) => ({ ...w, [label]: pt })); });
    }
    return () => { live = false; };
  }, [places]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!box.current || map.current) return;
    let m: maplibregl.Map;
    try {
      m = new maplibregl.Map({ container: box.current, style: STYLE_URL, center: [-58.45, -34.66], zoom: 9.6, attributionControl: false });
    } catch { setFailed(true); return; }
    m.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-left");
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
    m.on("load", () => setLoaded(true));
    m.on("zoomend", () => setZoomTick((t) => t + 1));   // pins are stacked by distance on screen
    map.current = m;
    return () => { m.remove(); map.current = null; };
  }, []);

  // A tall stack can poke out over the top of the map: slide the map down just enough to show it whole.
  function keepPinsInView() {
    const m = map.current, top = box.current?.getBoundingClientRect().top;
    if (!m || top == null || !markers.current.length) return;
    const highest = Math.min(...markers.current.map((x) => x.getElement().getBoundingClientRect().top)) - top;
    if (highest < 8) m.panBy([0, highest - 12], { duration: 300 });
  }

  // Pins (several trips from the same place are fanned out so each can be tapped).
  useEffect(() => {
    const m = map.current;
    if (!m || !loaded) return;
    markers.current.forEach((x) => x.remove());
    markers.current = [];
    // Trips whose pins would touch on screen are stacked so every label stays readable and tappable.
    const stacks: { at: Pt; n: number }[] = [];
    const pts: Pt[] = [];
    const px = (q: Pt) => m.project([q.lng, q.lat]);
    for (const p of pins) {
      const pt = where[p.pickup];
      if (!pt) continue;
      let st = stacks.find((x) => { const a = px(x.at), c = px(pt); return Math.abs(a.x - c.x) < 130 && Math.abs(a.y - c.y) < 36; });
      if (!st) { st = { at: pt, n: -1 }; stacks.push(st); }
      const n = ++st.n;
      const el = pinEl(p, p.id === selected);
      el.addEventListener("click", (e) => { e.stopPropagation(); onSelect(p.id); });
      const x = new maplibregl.Marker({ element: el, anchor: "bottom", offset: [0, -n * 38] }).setLngLat([st.at.lng, st.at.lat]).addTo(m);
      markers.current.push(x);
      pts.push(pt);
    }
    if (me) pts.push(me);
    const key = pts.map((p) => `${p.lat.toFixed(3)},${p.lng.toFixed(3)}`).join(";");
    if (pts.length && key !== fitted.current) {
      fitted.current = key;
      const b = pts.reduce((bb, p) => bb.extend([p.lng, p.lat]), new maplibregl.LngLatBounds([pts[0].lng, pts[0].lat], [pts[0].lng, pts[0].lat]));
      m.fitBounds(b, { padding: { top: 90, bottom: 40, left: 70, right: 70 }, maxZoom: 12.5, duration: 600 });
      m.once("moveend", keepPinsInView);
    } else keepPinsInView();
  }, [loaded, pins, where, selected, zoomTick, me?.lat, me?.lng]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const m = map.current;
    if (!m || !loaded) return;
    if (!me) { meMk.current?.remove(); meMk.current = null; return; }
    if (!meMk.current) meMk.current = new maplibregl.Marker({ element: taxiEl(36), rotationAlignment: "map" }).setLngLat([me.lng, me.lat]).addTo(m);
    meMk.current.setLngLat([me.lng, me.lat]).setRotation(me.heading ?? 0);
  }, [loaded, me?.lat, me?.lng, me?.heading]); // eslint-disable-line react-hooks/exhaustive-deps

  const offers = pins.filter((p) => p.kind === "offer").length;
  return (
    <div className="relative mb-4 overflow-hidden rounded-2xl border border-ink-800" data-testid="work-map">
      <div ref={box} style={{ height: 240 }} className="w-full bg-ink-900" />
      {failed && <div className="absolute inset-0 grid place-items-center p-6 text-center text-sm text-ink-300">Este teléfono no puede mostrar el mapa.</div>}
      <div className="flex items-center justify-between gap-2 border-t border-ink-800 bg-ink-950 px-3 py-2 text-sm font-semibold text-white">
        {pins.length ? <span>{pins.length} viaje{pins.length === 1 ? "" : "s"}{offers ? <span className="text-cab-400"> · {offers} oferta{offers === 1 ? "" : "s"}</span> : null}</span> : <span>Sin viajes abiertos</span>}
        {pins.length > 0 && <span className="text-xs font-medium text-ink-200">Tocá un viaje para verlo</span>}
      </div>
    </div>
  );
}
