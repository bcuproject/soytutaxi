// Staff alerts and stalled-chat nudges (review log, 1 Dec), on Postgres.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handle, type HandlerContext } from "@shared/api/handler.ts";
import { addDaysLocal, utcToLocalDate } from "@shared/domain/time.ts";
import { DB_URL, PgStore } from "./pgStore.ts";

let pool: pg.Pool; let ctx: HandlerContext; let op: string;
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await handle(new Request(`https://x.supabase.co/functions/v1/api${path}`, {
    method, headers: { "content-type": "application/json", "x-session-id": "alerttest_session_0001", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), ctx);
  return { status: res.status, body: await res.json() };
};
let n = 0;
async function book() {
  const qt = await call("POST", "/quotes", {
    direction: "city", airport: "", zoneCode: "",
    place: { text: "Av. Corrientes 1659", lat: -34.6045, lng: -58.3915 }, dropoff: { text: "Puerto Madero", lat: -34.6118, lng: -58.3627 },
    date: addDaysLocal(utcToLocalDate(new Date()), 3), time: "10:00", passengers: 2, largeBags: 1, carryOn: 0, locale: "es-AR",
  });
  const b = await call("POST", "/bookings", { quoteId: qt.body.quoteId, contact: { name: "Ana", phone: "+5491100001111", locale: "es-AR" }, paymentMode: "pay_on_pickup_cash" },
    { "idempotency-key": `alert-test-${++n}-000000` });
  expect(b.status).toBe(201);
  return (await q("select * from bookings where reference = $1", [b.body.reference]))[0];
}
const jobs = async (kind: string) => q("select dedupe_key, payload from outbox_jobs where kind = $1 order by created_at", [kind]);

beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 5 });
  ctx = { store: new PgStore(pool), statusTokenSecret: "s", operatorSlug: "soytutaxi", publicAppUrl: "https://example.test" };
  op = (await q("select id from operators where slug = 'soytutaxi'"))[0].id;
});
afterAll(async () => { await pool?.end(); });

describe("staff alerts", () => {
  it("nothing is sent until the team's numbers are set", async () => {
    const b = await book();
    await q("update bookings set agreed_pickup_at = now() + interval '2 hours', board_hold = true where id = $1", [b.id]);
    await q("select app.queue_staff_alerts()");
    expect(await jobs("notify.staff.alert")).toEqual([]);
    await q("update bookings set state = 'cancelled', cancelled_reason = 'test' where id = $1", [b.id]);
  });

  it("no driver 3 h and 1 h before pickup: one alert per threshold and number", async () => {
    await q(`insert into desk_settings (operator_id, alert_phones) values ($1, '{+447700900001,+5491100009999}')
             on conflict (operator_id) do update set alert_phones = excluded.alert_phones`, [op]);
    const b = await book();
    await q("update bookings set agreed_pickup_at = now() + interval '2 hours', board_hold = true where id = $1", [b.id]);
    await q("select app.queue_staff_alerts()");
    await q("select app.queue_staff_alerts()");                              // run again: no duplicates
    let a = (await jobs("notify.staff.alert")).filter((j) => j.dedupe_key.includes(b.id));
    expect(a).toHaveLength(2);
    expect(a[0].payload.text).toContain("Sin chofer");
    expect(a[0].payload.text).toContain(b.reference);
    expect(a.map((j) => j.payload.phone).sort()).toEqual(["+447700900001", "+5491100009999"]);
    await q("update bookings set agreed_pickup_at = now() + interval '40 minutes' where id = $1", [b.id]);
    await q("select app.queue_staff_alerts()");
    a = (await jobs("notify.staff.alert")).filter((j) => j.dedupe_key.includes(b.id));
    expect(a).toHaveLength(4);
    expect(a[3].payload.text).toContain("menos de 1 h");
    await q("update bookings set state = 'cancelled', cancelled_reason = 'test' where id = $1", [b.id]);
  });

  it("critical exceptions and flights that don't exist are sent to the team", async () => {
    const b = await book();
    await q("update bookings set agreed_pickup_at = now() + interval '20 hours' where id = $1", [b.id]);
    await q("select app.raise_exception_once(b, 'no_driver_available', 'critical', 'No hay choferes libres para ' || b.reference) from bookings b where b.id = $1", [b.id]);
    await q("select app.queue_staff_alerts()");
    const a = (await jobs("notify.staff.alert")).filter((j) => j.payload.text.includes("No hay choferes"));
    expect(a).toHaveLength(2);
    await q("update bookings set direction = 'from_airport', flight_designator = 'AR131', flight_local_arrival_date = current_date where id = $1", [b.id]);
    await q("select public.flight_tracking_not_found($1)", [b.id]);
    await q("select public.flight_tracking_not_found($1)", [b.id]);         // once
    expect((await q("select count(*)::int as n from exceptions where booking_id = $1 and kind = 'flight_not_found'", [b.id]))[0].n).toBe(1);
    await q("select app.queue_staff_alerts()");
    expect((await jobs("notify.staff.alert")).filter((j) => j.payload.text.includes("AR131 no figura"))).toHaveLength(2);
    await q("update bookings set state = 'cancelled', cancelled_reason = 'test' where id = $1", [b.id]);
  });

  it("a trip still 'confirmed' 3 h after pickup is flagged once", async () => {
    const b = await book();
    await q("update bookings set state = 'confirmed', agreed_pickup_at = now() - interval '4 hours' where id = $1", [b.id]);
    await q("select app.queue_staff_alerts()");
    await q("select app.queue_staff_alerts()");
    expect((await jobs("notify.staff.alert")).filter((j) => j.dedupe_key.startsWith(`staff:unclosed:${b.id}`))).toHaveLength(2);
    await q("update bookings set state = 'cancelled', cancelled_reason = 'test' where id = $1", [b.id]);
  });

  it("a booking chat that stopped mid-way gets one nudge and one staff alert", async () => {
    const [c] = await q(`insert into wa_conversations (operator_id, wa_id, phone_e164, profile_name, kind, step, draft, last_inbound_at)
      values ($1, '5491172092323', '+5491172092323', 'Traslados Premium', 'passenger', 'time', '{"airport":"EZE","placeText":"Gurruchaga 1848"}', now() - interval '40 minutes') returning id`, [op]);
    await q(`insert into wa_messages (operator_id, conversation_id, direction, kind, preview, created_at)
      values ($1, $2, 'out', 'text', '¿A qué hora te buscamos?', now() - interval '39 minutes')`, [op, c.id]);
    await q("select app.queue_staff_alerts()");
    await q("select app.queue_staff_alerts()");
    const nudge = await jobs("notify.passenger.nudge");
    expect(nudge).toHaveLength(1);
    expect(nudge[0].payload).toMatchObject({ phone: "+5491172092323" });
    expect(nudge[0].payload.text).toContain("¿Seguimos con tu reserva?");
    const st = (await jobs("notify.staff.alert")).filter((j) => j.dedupe_key.startsWith(`staff:stalled:${c.id}`));
    expect(st).toHaveLength(2);
    expect(st[0].payload.text).toContain("Traslados Premium");
    expect(st[0].payload.text).toContain('"time"');
    // Chats where the passenger wrote last, or that staff handle, are left alone.
    const [c2] = await q(`insert into wa_conversations (operator_id, wa_id, phone_e164, kind, step, last_inbound_at, needs_staff)
      values ($1, '5491100005555', '+5491100005555', 'passenger', 'flight', now() - interval '50 minutes', true) returning id`, [op]);
    await q("select app.queue_staff_alerts()");
    expect((await jobs("notify.passenger.nudge")).filter((j) => j.payload.conversation_id === c2.id)).toEqual([]);
  });

  it("WhatsApp change: the booking is loaded for its own phone only, and changed with a new quote via whatsapp", async () => {
    const b = await book();
    const [x] = await q("select public.wa_booking_for_change($1, '+5491100001111', $2) as s", [op, b.reference.toLowerCase()]);
    expect(x.s).toMatchObject({ reference: b.reference, direction: "city", passengers: 2, largeBags: 1, paymentMode: "pay_on_pickup_cash", name: "Ana" });
    expect(x.s.pickup.label).toContain("Corrientes");
    expect((await q("select public.wa_booking_for_change($1, '+5491199999999', $2) as s", [op, b.reference]))[0].s).toBeNull();
  });

  it("the 24 h window lookup matches the number in any format", async () => {
    expect((await q("select public.wa_last_inbound($1, '+54 9 11 7209-2323') as t", [op]))[0].t).not.toBeNull();
  });
});

