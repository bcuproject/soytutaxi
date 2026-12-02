// Flights on WhatsApp, end to end on Postgres (2 Dec): find my flight while booking, a flight's status, demo tickets
// with the transfer offered after. Live flight data is faked here; the simulated parts are the real code.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Outbound, ParsedWebhook, Sender } from "@shared/whatsapp/meta.ts";
import { processWebhook, type ServiceDeps, type WaDb } from "@shared/whatsapp/service.ts";
import { DB_URL, PgStore } from "./pgStore.ts";
import { ApiError } from "@shared/api/store.ts";

let pool: pg.Pool;
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows);

async function rpc<T = any>(fn: string, args: Record<string, unknown>): Promise<T> {
  const keys = Object.keys(args);
  const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")}) as r`;
  const vals = keys.map((k) => (args[k] !== null && typeof args[k] === "object" ? JSON.stringify(args[k]) : args[k]));
  try {
    const rows = await q(sql, vals);
    return rows[0].r as T;
  } catch (e: any) {
    if (/^[a-z_]+$/.test(e.message)) throw new ApiError(Number(e.detail) || 400, e.message, e.hint ?? e.message);
    throw e;
  }
}

const waDb: WaDb = {
  openConversation: async (op, wa, name) => (await q("select (public.wa_open_conversation(p_operator => $1, p_wa_id => $2, p_profile_name => $3)).*", [op, wa, name]))[0],
  saveConversation: (id, v, step, draft, locale, lastBooking, needsStaff) =>
    rpc("wa_save_conversation", { p_id: id, p_expected_version: v, p_step: step, p_draft: draft, p_locale: locale, p_last_booking: lastBooking, p_needs_staff: needsStaff }),
  recordMessage: (c, dir, pid, kind, body, preview, status, sentBy = null) =>
    rpc("wa_record_message", { p_conversation: c, p_direction: dir, p_provider_id: pid, p_kind: kind, p_body: body, p_preview: preview, p_status: status, p_sent_by: sentBy }),
  markSent: (id, pid, status, error = null) => rpc("wa_mark_sent", { p_message: id, p_provider_id: pid, p_status: status, p_error: error }),
  statusUpdate: (pid, status, error = null) => rpc("wa_status_update", { p_provider_id: pid, p_status: status, p_error: error }),
  inboxClaim: (op, key) => rpc("wa_inbox_claim", { p_operator: op, p_event_key: key }),
  inboxDone: (key) => rpc("wa_inbox_done", { p_event_key: key }),
  bookingsForPhone: (op, phone) => rpc("wa_bookings_for_phone", { p_operator: op, p_phone: phone }),
  driverRespond: (d, o, a) => rpc("wa_driver_respond", { p_driver: d, p_offer: o, p_accept: a }),
  callTransferRequest: (id, reason) => rpc("wa_call_transfer_request", { p_call_id: id, p_reason: reason }),
  customerContext: (op, phone) => rpc("wa_customer_context", { p_operator: op, p_phone: phone }),
  callTranscript: (id, t) => rpc("wa_call_transcript", { p_call_id: id, p_transcript: t }),
  callTransferFailed: (id) => rpc("wa_call_transfer_failed", { p_call_id: id }),
  passengerCancel: (op, phone, ref, ok, via) => rpc("wa_passenger_cancel", { p_operator: op, p_phone: phone, p_reference: ref, p_confirm: ok, p_via: via }),
  rate: (op, phone, id, n, c) => rpc("wa_rate", { p_operator: op, p_phone: phone, p_booking: id, p_score: n, p_comment: c }),
  outboxClaim: async (limit) => q("select * from public.wa_outbox_claim(p_limit => $1)", [limit]),
  outboxFinish: (job, ok, error, final) => rpc("wa_outbox_finish", { p_job: job, p_ok: ok, p_error: error, p_final: final }),
  notificationContext: (kind, payload) => rpc("wa_notification_context", { p_kind: kind, p_payload: payload }),
  openConversationForNotify: (op, wa) => rpc("wa_open_conversation_for_notify", { p_operator: op, p_wa_id: wa }),
  callIncoming: (op, id, wa, name, sdp) => rpc("wa_call_incoming", { p_operator: op, p_call_id: id, p_wa_id: wa, p_name: name, p_sdp: sdp }),
  callTerminated: (id, status, duration, error) => rpc("wa_call_terminated", { p_call_id: id, p_status: status, p_duration: duration, p_error: error }),
  callGet: async (id) => (await q("select * from wa_calls where id = $1", [id]))[0] ?? null,
  callClaim: async (id, user) => { const r = (await q("select (c).* from (select public.wa_call_claim(p_call => $1, p_user => $2) as c) t", [id, user]))[0]; return r?.id ? r : null; },
  callSet: async (id, status, error = null) => { await rpc("wa_call_set", { p_call: id, p_status: status, p_error: error }); },
  callRoute: (op) => rpc("wa_call_route", { p_operator: op }),
  deskBusy: (op) => rpc("wa_desk_busy", { p_operator: op }),
  callOverflowClaim: (id, room) => rpc("wa_call_overflow_claim", { p_call_id: id, p_room: room }),
  callOverflowRelease: async (id) => { await rpc("wa_call_overflow_release", { p_call_id: id }); },
  callBotStarted: (op, id, wa, name, room) => rpc("wa_call_bot_started", { p_operator: op, p_call_id: id, p_wa_id: wa, p_name: name, p_room: room }),
  callBotFallback: async (id, sdp) => { await rpc("wa_call_bot_fallback", { p_call_id: id, p_sdp: sdp }); },
  callByProvider: async (id) => {
    const r = (await q("select * from wa_calls where provider_call_id = $1", [id]))[0];
    return r ? { operatorId: r.operator_id, providerCallId: r.provider_call_id, phone: r.phone_e164, waId: r.wa_id, name: r.caller_name,
      status: r.status, handledBy: r.handled_by, endedAt: r.ended_at?.toISOString?.() ?? r.ended_at, conversationId: r.conversation_id,
      wantsCallback: !!r.wants_callback, bookingId: r.booking_id ?? null, transferRequested: !!r.transfer_requested_at, note: r.bot_note ?? null } : null;
  },
  callNote: async (id, note, callback) => { await rpc("wa_call_bot_note", { p_call_id: id, p_note: note, p_callback: callback }); },
  driverLineEvent: (op, wa, ev, lat, lng, name) => rpc("wa_driver_line", { p_operator: op, p_wa: wa, p_event: ev, p_lat: lat ?? null, p_lng: lng ?? null, p_name: name ?? null }),
  driverLineSeen: (op, wa) => rpc("wa_driver_line_seen", { p_operator: op, p_wa: wa }),
};

