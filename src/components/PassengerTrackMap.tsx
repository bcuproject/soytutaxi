import { useEffect, useRef } from "react";
import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";

// Passenger's tracking map: the car (yellow, turned the way it drives) and the pickup point.
// OpenFreeMap tiles drawn with MapLibre (no keys). The camera keeps both in view, and only moves
// again when the car has left the frame, so the passenger can zoom and pan freely.

type Pt = { lat: number; lng: number };
const STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

function carEl(): HTMLDivElement {
  const el = document.createElement("div");
  el.style.cssText = "width:40px;height:40px";
  el.innerHTML = `<svg viewBox="0 0 40 40" width="40" height="40"><circle cx="20" cy="20" r="18" fill="rgba(250,204,21,.25)"/><path d="M20 6 L30 31 L20 25 L10 31 Z" fill="#facc15" stroke="#0a0a0a" stroke-width="2.5" stroke-linejoin="round"/></svg>`;
  return el;
}
function pickEl(): HTMLDivElement {
  const el = document.createElement("div");
  el.style.cssText = "width:22px;height:22px;border-radius:50%;background:#fff;border:6px solid #0a0a0a;box-shadow:0 0 0 3px #facc15";
  return el;
}

export default function PassengerTrackMap({ car, pickup }: { car: (Pt & { heading: number | null }) | null; pickup: Pt | null }) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const mk = useRef<{ car?: maplibregl.Marker; pick?: maplibregl.Marker }>({});
  const framed = useRef(false);

  useEffect(() => {
    if (!box.current) return;
    let m: maplibregl.Map;
    try {
      m = new maplibregl.Map({ container: box.current, style: STYLE_URL, center: [pickup?.lng ?? -58.3816, pickup?.lat ?? -34.6037], zoom: 13, attributionControl: false });
    } catch { return; }   // no WebGL: the text card still shows the ETA
    m.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-left");
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
    map.current = m;
    return () => { m.remove(); map.current = null; mk.current = {}; framed.current = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const m = map.current;
    if (!m) return;
    if (pickup) {
      if (!mk.current.pick) mk.current.pick = new maplibregl.Marker({ element: pickEl() }).setLngLat([pickup.lng, pickup.lat]).addTo(m);
      else mk.current.pick.setLngLat([pickup.lng, pickup.lat]);
    }
    if (car) {
      if (!mk.current.car) mk.current.car = new maplibregl.Marker({ element: carEl(), rotationAlignment: "map" }).setLngLat([car.lng, car.lat]).addTo(m);
      else mk.current.car.setLngLat([car.lng, car.lat]);
      mk.current.car.setRotation(car.heading ?? 0);
    } else if (mk.current.car) { mk.current.car.remove(); mk.current.car = undefined; }

    const pts = [car, pickup].filter(Boolean) as Pt[];
    if (!pts.length) return;
    const outOfView = car && !m.getBounds().contains([car.lng, car.lat]);
    if (!framed.current || outOfView) {
      const duration = framed.current ? 600 : 0;   // first view: jump straight there
      framed.current = true;
      if (pts.length === 1) m.easeTo({ center: [pts[0].lng, pts[0].lat], zoom: 15, duration });
      else {
        const b = new maplibregl.LngLatBounds([pts[0].lng, pts[0].lat], [pts[0].lng, pts[0].lat]);
        pts.forEach((p) => b.extend([p.lng, p.lat]));
        m.fitBounds(b, { padding: 60, maxZoom: 16, duration });
      }
    }
  }, [car?.lat, car?.lng, car?.heading, pickup?.lat, pickup?.lng]); // eslint-disable-line react-hooks/exhaustive-deps

  return <div ref={box} className="h-64 w-full overflow-hidden rounded-xl bg-ink-800" data-testid="track-map" />;
}