describe("callback requests from Sofía (2 Dec: Nicolás's Córdoba request reached nobody)", () => {
  const callRow = async (id: string, extra: string, args: unknown[] = []) => {
    const conv = (await q("select (public.wa_open_conversation($1, '5491124073544', 'Nicolas Poc')).id as id", [op]))[0].id;
    await q(`insert into wa_calls (operator_id, conversation_id, provider_call_id, wa_id, phone_e164, caller_name, status, handled_by, ${extra.split("=")[0]})
             values ($1, $2, $3, '5491124073544', '+5491124073544', 'Nicolas Poc', 'ended', 'bot', $4)`, [op, conv, id, ...args]);
  };
  it("alerts the team once per call, with Sofía's note, only for recent calls with nothing booked", async () => {
    await q(`insert into desk_settings (operator_id, alert_phones) values ($1, '{+447700900001}')
             on conflict (operator_id) do update set alert_phones = excluded.alert_phones`, [op]);
    const note = "Reserva desde el aeropuerto de Córdoba al Hotel Córdoba mañana a las 6 AM, 2 personas. Falta el número de vuelo.";
    await callRow("wacid.CB1", "started_at=", [new Date(Date.now() - 5 * 60_000)]);
    await q("update wa_calls set wants_callback = true, bot_note = $2, ended_at = now() - interval '2 minutes' where provider_call_id = $1", ["wacid.CB1", note]);
    // Old request (yesterday) and one already booked: no alert.
    await callRow("wacid.CB2", "started_at=", [new Date(Date.now() - 26 * 3600_000)]);
    await q("update wa_calls set wants_callback = true, bot_note = 'old', ended_at = now() - interval '26 hours' where provider_call_id = 'wacid.CB2'");
    const bk = (await q("select id from bookings limit 1"))[0].id;
    await callRow("wacid.CB3", "started_at=", [new Date(Date.now() - 5 * 60_000)]);
    await q("update wa_calls set wants_callback = true, bot_note = 'booked', booking_id = $1, ended_at = now() where provider_call_id = 'wacid.CB3'", [bk]);

    expect((await q("select app.queue_callback_alerts() as n"))[0].n).toBe(1);
    const sent = (await jobs("notify.staff.alert")).filter((j) => j.dedupe_key.startsWith("staff:callback:"));
    expect(sent).toHaveLength(1);
    expect(sent[0].payload.phone).toBe("+447700900001");
    expect(sent[0].payload.text).toContain("📞 Pedido para devolver");
    expect(sent[0].payload.text).toContain("Nicolas Poc +5491124073544");
    expect(sent[0].payload.text).toContain("Hotel Córdoba");
    // Once per call.
    expect((await q("select app.queue_callback_alerts() as n"))[0].n).toBe(0);
  });
});