const sent: { to: string; m: Outbound }[] = [];
let n = 0;
const sender: Sender = { async send(to, m) { sent.push({ to, m }); return { id: `wamid.out${++n}` }; } };
let deps: ServiceDeps;
let seq = 0;

const PAX = "447700900555";
const hook = (m: Record<string, unknown>, from = PAX, name = "Grace Hopper"): ParsedWebhook => ({
  phoneNumberId: "1", statuses: [], calls: [],
  messages: [{ id: `wamid.in${++seq}`, from, profileName: name, timestamp: 0, rawType: "text", type: "text", ...m } as any],
});
const say = (text: string, from?: string) => processWebhook(hook({ type: "text", text }, from), deps);
const tap = (id: string, from?: string) => processWebhook(hook({ type: "reply", replyId: id, replyTitle: id, rawType: "interactive" }, from), deps);
const lastText = () => { const m = sent.at(-1)!.m; return "text" in m ? m.text : ""; };
import { addDaysLocal, utcToLocalDate } from "@shared/domain/time.ts";
import { zonedToUtc } from "@shared/flights/search.ts";
import type { FlightDeps } from "@shared/whatsapp/flightsChat.ts";

const TODAY = utcToLocalDate(new Date(), "America/Argentina/Buenos_Aires");
const D2 = addDaysLocal(TODAY, 2), FAR = addDaysLocal(TODAY, 20);
const routeCalls: string[] = [];
// Live data for Madrid → Ezeiza only (two real-looking flights landing on D2); other routes fail like a rate limit.
const flights: FlightDeps = {
  async route(dep, arr) {
    routeCalls.push(`${dep}-${arr}`);
    if (dep !== "MAD" || arr !== "EZE") throw new Error("flights_provider_rate_limit_reached");
    return [
      { number: "IB 6845", airline: "Iberia", from: "MAD", to: "EZE", departs: zonedToUtc(addDaysLocal(D2, -1), "23:55", "Europe/Madrid"), arrives: zonedToUtc(D2, "08:40", "America/Argentina/Buenos_Aires") },
      { number: "AR 1133", airline: "Aerolíneas Argentinas", from: "MAD", to: "EZE", departs: zonedToUtc(addDaysLocal(D2, -1), "22:10", "Europe/Madrid"), arrives: zonedToUtc(D2, "06:55", "America/Argentina/Buenos_Aires") },
      { number: "UX 41", airline: "Air Europa", from: "MAD", to: "EZE", departs: zonedToUtc(D2, "23:30", "Europe/Madrid"), arrives: zonedToUtc(addDaysLocal(D2, 1), "08:10", "America/Argentina/Buenos_Aires") },
    ];
  },
  async status(flight, date) {
    if (flight !== "AR1303") return null;
    return { flight: "AR 1303", airline: "Aerolíneas Argentinas", from: "MIA", to: "EZE", date, status: "en_route", scheduled: "06:10", estimated: "06:35", landed: null, terminal: "A", belt: null };
  },
};

beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 10 });
  const store = new PgStore(pool);
  deps = {
    db: waDb, store, sender, statusTokenSecret: "test-secret", publicAppUrl: "https://example.test",
    config: async () => (await store.loadConfig("soytutaxi"))!,
    flights: (cfg, waId) => ({ ...flights, order: async (o) => {
      const r = (await q("select public.wa_flight_order_demo($1, $2, $3) as r", [cfg.operatorId, waId, JSON.stringify({
        name: o.name, passengers: o.passengers, from: o.from, to: o.to, flight: o.offer.number, airline: o.offer.airline,
        departs: o.offer.departs, arrives: o.offer.arrives, totalMinor: o.totalMinor, currency: o.currency })]))[0].r;
      return { pnr: r.pnr };
    } }),
  };
});
afterAll(async () => { await pool?.end(); });

const out = (from: number) => sent.slice(from).map(({ m }) => ("text" in m ? m.text : "") + ("rows" in m ? "\n" + m.rows.map((r) => `[${r.id}] ${r.title} | ${r.description ?? ""}`).join("\n") : "")
  + ("buttons" in m ? "\n" + m.buttons.map((b) => `[${b.id}] ${b.title}`).join(" ") : "")).join("\n---\n");
const booking = async (wa: string) => {
  await tap("review:confirm", wa); await tap("name:profile", wa); await tap("pay:pay_on_pickup_cash", wa);
  const ref = lastText().match(/STT-[A-Z0-9]{6}/)![0];
  return (await q(`select b.flight_designator, b.flight_exception_reason, b.direction, a.iata, b.passengers,
                          to_char(b.flight_local_arrival_date, 'YYYY-MM-DD') as flight_date,
                          to_char(b.agreed_pickup_at at time zone 'America/Argentina/Buenos_Aires', 'YYYY-MM-DD HH24:MI') as pickup
                     from bookings b join airports a on a.id = b.airport_id where b.reference = $1`, [ref]))[0];
};

