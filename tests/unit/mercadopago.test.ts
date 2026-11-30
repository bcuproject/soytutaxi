import { describe, expect, it } from "vitest";
import { mercadoPago } from "../../supabase/functions/_shared/payments/mercadopago";

// Mercado Pago answers a new preference with both checkout links.
const fakeFetch = (async () => new Response(JSON.stringify({ id: "pref-1",
  init_point: "https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=pref-1",
  sandbox_init_point: "https://sandbox.mercadopago.com.ar/checkout/v1/redirect?pref_id=pref-1" }), { status: 201 })) as typeof fetch;
const pref = { attemptId: "a1", title: "Viaje", amountMinor: 4640000, currency: "ARS", notificationUrl: "https://x/webhook", backUrl: "https://x/back",
  expiresAt: new Date(Date.now() + 3600e3).toISOString() };

describe("Mercado Pago checkout link", () => {
  it("live credentials go to the real checkout", async () => {
    expect((await mercadoPago("APP_USR-123-abc", fakeFetch).createPreference(pref)).url).toContain("https://www.mercadopago");
  });
  it("today's test credentials (APP_USR-, 'De prueba') use the normal checkout, paid by a test buyer", async () => {
    expect((await mercadoPago("APP_USR-123-abc", fakeFetch, { test: true }).createPreference(pref)).url).toContain("https://www.mercadopago");
  });
  it("old TEST- tokens still go to the test checkout", async () => {
    expect((await mercadoPago("TEST-123-abc", fakeFetch).createPreference(pref)).url).toContain("https://sandbox.mercadopago");
  });
});
