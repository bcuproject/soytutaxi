// Driver rota (3 Dec): the team is told when a driver changes their own hours, and about hours in the next 48 h
// with no driver on their timetable.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_DRIVERS, DEMO_OPERATOR_ID, DEMO_STAFF } from "@shared/domain/fixtures.ts";
import { DB_URL } from "./pgStore.ts";

let pool: pg.Pool;
const DISPATCHER = DEMO_STAFF.find((s) => s.role === "dispatcher")!.userId;
const DRIVER_USER = "a0000000-0000-4000-8000-0000000000d1";
const A = DEMO_DRIVERS[0].id;
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows);
async function as<T = any>(sub: string, sql: string, params: unknown[] = []): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin"); await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [sub]);
    const r = await c.query(sql, params); await c.query("commit"); return r.rows[0]?.r as T;
  } catch (e) { await c.query("rollback").catch(() => {}); throw e; } finally { c.release(); }
}
const alerts = async (like: string) => (await q("select payload from outbox_jobs where kind = 'notify.staff.alert' and dedupe_key like $1 order by created_at", [like]))
  .map((r) => r.payload as { phone: string; text: string });
const TZ = "America/Argentina/Buenos_Aires";

beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 10 });
  for (const s of DEMO_STAFF) {
    await q("insert into auth.users (id, email) values ($1, $2)", [s.userId, s.email]);
    await q("select app.grant_role_by_email('soytutaxi', $1, $2)", [s.email, s.role]);
  }
  await q("insert into auth.users (id, email) values ($1, 'martin@example.test')", [DRIVER_USER]);
  await q("update drivers set auth_user_id = $1 where id = $2", [DRIVER_USER, A]);
  await q("delete from driver_availability");
  await q(`insert into desk_settings (operator_id, alert_phones) values ($1, '{+447700900001}')
           on conflict (operator_id) do update set alert_phones = excluded.alert_phones`, [DEMO_OPERATOR_ID]);
});
afterAll(async () => { await pool?.end(); });

describe("driver changes their hours in the app", () => {
  it("the team gets one WhatsApp with the new hours and time off; staff edits don't alert", async () => {
    const from = new Date(Date.now() + 2 * 86_400_000), to = new Date(Date.now() + 4 * 86_400_000);
    await as(DRIVER_USER, "select driver_timetable_set($1::jsonb) as r", [JSON.stringify({
      shifts: [{ weekday: 1, start: "05:00", end: "14:00" }, { weekday: 5, start: "22:00", end: "06:00" }],
      timeOff: [{ from: from.toISOString(), to: to.toISOString(), note: "vacaciones" }] })]);
    await as(DRIVER_USER, "select driver_timetable_set($1::jsonb) as r", [JSON.stringify({ shifts: [{ weekday: 1, start: "05:00", end: "14:00" }], timeOff: [] })]);
    const got = await alerts(`staff:tt:${A}:%`);
    expect(got).toHaveLength(1);                                         // two saves within 10 min: one alert
    expect(got[0].phone).toBe("+447700900001");
    expect(got[0].text).toContain("📅 Martín Gómez cambió su horario en la app:");
    expect(got[0].text).toContain("lun 05:00–14:00, vie 22:00–06:00");
    expect(got[0].text).toMatch(/Ausente: \d\d\/\d\d \d\d:\d\d → \d\d\/\d\d \d\d:\d\d \(vacaciones\)/);
    await q("delete from outbox_jobs where kind = 'notify.staff.alert'");
    await as(DISPATCHER, "select driver_timetable_set($1::jsonb, $2) as r", [JSON.stringify({ shifts: [{ weekday: 2, start: "08:00", end: "12:00" }] }), A]);
    expect(await alerts("staff:tt:%")).toHaveLength(0);
  });
});

describe("hours with no driver in the next 48 h", () => {
  it("one alert per gap, not repeated; nothing while some drivers have no timetable", async () => {
    await q("delete from driver_availability");
    await q("delete from outbox_jobs where kind = 'notify.staff.alert'");
    const now = new Date("2027-03-01T12:07:00Z");                       // Monday 09:07 in Buenos Aires
    // Only driver A has hours: Mon–Sun 06:00–22:00. The other drivers have no timetable → count as available: no gaps.
    for (let w = 0; w < 7; w++) await q(`insert into driver_availability (operator_id, driver_id, kind, weekday, start_local, end_local, effective)
      values ($1, $2, 'recurring_shift', $3, '06:00', '22:00', daterange('2027-01-01', null))`, [DEMO_OPERATOR_ID, A, w]);
    expect((await q("select app.queue_rota_gaps($1) as n", [now]))[0].n).toBe(0);
    // Once every driver's hours are loaded (others: none on any day = off), the nights are gaps.
    for (const d of DEMO_DRIVERS.slice(1)) await q(`insert into driver_availability (operator_id, driver_id, kind, weekday, start_local, end_local, effective)
      values ($1, $2, 'recurring_shift', 3, '10:00', '11:00', daterange('2027-01-01', null))`, [DEMO_OPERATOR_ID, d.id]);
    expect((await q("select app.queue_rota_gaps($1) as n", [now]))[0].n).toBe(2);   // Mon 22:00–Tue 06:00 and Tue 22:00–Wed 06:00
    const got = await alerts("staff:gap:%");
    expect(got.map((a) => a.text.split("\n")[0])).toEqual([
      "🕳️ Sin choferes en horario: lun 01/03 22:00 – mar 02/03 06:00",
      "🕳️ Sin choferes en horario: mar 02/03 22:00 – mié 03/03 06:00",
    ]);
    expect((await q("select app.queue_rota_gaps($1) as n", [now]))[0].n).toBe(0);   // same gaps: no repeat
    expect((await q("select app.queue_rota_gaps($1) as n", [new Date("2027-03-01T12:30:00Z")]))[0].n).toBe(0);  // not minute 7
    // An hour later, inside no gap: still the same two, nothing new.
    const later = (await q("select app.queue_rota_gaps($1) as n", [new Date("2027-03-01T13:07:00Z")]))[0].n;
    expect(later).toBe(0);
    // Inside the first gap the next morning (Tue 00:07 local): its continuation isn't announced again; only the new
    // Wednesday night that now comes into the 48 h, cut at the end of the window ("o más").
    expect((await q("select app.queue_rota_gaps($1) as n", [new Date("2027-03-02T03:07:00Z")]))[0].n).toBe(1);
    expect((await alerts("staff:gap:%")).map((a) => a.text.split("\n")[0]).at(-1)).toBe("🕳️ Sin choferes en horario: mié 03/03 22:00 – jue 04/03 00:00 (o más)");
  });

  it("time off makes a gap too, and the staff alerts job runs the check", async () => {
    await q("delete from outbox_jobs where kind = 'notify.staff.alert'");
    await q(`insert into driver_availability (operator_id, driver_id, kind, during, note)
             values ($1, $2, 'unavailable', tstzrange(('2027-03-03 12:00'::timestamp at time zone '${TZ}'), ('2027-03-03 14:00'::timestamp at time zone '${TZ}'), '[)'), 'médico')`,
      [DEMO_OPERATOR_ID, A]);
    await q("select app.queue_staff_alerts($1)", [new Date("2027-03-02T12:07:00Z")]);
    const got = (await alerts("staff:gap:%")).map((a) => a.text.split("\n")[0]);
    expect(got).toContain("🕳️ Sin choferes en horario: mié 03/03 12:00 – 14:00");
  });
});