describe("1. Find my flight while booking an arrival", () => {
  it("live: from Madrid → the arrivals that day → pick one → its landing time is used and the flight is tracked", async () => {
    const W = "5491170000001";
    await say(`Hola, llego a Ezeiza el ${D2.slice(8)}/${D2.slice(5, 7)} a las 8, voy a Palermo, somos 2 con 2 valijas y 1 de mano`, W);
    await say("Honduras 5600", W);
    let s = sent.length;
    const asked = out(s - 1);
    expect(asked).toContain("[fl:search] 🔎 Buscar mi vuelo");
    expect(asked).toContain("[fl:none] No lo tengo");
    await tap("fl:search", W);
    expect(out(s)).toContain("¿Desde qué ciudad sale tu vuelo?");
    s = sent.length;
    await say("Madrid", W);
    const list = out(s);
    expect(list).toContain("Vuelos de *Madrid* que llegan a *Buenos Aires*");
    expect(list).toContain("IB 6845 · llega 08:40");      // closest to the 8:00 said first
    expect(list).toContain("AR 1133 · llega 06:55");
    expect(list).not.toContain("UX 41");                   // lands the next day
    expect(list).not.toContain("simulados");
    s = sent.length;
    await tap("fs:pick:1", W);                             // sorted by landing: AR 1133 (06:55), IB 6845 (08:40)
    const after = out(s);
    expect(after).toContain("Listo: *IB 6845* (Iberia), aterriza a las *08:40*");
    expect(after).toContain("*Vuelo:* IB6845");
    expect(await booking(W)).toMatchObject({ flight_designator: "IB6845", flight_exception_reason: null, iata: "EZE", flight_date: D2, pickup: `${D2} 09:40` });
  });

  it("far ahead (no live data): simulated arrivals, clearly labelled", async () => {
    const W = "5491170000002";
    await say(`Hola, llego a Ezeiza el ${FAR.slice(8)}/${FAR.slice(5, 7)} a las 10, voy a Palermo, somos 1 con 1 valija`, W);
    await say("Honduras 5600", W);
    let s = sent.length;
    await say("no sé el número, vengo de Miami", W);
    const list = out(s);
    expect(list).toContain("Vuelos de *Miami*");
    expect(list).toContain("Horarios simulados (demo)");
    expect(list).toMatch(/\[fs:pick:0\]/);
    s = sent.length;
    await tap("fs:pick:0", W);
    expect(out(s)).toContain("Horario simulado (demo)");
    expect(out(s)).toContain("Resumen de tu reserva");
  });

  it("'No lo tengo' button works like typing it", async () => {
    const W = "5491170000003";
    await say(`Hola, llego a Ezeiza el ${D2.slice(8)}/${D2.slice(5, 7)} a las 8, voy a Palermo, somos 2 con 2 valijas y 1 de mano`, W);
    await say("Honduras 5600", W);
    const s = sent.length;
    await tap("fl:none", W);
    expect(out(s)).toContain("*Vuelo:* pendiente");
    expect(await booking(W)).toMatchObject({ flight_designator: null, flight_exception_reason: "flight_pending" });
  });
});

describe("2. A flight's status", () => {
  it("answers '¿llegó el AR1303?' and 'estado del vuelo AR1303', not a booking that mentions the flight", async () => {
    const W = "5491170000004";
    let s = sent.length;
    await say("¿llegó el AR1303?", W);
    const a = out(s);
    expect(a).toContain("✈️ *AR 1303* · Aerolíneas Argentinas");
    expect(a).toContain("Miami (MIA) → Buenos Aires (EZE)");
    expect(a).toContain("Estado: *En vuelo*");
    expect(a).toContain("Programado 06:10 · Estimado 06:35");
    s = sent.length;
    await say("is AR1303 delayed?", W);
    expect(out(s)).toContain("Status: *In the air*");
    s = sent.length;
    await say("estado del vuelo LA8050 mañana", W);
    expect(out(s)).toContain("No encontré el vuelo *LA 8050*");
    s = sent.length;
    await say("llego en el vuelo a las 10 a Ezeiza, voy a Recoleta", "5491170000009");
    expect(out(s)).not.toContain("DEMO");
    s = sent.length;
    await say("Hola, llego a Ezeiza mañana a las 10 en el AR1303, voy a Palermo, somos 2", "5491170000005");
    expect(out(s)).not.toContain("Estado:");
    expect(out(s)).toContain("Palermo");
  });
});

