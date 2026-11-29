// /h/<code>: the booking page opened from a hotel's QR code. Pickup is fixed at the hotel; the guest pays as usual.
import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { backend } from "../lib/backend";
import { useI18n } from "../lib/i18n";
import BookingPage from "./BookingPage";
import { AtPointCard } from "../components/AtPointCard";
import { myTrips } from "../lib/myTrips";

interface Hotel { code: string; name: string; address: string | null; zoneCode: string | null }

export default function HotelBookingPage() {
  const { code = "" } = useParams();
  const { t, locale } = useI18n();
  const [hotel, setHotel] = useState<Hotel | null | "missing">(null);
  useEffect(() => {
    backend.api<Hotel>("GET", `/hotels/${encodeURIComponent(code)}`).then(setHotel, () => setHotel("missing"));
  }, [code]);
  if (hotel === null) return <div className="py-24 text-center text-ink-400">…</div>;
  if (hotel === "missing") {
    return (
      <>
        <p className="mx-auto mt-6 max-w-3xl rounded-2xl bg-amber-500/10 px-4 py-3 text-sm text-amber-100">{t("hotel.notFound")}</p>
        <BookingPage />
      </>
    );
  }
  // A guest with a trip today (opened on this phone) can also tell the driver they're waiting at the door.
  return (
    <>
      {myTrips().length > 0 && <div className="mx-auto mt-6 max-w-3xl px-5"><AtPointCard code={hotel.code} name={hotel.name} locale={locale} /></div>}
      <BookingPage hotel={hotel} />
    </>
  );
}
