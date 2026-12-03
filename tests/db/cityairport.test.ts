// A city trip to or from one of our airports (2 Dec log: "aeropuerto ezeiza" as the destination was asked again).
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

const out = (from: number) => sent.slice(from).map(({ m }) => ("text" in m ? m.text : "")).join("\n---\n");

describe("a city trip to or from one of our airports becomes an airport trip", () => {
  it("'aeropuerto ezeiza' as the destination: not asked again, priced as Palermo → Ezeiza", async () => {
    const W = "5491180000001";
    await say("quiero hacer una reserva", W);
    await tap("dir:city", W);
    await say("gral martin de gainza 1053", W);
    const s = sent.length;
    await say("aeropuerto ezeiza", W);
    expect(out(s)).not.toContain("¿A dónde vas?");
    const c = (await q("select step, draft from wa_conversations where wa_id = $1", [W]))[0];
    expect(c.draft).toMatchObject({ direction: "to_airport", airport: "EZE", placeText: "gral martin de gainza 1053" });
    expect(c.draft.dropoffText).toBeUndefined();
  });

  it("the same with 'Aeroparque' and 'Ezeiza' alone", async () => {
    for (const [W, said, ap] of [["5491180000002", "aeroparque", "AEP"], ["5491180000003", "a Ezeiza", "EZE"]] as const) {
      await say("quiero hacer una reserva", W);
      await tap("dir:city", W);
      await say("gral martin de gainza 1053", W);
      await say(said, W);
      const c = (await q("select draft from wa_conversations where wa_id = $1", [W]))[0];
      expect(c.draft, said).toMatchObject({ direction: "to_airport", airport: ap });
    }
  });

  it("picked up at the airport: a trip from the airport, then the address is asked", async () => {
    const W = "5491180000004";
    await say("quiero hacer una reserva", W);
    await tap("dir:city", W);
    const s = sent.length;
    await say("en el aeropuerto de Ezeiza", W);
    const c = (await q("select draft from wa_conversations where wa_id = $1", [W]))[0];
    expect(c.draft).toMatchObject({ direction: "from_airport", airport: "EZE" });
    expect(out(s)).not.toContain("¿A dónde vas?");
  });

  it("an ordinary city destination is unchanged", async () => {
    const W = "5491180000005";
    await say("quiero hacer una reserva", W);
    await tap("dir:city", W);
    await say("gral martin de gainza 1053", W);
    await say("Teatro Colón", W);
    const c = (await q("select draft from wa_conversations where wa_id = $1", [W]))[0];
    expect(c.draft).toMatchObject({ direction: "city", dropoffText: "Teatro Colón" });
  });

  it("a pickup with street, number and neighbourhood ('Honduras 5600, Palermo') is taken on a city trip", async () => {
    const W = "5491180000006";
    await say("quiero hacer una reserva", W);
    await tap("dir:city", W);
    const s = sent.length;
    await say("Honduras 5600, Palermo", W);
    expect(out(s)).toContain("¿A dónde vas?");
    const c = (await q("select draft from wa_conversations where wa_id = $1", [W]))[0];
    expect(c.draft).toMatchObject({ direction: "city", placeText: "Honduras 5600, Palermo" });
  });
});