describe("3. Tickets (demo) and the transfer after", () => {
  it("search → pick → name → confirm: a demo order with a booking code, then the transfer to Ezeiza pre-filled", async () => {
    const W = "5491170000006";
    let s = sent.length;
    await say("quiero comprar un pasaje a Madrid el 20/12, somos 2", W);
    const list = out(s);
    expect(list).toContain("Vuelos de *Buenos Aires* a *Madrid*");
    expect(list).toContain("precio por persona (2 pasajeros)");
    expect(list).toContain("DEMO: vuelos y precios simulados");
    expect(list).toMatch(/\[tk:pick:0\] .+ \| .+ · US\$|\[tk:pick:0\] .+ \| .+ · USD/);
    s = sent.length;
    await tap("tk:pick:0", W);
    expect(out(s)).toContain("[tk:name:profile] Grace Hopper");
    s = sent.length;
    await tap("tk:name:profile", W);
    const sum = out(s);
    expect(sum).toContain("Resumen del pasaje (DEMO)");
    expect(sum).toContain("👤 Grace Hopper + 1");
    expect(sum).toContain("(EZE)");
    s = sent.length;
    await tap("tk:ok", W);
    const done = out(s);
    const pnr = /Código: \*([A-Z0-9]{6})\*/.exec(done)![1];
    expect(done).toContain("DEMO: no es un pasaje real");
    expect(done).toContain("[tk:transfer:dep] 🚕 Sí, el traslado");
    const [order] = await q("select * from flight_orders where pnr = $1", [pnr]);
    expect(order).toMatchObject({ origin: "EZE", destination: "MAD", passengers: 2, passenger_name: "Grace Hopper", is_demo: true });
    s = sent.length;
    await tap("tk:transfer:dep", W);
    const tr = out(s);
    expect(tr).not.toContain("¿Desde o hacia el aeropuerto?");        // direction, airport, day, flight already known
    const c = (await q("select draft, step from wa_conversations where wa_id = $1", [W]))[0];
    expect(c.draft).toMatchObject({ direction: "to_airport", airport: "EZE", passengers: 2 });
    expect(c.draft.flight).toMatch(/^[A-Z0-9]{2}\d+$/);
  });

  it("domestic: Córdoba → Buenos Aires flies into Aeroparque, and the pickup on landing is offered", async () => {
    const W = "5491170000007";
    let s = sent.length;
    await say("pasaje de Córdoba a Buenos Aires mañana", W);
    expect(out(s)).toContain("Vuelos de *Córdoba* a *Buenos Aires (Aeroparque)*");
    await tap("tk:pick:0", W);
    await say("Juan Pérez", W);
    s = sent.length;
    await tap("tk:ok", W);
    expect(out(s)).toContain("Te llevamos a Córdoba o te esperamos al llegar a Buenos Aires (Aeroparque)");
    expect(out(s)).toContain("[tk:transfer:arr] 🚕 Al llegar a AEP");
    await tap("tk:transfer:arr", W);
    const c = (await q("select draft from wa_conversations where wa_id = $1", [W]))[0];
    expect(c.draft).toMatchObject({ direction: "from_airport", airport: "AEP" });
    expect(c.draft.time).toMatch(/^\d\d:\d\d$/);
  });

  it("'cancelar' or ✖ leaves without booking anything", async () => {
    const W = "5491170000008";
    await say("flights to Rome next friday", W);
    await tap("tk:pick:0", W);
    await say("John Smith", W);
    const s = sent.length;
    await tap("tk:no", W);
    expect(out(s)).toContain("nothing was booked");
    expect((await q("select count(*)::int n from flight_orders where wa_id = $1", [W]))[0].n).toBe(0);
  });
});
