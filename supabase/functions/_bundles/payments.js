// supabase/functions/payments/index.ts
import { createClient } from "npm:@supabase/supabase-js@2";

// supabase/functions/_shared/secrets.ts
function secretSource(db2, env2, ttlMs = 3e4) {
  let vault = {};
  let at = 0;
  return {
    async refresh(force = false) {
      if (!force && Date.now() - at < ttlMs) return;
      at = Date.now();
      try {
        const { data, error } = await db2.rpc("secrets_for_functions");
        if (!error && data && typeof data === "object") vault = data;
      } catch {
      }
    },
    get(name) {
      return env2(name) || vault[name] || "";
    }
  };
}

// supabase/functions/_shared/api/store.ts
var ApiError = class extends Error {
  constructor(status, code, message, fields, extra) {
    super(message ?? code);
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.extra = extra;
  }
};

// supabase/functions/_shared/payments/mercadopago.ts
var API = "https://api.mercadopago.com";
var enc = new TextEncoder();
async function verifyMpSignature(xSignature, xRequestId, dataId, secret, now = Date.now(), maxAgeMs = 15 * 6e4) {
  if (!xSignature || !secret) return false;
  const parts = Object.fromEntries(xSignature.split(",").map((p) => p.trim().split("=", 2)));
  const ts = parts.ts, v1 = parts.v1;
  if (!ts || !v1 || !/^[0-9a-f]{64}$/i.test(v1)) return false;
  const tsMs = ts.length > 11 ? Number(ts) : Number(ts) * 1e3;
  if (!Number.isFinite(tsMs) || Math.abs(now - tsMs) > maxAgeMs) return false;
  const id = dataId ? /[a-z]/i.test(dataId) ? dataId.toLowerCase() : dataId : null;
  const manifest = `${id ? `id:${id};` : ""}${xRequestId ? `request-id:${xRequestId};` : ""}ts:${ts};`;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(manifest)))).map((b) => b.toString(16).padStart(2, "0")).join("");
  let diff = mac.length ^ v1.length;
  for (let i = 0; i < mac.length && i < v1.length; i++) diff |= mac.charCodeAt(i) ^ v1.toLowerCase().charCodeAt(i);
  return diff === 0;
}
function mercadoPago(accessToken, fetchImpl = fetch, opts = {}) {
  const sandbox = opts.sandbox === true || accessToken.startsWith("TEST-");
  async function call(method, path, body, idem) {
    const r = await fetchImpl(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", ...idem ? { "X-Idempotency-Key": idem } : {} },
      body: body === void 0 ? void 0 : JSON.stringify(body),
      signal: AbortSignal.timeout(12e3)
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`mp_${r.status}: ${String(j?.message ?? "").slice(0, 160)}`);
    return j;
  }
  return {
    async createPreference(a) {
      const j = await call("POST", "/checkout/preferences", {
        items: [{ id: a.attemptId, title: a.title.slice(0, 250), quantity: 1, currency_id: a.currency, unit_price: a.amountMinor / 100 }],
        external_reference: a.attemptId,
        notification_url: a.notificationUrl,
        back_urls: { success: a.backUrl, pending: a.backUrl, failure: a.backUrl },
        auto_return: "approved",
        binary_mode: true,
        // approved or rejected, no long "pending" cards
        expires: true,
        expiration_date_to: a.expiresAt,
        statement_descriptor: "SOYTUTAXI",
        ...a.payerName ? { payer: { name: a.payerName.slice(0, 80) } } : {}
      }, `pref-${a.attemptId}`);
      return { id: String(j.id), url: String(sandbox && j.sandbox_init_point ? j.sandbox_init_point : j.init_point) };
    },
    async getPayment(id) {
      const j = await call("GET", `/v1/payments/${encodeURIComponent(id)}`);
      if (!j) return null;
      return {
        id: String(j.id),
        status: String(j.status),
        amountMinor: Math.round(Number(j.transaction_amount) * 100),
        currency: String(j.currency_id),
        externalReference: j.external_reference ? String(j.external_reference) : null,
        approvedAt: j.date_approved ?? null,
        collectorId: j.collector_id != null ? String(j.collector_id) : null
      };
    },
    async refund(paymentId, amountMinor, idempotencyKey) {
      const j = await call("POST", `/v1/payments/${encodeURIComponent(paymentId)}/refunds`, { amount: amountMinor / 100 }, idempotencyKey);
      return { id: String(j?.id ?? ""), status: String(j?.status ?? "") };
    }
  };
}

