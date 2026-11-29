// Test mode without Mercado Pago credentials: same flow, but the "checkout" is SoyTuTaxi's own test page
// (/pago-prueba) and refunds succeed at once. Turned on by the policy's payments_test_mode; a real
// Test mode (Despacho → Cobros) always wins over MP_ACCESS_TOKEN. No money moves.
import type { MercadoPago } from "./mercadopago.ts";

export const SIM_PREFIX = "SIM-";

export function simulatedMp(publicAppUrl: string, rand: () => string = () => crypto.randomUUID()): MercadoPago {
  const app = publicAppUrl.replace(/\/$/, "");
  return {
    async createPreference(a) {
      const back = new URL(a.backUrl);
      const q = new URLSearchParams({
        a: a.attemptId, r: back.pathname.split("/").pop() ?? "", t: back.searchParams.get("t") ?? "",
        amt: String(a.amountMinor), cur: a.currency, back: a.backUrl,
      });
      return { id: `${SIM_PREFIX}PREF-${a.attemptId}`, url: `${app}/pago-prueba?${q}` };
    },
    async getPayment() { return null; },               // simulated payments are recorded directly, never looked up
    async refund(paymentId, _amountMinor, idempotencyKey) {
      if (!paymentId.startsWith(SIM_PREFIX)) throw new Error("mp_400 not a simulated payment");
      return { id: `${SIM_PREFIX}REF-${idempotencyKey.slice(-12)}-${rand().slice(0, 8)}`, status: "approved" };
    },
  };
}
