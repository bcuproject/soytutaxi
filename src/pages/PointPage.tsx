// /p/<code>: page opened from a pickup-point QR code (airport bay, hotel door, public spot).
//  1. "Already have a trip? Tell your driver you're here" (one tap with this phone's trip link, or WhatsApp).
//  2. "Book a taxi from here" (pickup fixed at the point; at an airport bay, a normal booking from the airport).
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import type { PickupPoint } from "@shared/api/store.ts";
import { AtPointCard } from "../components/AtPointCard";
import { Button } from "../components/ui";
import { backend } from "../lib/backend";
import { useI18n } from "../lib/i18n";
import BookingPage from "./BookingPage";

export default function PointPage() {
  const { code = "" } = useParams();
  const { locale } = useI18n();
  const en = locale === "en";
  const [pt, setPt] = useState<PickupPoint | null | "missing">(null);
  const [book, setBook] = useState(false);
  useEffect(() => { backend.api<PickupPoint>("GET", `/points/${encodeURIComponent(code)}`).then(setPt, () => setPt("missing")); }, [code]);
  if (pt === null) return <div className="py-24 text-center text-ink-400">…</div>;
  if (pt === "missing") {
    return (
      <div className="mx-auto max-w-md px-5 py-24 text-center">
        <p className="text-ink-300">{en ? "We don't recognise this QR code." : "No reconocemos este código QR."}</p>
        <Link to="/" className="mt-6 inline-block"><Button>{en ? "Book a taxi" : "Reservar un taxi"}</Button></Link>
      </div>
    );
  }
  const icon = pt.kind === "airport_bay" ? "🛬" : pt.kind === "hotel" ? "🏨" : "📍";
  if (book && pt.kind !== "airport_bay") return <BookingPage hotel={{ code: pt.code, name: pt.name, address: pt.detail, zoneCode: pt.zoneCode }} />;
  return (
    <div className="mx-auto max-w-xl space-y-5 px-5 py-10" data-testid="point-page">
      <div className="rounded-3xl border border-ink-700 bg-ink-900 p-6">
        <div className="text-xs uppercase tracking-wide text-ink-400">{en ? "SoyTuTaxi pickup point" : "Punto de encuentro SoyTuTaxi"}</div>
        <h1 className="mt-1 text-2xl font-bold">{icon} {pt.name}</h1>
        {pt.detail && <p className="mt-1 text-ink-300">{pt.detail}</p>}
        {pt.lat !== null && pt.lng !== null && (
          <a className="mt-2 inline-block text-sm text-cab-400" target="_blank" rel="noreferrer"
            href={`https://www.google.com/maps/search/?api=1&query=${pt.lat},${pt.lng}`}>{en ? "See on the map" : "Ver en el mapa"} →</a>
        )}
      </div>
      <AtPointCard code={pt.code} name={pt.name} locale={locale} />
      <div className="rounded-2xl border border-ink-700 p-5">
        <div className="text-lg font-semibold">{en ? "Need a taxi?" : "¿Necesitás un taxi?"}</div>
        <p className="mt-1 text-sm text-ink-300">{pt.kind === "airport_bay"
          ? (en ? "Fixed fare from the airport to your address." : "Tarifa fija desde el aeropuerto a tu dirección.")
          : (en ? `Fixed fare to the airport, pickup here at ${pt.name}.` : `Tarifa fija al aeropuerto, te buscamos acá en ${pt.name}.`)}</p>
        {pt.kind === "airport_bay"
          ? <Link to="/" className="mt-3 block"><Button variant="outline" className="w-full" data-testid="point-book">{en ? "Book a taxi" : "Reservar un taxi"}</Button></Link>
          : <Button variant="outline" className="mt-3 w-full" onClick={() => setBook(true)} data-testid="point-book">{en ? "Book a taxi from here" : "Reservar un taxi desde acá"}</Button>}
      </div>
    </div>
  );
}