// supabase/functions/_shared/domain/crypto.ts
var enc2 = new TextEncoder();
function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256Hex(input) {
  return toHex(await crypto.subtle.digest("SHA-256", enc2.encode(input)));
}

// supabase/functions/_shared/payments/simulator.ts
var SIM_PREFIX = "SIM-";
function simulatedMp(publicAppUrl, rand = () => crypto.randomUUID()) {
  const app = publicAppUrl.replace(/\/$/, "");
  return {
    async createPreference(a) {
      const back = new URL(a.backUrl);
      const q = new URLSearchParams({
        a: a.attemptId,
        r: back.pathname.split("/").pop() ?? "",
        t: back.searchParams.get("t") ?? "",
        amt: String(a.amountMinor),
        cur: a.currency,
        back: a.backUrl
      });
      return { id: `${SIM_PREFIX}PREF-${a.attemptId}`, url: `${app}/pago-prueba?${q}` };
    },
    async getPayment() {
      return null;
    },
    // simulated payments are recorded directly, never looked up
    async refund(paymentId, _amountMinor, idempotencyKey) {
      if (!paymentId.startsWith(SIM_PREFIX)) throw new Error("mp_400 not a simulated payment");
      return { id: `${SIM_PREFIX}REF-${idempotencyKey.slice(-12)}-${rand().slice(0, 8)}`, status: "approved" };
    }
  };
}

// supabase/functions/_shared/payments/service.ts
async function checkout(deps2, reference, token) {
  if (!deps2.mp) throw new ApiError(503, "payments_not_configured", "Mercado Pago is not configured");
  if (!/^STT-[A-Z0-9]{6}$/i.test(reference) || token.length < 20) throw new ApiError(404, "booking_not_found", "not found");
  const c = await deps2.db.checkoutContext(reference, await sha256Hex(token));
  if (c.reuse) return { url: c.reuse.checkoutUrl };
  const attemptId = await deps2.db.createAttempt(c.bookingId, c.amountMinor, c.currency, c.fareAmountMinor, c.fareCurrency, c.fxRate, c.expiresAt);
  try {
    const p = await deps2.mp.createPreference({
      attemptId,
      title: `SoyTuTaxi ${c.reference} \xB7 traslado aeropuerto`,
      amountMinor: c.amountMinor,
      currency: c.currency,
      notificationUrl: deps2.notificationUrl,
      backUrl: `${deps2.publicAppUrl.replace(/\/$/, "")}/reserva/${c.reference}?t=${encodeURIComponent(token)}&pago=1`,
      expiresAt: c.expiresAt
    });
    await deps2.db.attemptReady(attemptId, p.id, p.url, true);
    return { url: p.url };
  } catch (e) {
    await deps2.db.attemptReady(attemptId, null, null, false);
    deps2.log?.({ level: "error", where: "mp-preference", error: String(e.message).slice(0, 200) });
    throw new ApiError(502, "payment_provider_error", "Mercado Pago did not answer");
  }
}
async function simulatePay(deps2, reference, token, attemptId, approve, rand = () => crypto.randomUUID()) {
  if (!deps2.simulated) throw new ApiError(404, "not_found", "test mode is off");
  if (!/^STT-[A-Z0-9]{6}$/i.test(reference) || token.length < 20 || !/^[0-9a-f-]{36}$/.test(attemptId)) {
    throw new ApiError(404, "booking_not_found", "not found");
  }
  const c = await deps2.db.checkoutContext(reference, await sha256Hex(token));
  if (!c.reuse || c.reuse.attemptId !== attemptId) throw new ApiError(409, "attempt_expired", "this test checkout is no longer valid");
  const r = await deps2.db.record(
    attemptId,
    `${SIM_PREFIX}${rand()}`,
    approve ? "approved" : "rejected",
    c.amountMinor,
    c.currency,
    approve ? (/* @__PURE__ */ new Date()).toISOString() : null
  );
  deps2.log?.({ level: "info", where: "simulate", reference: c.reference, approve, outcome: r.outcome });
  return { outcome: r.outcome };
}
async function notification(deps2, n) {
  if (!deps2.mp) return "not_configured";
  if (n.type !== "payment" || !n.dataId || !/^\d{1,20}$/.test(n.dataId)) return "ignored";
  const key = `mp:${n.dataId}:${n.requestId ?? "-"}`;
  if (!await deps2.db.inboxClaim(key)) return "duplicate";
  try {
    const p = await deps2.mp.getPayment(n.dataId);
    if (!p) return "not_found";
    if (!p.externalReference || !/^[0-9a-f-]{36}$/.test(p.externalReference)) return "foreign_payment";
    if (deps2.collectorId && p.collectorId && p.collectorId !== deps2.collectorId) return "wrong_merchant";
    const r = await deps2.db.record(p.externalReference, p.id, p.status, p.amountMinor, p.currency, p.approvedAt);
    return r.outcome;
  } finally {
    await deps2.db.inboxDone(key);
  }
}
async function processPaymentJobs(deps2) {
  let done = 0, failed = 0;
  for (const job of await deps2.db.outboxClaim(10)) {
    try {
      if (job.kind !== "payment.refund") {
        await deps2.db.outboxFinish(job.id, true, "unknown_kind", false);
        continue;
      }
      const r = await deps2.db.refundContext(String(job.payload.refund_id));
      if (!r || r.state === "completed") {
        await deps2.db.outboxFinish(job.id, true, null, false);
        continue;
      }
      if (!deps2.mp) {
        await deps2.db.outboxFinish(job.id, false, "payments_not_configured", false);
        failed++;
        continue;
      }
      await deps2.db.refundSet(r.refundId, "pending", null, null);
      const res = await deps2.mp.refund(r.providerPaymentId, r.amountMinor, `refund-${r.refundId}`);
      const ok = res.status === "approved";
      await deps2.db.refundSet(r.refundId, ok ? "completed" : "pending", res.id || null, ok ? null : `status ${res.status}`);
      await deps2.db.outboxFinish(job.id, ok, ok ? null : `status ${res.status}`, false);
      ok ? done++ : failed++;
    } catch (e) {
      const msg = String(e.message).slice(0, 200);
      const permanent = /^mp_4\d\d/.test(msg) && !/^mp_429/.test(msg);
      if (permanent) await deps2.db.refundSet(String(job.payload.refund_id), "failed", null, msg);
      await deps2.db.outboxFinish(job.id, false, msg, permanent);
      failed++;
    }
  }
  return { done, failed };
}

