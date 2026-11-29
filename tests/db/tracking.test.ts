// Passenger tracking link: messages when the driver leaves / arrives, and the live position on the status page.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_DRIVERS } from "@shared/domain/fixtures.ts";
import { DB_URL } from "./pgStore.ts";

let pool: pg.Pool;
const DU = DEMO_DRIVERS.map((_, i) => `88888888-0000-4000-8000-00000000000${i + 1}`);
const DID = DEMO_DRIVERS.map((d) => d.id);
const D = DEMO_DRIVERS.findIndex((d) => d.fullName === "Carla Medina");
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows);

async function asDriver(i: number, sql: string, params: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [DU[i]]);
    const r = await c.query(sql, params);
    await c.query("commit");
    return r.rows[0]?.r;
  } catch (e) { await c.query("rollback").catch(() => {}); throw e; } finally { c.release(); }
}
const status = async (ref: string) => {
  const [b] = await q("select status_token_hash from bookings where reference = $1", [ref]);
  return (await q("select get_booking_status($1, $2) as r", [ref, b.status_token_hash]))[0].r;
};

beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 5 });
  for (let i = 0; i < 6; i++) {
    await q("insert into auth.users (id, email) values ($1, $2)", [DU[i], `driver${i + 1}@demo.test`]);
    await q("select app.link_driver_by_email($1, $2)", [DID[i], `driver${i + 1}@demo.test`]);
  }
});
afterAll(async () => { await pool?.end(); });

describe("passenger tracking link", () => {
  it("before the driver leaves: driver and car shown, no position", async () => {
    const s = await status("STT-DEM005");
    expect(s.bookingState).toBe("confirmed");
    expect(s.trip).toMatchObject({ stage: "scheduled", driver: null, etaMin: null });
    expect(s.trip.driverName).toBe(DEMO_DRIVERS[D].fullName.split(" ")[0]);
    expect(s.trip.plate).toBeTruthy();
    expect(s.trip.pickupPoint).toMatchObject({ lat: expect.any(Number), lng: expect.any(Number) });
  });

  it("'Salgo para buscar' queues the WhatsApp message; the page shows the car and an ETA", async () => {
    const jobs = await asDriver(D, "select driver_jobs() as r");
    const job = jobs.find((j: any) => j.reference === "STT-DEM005");
    // A position from 10 minutes ago is not shown before the driver leaves…
    await q(`insert into driver_locations (driver_id, operator_id, lat, lng, heading, recorded_at)
             select id, operator_id, -34.70, -58.45, 200, now() - interval '1 minute' from drivers where id = $1`, [DID[D]]);
    expect((await status("STT-DEM005")).trip.driver).toBeNull();

    const r = await asDriver(D, "select driver_trip_progress($1,'en_route',$2) as r", [job.assignmentId, job.version]);
    const jobsOut = await q("select kind, payload from outbox_jobs where kind like 'notify.passenger.%' and payload ->> 'assignment_id' = $1", [job.assignmentId]);
    expect(jobsOut.map((j: any) => j.kind)).toEqual(["notify.passenger.on_the_way"]);

    const s = await status("STT-DEM005");
    expect(s.trip.stage).toBe("en_route");
    expect(s.trip.driver).toMatchObject({ lat: -34.70, lng: -58.45, heading: 200 });
    expect(s.trip.etaMin).toBeGreaterThan(0);
    expect(s.trip.startedAt).toBeTruthy();

    // A stale position (over 15 minutes old) is hidden.
    await q("update driver_locations set recorded_at = now() - interval '20 minutes' where driver_id = $1", [DID[D]]);
    expect((await status("STT-DEM005")).trip).toMatchObject({ driver: null, etaMin: null });
    await q("update driver_locations set recorded_at = now() where driver_id = $1", [DID[D]]);

    // Arrived: second message, position still shown, no ETA. A retried tap sends nothing more.
    await asDriver(D, "select driver_trip_progress($1,'at_pickup',$2) as r", [job.assignmentId, r.version]);
    await asDriver(D, "select driver_trip_progress($1,'at_pickup',$2) as r", [job.assignmentId, r.version]);
    const kinds = (await q("select kind from outbox_jobs where payload ->> 'assignment_id' = $1 and kind like 'notify.passenger.%' order by created_at", [job.assignmentId])).map((j: any) => j.kind);
    expect(kinds).toEqual(["notify.passenger.on_the_way", "notify.passenger.arrived"]);
    const a = await status("STT-DEM005");
    expect(a.trip).toMatchObject({ stage: "at_pickup", etaMin: null });
    expect(a.trip.driver).not.toBeNull();
  });

  it("once the passenger is on board the position is no longer shared", async () => {
    const jobs = await asDriver(D, "select driver_jobs() as r");
    const job = jobs.find((j: any) => j.reference === "STT-DEM005");
    await asDriver(D, "select driver_trip_progress($1,'onboard',$2) as r", [job.assignmentId, job.version]);
    expect((await status("STT-DEM005")).trip).toMatchObject({ stage: "onboard", driver: null });
  });
});
