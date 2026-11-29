// Test checkout for Mercado Pago test mode (and the demo): stands in for Mercado Pago's own checkout while
// no credentials are set. It only approves or rejects the booking's live test attempt; no money moves.
import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { backend } from "../lib/backend";
import { formatMoney } from "../lib/format";
import { useI18n } from "../lib/i18n";

const TXT = {
  es: {
    badge: "PAGO DE PRUEBA", title: "Simulación del pago", ref: "Reserva", total: "Total a pagar",
    note: "Modo prueba: esta pantalla reemplaza al checkout del proveedor de pagos (Mercado Pago, Stripe, PayPal u otro a elección) mientras no estén cargadas las credenciales. No se cobra dinero real.",
    live: "Con el proveedor activo, acá el pasajero paga con tarjeta o billetera en el checkout seguro del proveedor.",
    approve: "Aprobar pago de prueba", reject: "Rechazar pago", approved: "✓ Pago de prueba aprobado. Volviendo a tu reserva…",
    rejected: "Pago rechazado (prueba). Volviendo a tu reserva…", back: "Volver a la reserva",
    errors: { attempt_expired: "Este pago de prueba ya no es válido. Volvé a la reserva y tocá Pagar otra vez.", already_paid: "Esta reserva ya está pagada." } as Record<string, string>,
    error: "No pudimos registrar el pago de prueba. Probá de nuevo.",
  },
  en: {
    badge: "TEST PAYMENT", title: "Payment simulation", ref: "Booking", total: "Total to pay",
    note: "Test mode: this screen stands in for the payment provider's checkout (Mercado Pago, Stripe, PayPal or one of your choice) until the credentials are added. No real money is charged.",
    live: "With a provider switched on, this is where the passenger pays by card or wallet in the provider's own secure checkout.",
    approve: "Approve test payment", reject: "Reject payment", approved: "✓ Test payment approved. Taking you back to your booking…",
    rejected: "Payment rejected (test). Taking you back to your booking…", back: "Back to the booking",
    errors: { attempt_expired: "This test payment is no longer valid. Go back to the booking and tap Pay again.", already_paid: "This booking is already paid." } as Record<string, string>,
    error: "We couldn't record the test payment. Please try again.",
  },
};

export default function TestCheckoutPage() {
  const [sp] = useSearchParams();
  const { locale } = useI18n();
  const L = locale === "en" ? TXT.en : TXT.es;
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<null | "approved" | "rejected">(null);
  const [err, setErr] = useState<string | null>(null);
  const ref = sp.get("r") ?? "", token = sp.get("t") ?? "", attempt = sp.get("a") ?? "", back = sp.get("back") ?? "";
  const amount = Number(sp.get("amt") ?? 0), cur = sp.get("cur") ?? "ARS";
  const goBack = () => { if (back.startsWith("/")) navigate(back); else if (/^https?:\/\//.test(back)) window.location.assign(back); };

  async function answer(approve: boolean) {
    setBusy(true); setErr(null);
    try {
      await backend.paySimulate(ref, token, attempt, approve);
      setDone(approve ? "approved" : "rejected");
      setTimeout(goBack, 1800);
    } catch (e) {
      const c = (e as { code?: string }).code ?? "";
      setErr(L.errors[c] ?? L.error); setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-md px-5 py-10" data-testid="test-checkout">
      <div className="rounded-2xl border border-sky-400/40 bg-ink-900 p-6 shadow-xl">
        <div className="flex items-center justify-between">
          <span className="rounded-md bg-amber-400 px-2 py-0.5 text-xs font-black tracking-wider text-ink-950">{L.badge}</span>
          <span className="text-xs text-ink-400">SoyTuTaxi</span>
        </div>
        <h1 className="mt-4 text-2xl font-bold">{L.title}</h1>
        <div className="mt-5 space-y-2 rounded-xl bg-ink-950/60 p-4 text-sm">
          <div className="flex justify-between"><span className="text-ink-400">{L.ref}</span><span className="font-mono font-semibold">{ref}</span></div>
          <div className="flex items-baseline justify-between"><span className="text-ink-400">{L.total}</span>
            <span className="text-2xl font-bold tabular-nums text-sky-300" data-testid="test-amount">{formatMoney(amount, cur, locale)}</span></div>
        </div>
        <p className="mt-4 text-sm text-ink-300">{L.note}</p>
        <p className="mt-2 text-xs text-ink-500">{L.live}</p>
        {done ? (
          <p className={`mt-6 rounded-xl px-4 py-3 text-sm font-semibold ${done === "approved" ? "bg-emerald-500/15 text-emerald-300" : "bg-red-500/15 text-red-300"}`} data-testid="test-result">
            {done === "approved" ? L.approved : L.rejected}
          </p>
        ) : (
          <div className="mt-6 grid gap-3">
            <button disabled={busy} onClick={() => answer(true)} data-testid="test-approve"
              className="w-full rounded-xl bg-sky-500 px-4 py-3 font-semibold text-white hover:bg-sky-400 disabled:opacity-50">{busy ? "…" : L.approve}</button>
            <button disabled={busy} onClick={() => answer(false)} data-testid="test-reject"
              className="w-full rounded-xl border border-ink-600 px-4 py-3 font-semibold text-ink-200 hover:bg-ink-800 disabled:opacity-50">{L.reject}</button>
          </div>
        )}
        {err && <p className="mt-3 text-sm text-red-300" role="alert">{err}</p>}
        {!done && back && <button onClick={goBack} className="mt-4 w-full text-center text-xs text-ink-400 underline">{L.back}</button>}
      </div>
    </div>
  );
}