// supabase/functions/payments/index.ts
function serviceKey() {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (keys) {
    const first = Object.values(JSON.parse(keys))[0];
    if (first) return first;
  }
  throw new Error("missing service role / secret key");
}
var env = (k) => Deno.env.get(k) ?? "";
var SUPABASE_URL = env("SUPABASE_URL");
var db = createClient(SUPABASE_URL, serviceKey(), { auth: { persistSession: false } });
var SEC = secretSource(db, env);
var CORS = {
  "access-control-allow-origin": env("ALLOWED_ORIGINS") || "*",
  "access-control-allow-headers": "authorization, content-type, apikey, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS"
};
var json = (status, body) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } });
var log = (o) => console.log(JSON.stringify({ fn: "payments", ...o }));
async function rpc(fn, args) {
  const { data, error } = await db.rpc(fn, args);
  if (error) {
    if (error.message && /^[a-z_]+$/.test(error.message)) throw new ApiError(Number(error.details) || 400, error.message, error.hint ?? error.message);
    throw new Error(`${fn}: ${error.message}`);
  }
  return data;
}
var payDb = {
  checkoutContext: (ref, hash) => rpc("pay_checkout_context", { p_reference: ref, p_token_hash: hash }),
  createAttempt: (b, amount, cur, fare, fareCur, fx, exp) => rpc("pay_attempt_create", {
    p_booking: b,
    p_amount: amount,
    p_currency: cur,
    p_fare_amount: fare,
    p_fare_currency: fareCur,
    p_fx: fx,
    p_expires: exp
  }),
  attemptReady: async (id, pref, url, ok) => {
    await rpc("pay_attempt_ready", { p_attempt: id, p_preference: pref, p_url: url, p_ok: ok });
  },
  record: (a, p, s, amt, cur, at) => rpc("pay_record", { p_attempt: a, p_provider_payment_id: p, p_status: s, p_amount: amt, p_currency: cur, p_approved_at: at }),
  async inboxClaim(key) {
    const { data: op } = await db.from("operators").select("id").eq("slug", env("OPERATOR_SLUG") || "soytutaxi").single();
    const { data, error } = await db.from("inbox_events").insert({ operator_id: op.id, provider: "mercadopago", event_key: key }).select("id");
    if (error) return false;
    return !!data?.length;
  },
  inboxDone: async (key) => {
    await db.from("inbox_events").update({ processed_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("provider", "mercadopago").eq("event_key", key);
  },
  outboxClaim: (limit) => rpc("pay_outbox_claim", { p_limit: limit }),
  outboxFinish: async (job, ok, error, final) => {
    await rpc("wa_outbox_finish", { p_job: job, p_ok: ok, p_error: error, p_final: final });
  },
  refundContext: (id) => rpc("pay_refund_context", { p_refund: id }),
  refundSet: async (id, state, pid, error) => {
    await rpc("pay_refund_set", { p_refund: id, p_state: state, p_provider_refund_id: pid, p_error: error });
  }
};
var PUBLIC_APP_URL = env("PUBLIC_APP_URL") || "https://bcuproject.github.io/soytutaxi";
var testMode = { on: false, mpTest: false, at: 0 };
async function refreshTestMode() {
  if (Date.now() - testMode.at < 6e4) return;
  const on = await rpc("pay_test_mode", {}).catch(() => false);
  const env2 = await rpc("pay_mp_environment", {}).catch(() => "live");
  testMode = { on: !!on, mpTest: env2 === "test", at: Date.now() };
}
var deps = {
  db: payDb,
  log,
  // Test mode (Despacho → Cobros) always wins: the test checkout, no money moves, even with Mercado Pago keys loaded.
  // Turn it off there to charge for real through Mercado Pago.
  get simulated() {
    return testMode.on;
  },
  get mp() {
    if (testMode.on) return simulatedMp(PUBLIC_APP_URL);
    const t = SEC.get("MP_ACCESS_TOKEN");
    return t ? mercadoPago(t, fetch, { sandbox: testMode.mpTest }) : null;
  },
  publicAppUrl: PUBLIC_APP_URL,
  notificationUrl: `${SUPABASE_URL.replace(/\/$/, "")}/functions/v1/payments/webhook`,
  // The collector check is for the live account: test payments belong to Mercado Pago's test seller account.
  get collectorId() {
    if (testMode.mpTest) return null;
    const c = SEC.get("MP_COLLECTOR_ID").trim();
    return /^\d{4,20}$/.test(c) ? c : null;
  }
  // not a number (e.g. an e-mail typed by autofill): ignored
};
Deno.serve(async (req) => {
  await SEC.refresh();
  await refreshTestMode();
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json(405, { error: { code: "method_not_allowed" } });
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  if (path.endsWith("/checkout")) {
    const body = await req.json().catch(() => ({}));
    try {
      return json(200, await checkout(deps, String(body?.reference ?? ""), String(body?.token ?? "")));
    } catch (e) {
      if (e instanceof ApiError) return json(e.status, { error: { code: e.code } });
      log({ level: "error", where: "checkout", error: String(e.message).slice(0, 200) });
      return json(500, { error: { code: "internal" } });
    }
  }
  if (path.endsWith("/simulate")) {
    const body = await req.json().catch(() => ({}));
    try {
      return json(200, await simulatePay(deps, String(body?.reference ?? ""), String(body?.token ?? ""), String(body?.attemptId ?? ""), body?.approve === true));
    } catch (e) {
      if (e instanceof ApiError) return json(e.status, { error: { code: e.code } });
      log({ level: "error", where: "simulate", error: String(e.message).slice(0, 200) });
      return json(500, { error: { code: "internal" } });
    }
  }
  if (path.endsWith("/webhook")) {
    const dataId = url.searchParams.get("data.id") ?? url.searchParams.get("id");
    const ok = await verifyMpSignature(req.headers.get("x-signature"), req.headers.get("x-request-id"), dataId, SEC.get("MP_WEBHOOK_SECRET"));
    if (!ok) {
      log({ level: "warn", msg: "bad signature" });
      return json(401, { error: { code: "bad_signature" } });
    }
    const body = await req.json().catch(() => ({}));
    try {
      const outcome = await notification(deps, { type: body?.type ?? url.searchParams.get("type"), dataId, requestId: req.headers.get("x-request-id") });
      log({ level: "info", payment: dataId, outcome });
      return json(200, { ok: true });
    } catch (e) {
      log({ level: "error", where: "webhook", error: String(e.message).slice(0, 200) });
      return json(500, { error: { code: "retry" } });
    }
  }
  if (path.endsWith("/outbox")) {
    const ok = await rpc("wa_outbox_key_ok", { p_key: req.headers.get("x-outbox-key") ?? "" }).catch(() => false);
    if (!ok) return json(401, { error: { code: "unauthenticated" } });
    return json(200, await processPaymentJobs(deps));
  }
  return json(404, { error: { code: "not_found" } });
});
