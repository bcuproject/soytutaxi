// "Already have a trip? Tell your driver you're here." Shown on pickup-point and hotel QR pages.
// With a status link opened on this phone: one tap. Otherwise: WhatsApp with the point's code pre-filled
// (the bot finds the trip by the phone number).
import { useState } from "react";
import { Link } from "react-router-dom";
import { backend } from "../lib/backend";
import { myTrips, WHATSAPP_NUMBER } from "../lib/myTrips";
import { Button } from "./ui";

export function AtPointCard({ code, name, locale }: { code: string; name: string; locale: string }) {
  const en = locale === "en";
  const trips = myTrips();
  const [done, setDone] = useState<{ ref: string; token: string; told: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const wa = `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(`📍 PUNTO ${code} — ${en ? "I'm here" : "Estoy acá"}: ${name}`)}`;
  async function tell(ref: string, token: string) {
    setBusy(true); setErr(null);
    try {
      const r = await backend.api<{ driverTold: boolean }>("POST", `/bookings/${encodeURIComponent(ref)}/at-point`, { code }, { "x-status-token": token });
      setDone({ ref, token, told: r.driverTold });
    } catch { setErr(en ? "Couldn't send it — use WhatsApp below." : "No se pudo enviar — usá WhatsApp acá abajo."); }
    finally { setBusy(false); }
  }
  return (
    <div className="rounded-2xl border border-cab-500/50 bg-cab-500/10 p-5" data-testid="at-point">
      <div className="text-lg font-semibold">{en ? "Already have a trip?" : "¿Ya tenés un viaje?"}</div>
      <p className="mt-1 text-sm text-ink-300">{en ? `Tell your driver you're waiting at ${name}.` : `Avisale a tu chofer que estás esperando en ${name}.`}</p>
      {done ? (
        <div className="mt-3 rounded-xl bg-emerald-500/15 px-3 py-2 text-sm text-emerald-200" data-testid="at-point-done">
          ✅ {done.told ? (en ? "Your driver knows you're here." : "Tu chofer ya sabe que estás acá.") : (en ? "Saved — your driver will see it." : "Guardado — tu chofer lo va a ver.")}{" "}
          <Link className="underline" to={`/reserva/${done.ref}?t=${encodeURIComponent(done.token)}`}>{en ? "Open my trip" : "Ver mi viaje"}</Link>
        </div>
      ) : (
        <div className="mt-3 space-y-2">
          {trips.map((t) => (
            <Button key={t.ref} className="w-full" disabled={busy} onClick={() => tell(t.ref, t.token)} data-testid="at-point-trip">
              📍 {en ? `I'm here — trip ${t.ref}` : `Estoy acá — viaje ${t.ref}`}
            </Button>
          ))}
          <a href={wa} target="_blank" rel="noreferrer" className="block">
            <Button variant={trips.length ? "outline" : "primary"} className="w-full" data-testid="at-point-wa">💬 {en ? "Tell my driver on WhatsApp" : "Avisar a mi chofer por WhatsApp"}</Button>
          </a>
        </div>
      )}
      {err && <p className="mt-2 text-xs text-red-300">{err}</p>}
    </div>
  );
}
