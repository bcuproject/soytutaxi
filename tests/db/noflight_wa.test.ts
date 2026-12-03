// Arrivals without a flight number on WhatsApp, end to end on Postgres (2 Dec, Jacktaxi: "if the passenger doesn't
// know his flight number the system moves forward"): typed text, voice notes, English.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_STAFF } from "@shared/domain/fixtures.ts";
import type { Outbound, ParsedWebhook, Sender } from "@shared/whatsapp/meta.ts";
import { processWebhook, type ServiceDeps, type WaDb } from "@shared/whatsapp/service.ts";
import { DB_URL, PgStore } from "./pgStore.ts";
import { ApiError } from "@shared/api/store.ts";

let pool: pg.Pool;
const DISPATCHER = DEMO_STAFF[1].userId;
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

beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 10 });
  await q(`insert into auth.users (id, email) values ($1,$2)`, [DISPATCHER, DEMO_STAFF[1].email]);
  await q("select app.grant_role_by_email('soytutaxi', $1, 'dispatcher')", [DEMO_STAFF[1].email]);
  const store = new PgStore(pool);
  deps = {
    db: waDb, store, sender, statusTokenSecret: "test-secret", publicAppUrl: "https://example.test",
    config: async () => (await store.loadConfig("soytutaxi"))!,
  };
});
afterAll(async () => { await pool?.end(); });

const out = (from: number) => sent.slice(from).map(({ m }) => ("text" in m ? m.text : JSON.stringify(m))).join("\n---\n");
const voice = (text: string, from?: string) => processWebhook(hook({ type: "audio", rawType: "audio", audio: { id: "123456789" } }, from),
  { ...deps, transcribe: async () => text });

const finish = async (wa: string) => {
  await tap("review:confirm", wa); await tap("name:profile", wa); await tap("pay:pay_on_pickup_cash", wa);
  const ref = lastText().match(/STT-[A-Z0-9]{6}/)![0];
  return (await q(`select b.flight_designator, b.flight_exception_reason, b.flight_exception_by, b.state, b.large_bags, b.carry_on, b.passengers,
                          a.iata, z.code as zone, to_char(b.agreed_pickup_at at time zone 'America/Argentina/Buenos_Aires', 'HH24:MI') as pickup
                     from bookings b join airports a on a.id = b.airport_id join zones z on z.id = b.zone_id where b.reference = $1`, [ref]))[0];
};
const FLIGHT_Q = /número de vuelo\?|flight number\?/;

describe("WhatsApp arrivals without a flight number (end to end)", () => {
  it("typed: asked once, 'no lo tengo' goes on to the price and books it as flight pending", async () => {
    const W = "5491160000001";
    await say("Hola, llego a Ezeiza pasado mañana a las 10:00, voy a Palermo, somos 2 con 2 valijas y 1 de mano", W);
    let s = sent.length;
    await say("Honduras 5600", W);
    expect(out(s)).toMatch(FLIGHT_Q);
    expect(out(s)).toContain("Si no lo tenés, escribí *no lo tengo* y seguimos igual");
    s = sent.length;
    await say("no lo tengo", W);
    expect(out(s)).toContain("Seguimos con la hora de aterrizaje que nos diste (10:00)");
    expect(out(s)).toContain("*Vuelo:* pendiente");
    expect(out(s)).toMatch(/USD\s30,00/);
    expect(out(s)).not.toMatch(FLIGHT_Q);
    expect(await finish(W)).toMatchObject({ flight_designator: null, flight_exception_reason: "flight_pending", flight_exception_by: null,
      state: "needs_driver", iata: "EZE", zone: "palermo", pickup: "11:00", passengers: 2, large_bags: 2, carry_on: 1 });
  });

  it("voice notes: the same answer said in a voice note works", async () => {
    const W = "5491160000002";
    await voice("Hola, quiero un traslado desde Aeroparque a Recoleta pasado mañana a las 9 de la mañana, somos 3 con 3 valijas", W);
    let s = sent.length;
    await voice("Avenida Alvear 1891", W);
    // "un traslado … a las 9" is the time for the car (a2fc330, 3 Dec): the landing time is asked, not assumed.
    expect(out(s)).toMatch(/aterriza/);
    s = sent.length;
    await voice("Aterrizo a las 8 y media", W);
    expect(out(s)).toMatch(FLIGHT_Q);
    s = sent.length;
    await voice("No, todavía no lo tengo, te lo paso después", W);
    expect(out(s)).toContain("*Vuelo:* pendiente");
    expect(await finish(W)).toMatchObject({ flight_exception_reason: "flight_pending", iata: "AEP", zone: "recoleta", passengers: 3, large_bags: 3 });
  });

  it("said up front in a voice note: the flight number is never asked", async () => {
    const W = "5491160000003";
    await voice("Hola, quiero un traslado desde Aeroparque a Recoleta pasado mañana a las 9 de la mañana, somos 3 con 3 valijas, no tengo el número de vuelo", W);
    const s = sent.length;
    await voice("Avenida Alvear 1891", W);
    expect(out(s)).not.toMatch(FLIGHT_Q);
    expect(out(s)).toContain("*Vuelo:* pendiente");
    expect(await finish(W)).toMatchObject({ flight_exception_reason: "flight_pending", pickup: "09:30" });
  });

  it("English: 'I don't have it', and '2 large bags' is two suitcases", async () => {
    const W = "447700900777";
    await say("Hi, I land at Ezeiza the day after tomorrow at 10:00, going to Palermo, 2 people, 2 large bags and 1 carry-on", W);
    let s = sent.length;
    await say("Honduras 5600", W);
    expect(out(s)).toContain("If you don't have it, type *I don't have it*");
    s = sent.length;
    await say("I don't have it", W);
    expect(out(s)).toContain("*Flight:* to follow");
    expect(out(s)).toContain("2 suitcases");
    expect(await finish(W)).toMatchObject({ flight_exception_reason: "flight_pending", large_bags: 2, carry_on: 1 });
  });

  it("a flight number sent at the summary replaces 'pending'", async () => {
    const W = "5491160000004";
    await say("Hola, llego a Ezeiza pasado mañana a las 10:00, voy a Palermo, somos 2 con 2 valijas y 1 de mano, no tengo el número de vuelo", W);
    await say("Honduras 5600", W);
    const s = sent.length;
    await say("ah ya lo tengo, es el AR1303", W);
    expect(out(s)).toContain("*Vuelo:* AR1303");
    expect(out(s)).not.toContain("pendiente");
    expect(await finish(W)).toMatchObject({ flight_designator: "AR1303", flight_exception_reason: null });
  });
});
