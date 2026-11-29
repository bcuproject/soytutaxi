// Driver timetables: weekly hours (incl. past midnight), time off, whole-trip check, who may edit.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_DRIVERS, DEMO_OPERATOR_ID, DEMO_STAFF } from "@shared/domain/fixtures.ts";
import { DB_URL } from "./pgStore.ts";

let pool: pg.Pool;
const [ADMIN, DISPATCHER, FINANCE] = ["admin", "dispatcher", "finance"].map((r) => DEMO_STAFF.find((s) => s.role === r)!.userId);
const [A, B] = [DEMO_DRIVERS[0].id, DEMO_DRIVERS[2].id];
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows);
async function as<T = any>(sub: string, sql: string, params: unknown[] = []): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin"); await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [sub]);
    const r = await c.query(sql, params); await c.query("commit"); return r.rows[0]?.r as T;
  } catch (e) { await c.query("rollback").catch(() => {}); throw e; } finally { c.release(); }
}
const fails = (p: Promise<unknown>) => p.then(() => "ok", (e: Error) => e.message);
const TZ = "America/Argentina/Buenos_Aires";
/** Does driver d work from local "YYYY-MM-DD HH:MM" for `min` minutes? (2027-03-01 is a Monday) */
const works = async (d: string, local: string, min: number) =>
  (await q(`select app.driver_works_at($1, ($2::timestamp at time zone '${TZ}'), ($2::timestamp at time zone '${TZ}') + make_interval(mins => $3), '${TZ}') as r`,
    [d, local, min]))[0].r as boolean;
const save = (who: string, d: string, p: unknown) => as(who, "select driver_timetable_set($1::jsonb, $2) as r", [JSON.stringify(p), d]);

beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 10 });
  for (const s of DEMO_STAFF) {
    await q("insert into auth.users (id, email) values ($1, $2)", [s.userId, s.email]);
    await q("select app.grant_role_by_email('soytutaxi', $1, $2)", [s.email, s.role]);
  }
  await q("delete from driver_availability");
});
afterAll(async () => { await pool?.end(); });

describe("driver timetables", () => {
  it("no timetable: available, unless the policy requires one", async () => {
    expect(await works(A, "2027-03-02 06:00", 60)).toBe(true);
    await q(`update policies set config = config || '{"require_timetable": true}'::jsonb where operator_id = $1`, [DEMO_OPERATOR_ID]);
    expect(await works(A, "2027-03-02 06:00", 60)).toBe(false);
    await q(`update policies set config = config || '{"require_timetable": false}'::jsonb where operator_id = $1`, [DEMO_OPERATOR_ID]);
  });

  it("weekly hours: the whole trip must fit, not just the pickup", async () => {
    const r = await save(DISPATCHER, A, { shifts: [1, 2, 3, 4, 5].map((w) => ({ weekday: w, start: "05:00", end: "14:00" })) });
    expect(r.shifts).toHaveLength(5);
    expect(await works(A, "2027-03-02 06:00", 60)).toBe(true);    // Tue
    expect(await works(A, "2027-03-02 13:30", 60)).toBe(false);   // ends 14:30, after the shift
    expect(await works(A, "2027-03-02 04:30", 60)).toBe(false);   // starts before
    expect(await works(A, "2027-03-06 06:00", 60)).toBe(false);   // Saturday: day off
  });

  it("night shifts past midnight, and back-to-back ranges join up", async () => {
    await save(ADMIN, B, { shifts: [{ weekday: 5, start: "22:00", end: "06:00" }, { weekday: 1, start: "05:00", end: "10:00" }, { weekday: 1, start: "10:00", end: "14:00" }] });
    expect(await works(B, "2027-03-06 04:30", 60)).toBe(true);    // Sat 04:30, inside Friday's night shift
    expect(await works(B, "2027-03-05 23:30", 120)).toBe(true);   // Fri 23:30 → 01:30
    expect(await works(B, "2027-03-06 05:30", 60)).toBe(false);   // runs past 06:00
    expect(await works(B, "2027-03-01 09:30", 60)).toBe(true);    // Mon 09:30–10:30 across the two ranges
  });

  it("time off always wins", async () => {
    const off = { from: "2027-03-02T09:00:00-03:00", to: "2027-03-02T12:00:00-03:00", note: "médico" };
    const r = await save(DISPATCHER, A, { shifts: [1, 2, 3, 4, 5].map((w) => ({ weekday: w, start: "05:00", end: "14:00" })), timeOff: [off] });
    expect(r.timeOff).toHaveLength(1);
    expect(r.timeOff[0]).toMatchObject({ note: "médico" });
    expect(await works(A, "2027-03-02 06:00", 60)).toBe(true);
    expect(await works(A, "2027-03-02 08:30", 60)).toBe(false);
  });

  it("eligibility uses it: an offer can't go to a driver outside their hours", async () => {
    const b = (await q("select * from bookings where reference = 'STT-DEM001'"))[0];
    const local = (await q(`select to_char(agreed_pickup_at at time zone '${TZ}', 'HH24:MI') t, extract(dow from agreed_pickup_at at time zone '${TZ}')::int w from bookings where id = $1`, [b.id]))[0];
    await save(ADMIN, B, { shifts: [{ weekday: local.w, start: "00:00", end: "00:01" }] });   // a 1-minute shift: never the trip
    const v = (await q("select app.driver_vehicle_at($1, $2) v", [B, b.agreed_pickup_at]))[0].v;
    expect((await q("select app.ineligible_reason(b, $2, $3) r from bookings b where id = $1", [b.id, B, v]))[0].r).toBe("outside_working_hours");
    void local;
  });

  it("who may read and change it", async () => {
    expect(await as(DISPATCHER, "select driver_timetable_get($1) as r", [A])).toMatchObject({ requireTimetable: false });
    expect(await fails(as(FINANCE, "select driver_timetable_get($1) as r", [A]))).toBe("forbidden");
    expect(await fails(save(FINANCE, A, { shifts: [] }))).toBe("forbidden");
    expect(await fails(save(ADMIN, A, { shifts: [{ weekday: 9, start: "05:00", end: "06:00" }] }))).toBe("invalid_timetable");
    expect(await fails(save(ADMIN, A, { shifts: [{ weekday: 1, start: "5am", end: "06:00" }] }))).toBe("invalid_timetable");
    expect(await fails(save(ADMIN, A, { shifts: [], timeOff: [{ from: "2027-03-02T12:00:00Z", to: "2027-03-02T09:00:00Z" }] }))).toBe("invalid_time_off");
    const all = await as(DISPATCHER, "select dispatch_timetables() as r");
    expect(Object.keys(all)).toContain(A);
    const who = await as(DISPATCHER, `select dispatch_who_works(('2027-03-02 06:00'::timestamp at time zone '${TZ}'), 60) as r`);
    expect(who.find((x: { driverId: string }) => x.driverId === A)).toMatchObject({ works: true, hasTimetable: true });
  });
});
