// Driver WhatsApp line: GPS = on shift + position, END = off; recognised by WhatsApp number (both Argentine forms).
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_OPERATOR_ID } from "@shared/domain/fixtures.ts";
import { DB_URL } from "./pgStore.ts";

const OP = DEMO_OPERATOR_ID;
let pool: pg.Pool;
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows);
const ev = async (wa: string, e: string, lat: number | null = null, lng: number | null = null) =>
  (await q("select public.wa_driver_line($1, $2, $3, $4, $5) r", [OP, wa, e, lat, lng]))[0].r;

beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 5 });
  await q(`insert into drivers (operator_id, full_name, whatsapp_e164, approval_status, active, on_shift)
           values ($1, 'Ana Ruiz', '+5491155550101', 'approved', true, false), ($1, 'Pepe Pendiente', '+5491155550102', 'pending', true, false)`, [OP]);
});
afterAll(async () => { await pool?.end(); });

describe("driver WhatsApp line", () => {
  it("GPS puts an approved driver on shift with their position; END takes them off", async () => {
    const on = await ev("5491155550101", "location", -34.58, -58.43);
    expect(on).toMatchObject({ known: true, allowed: true, name: "Ana Ruiz", wasOnShift: false, onShift: true });
    const [d] = await q("select on_shift, whatsapp_verified_at is not null v, wa_line_seen_at is not null s from drivers where full_name = 'Ana Ruiz'");
    expect(d).toEqual({ on_shift: true, v: true, s: true });
    const [loc] = await q("select lat, lng from driver_locations where driver_id = $1", [on.driverId]);
    expect(loc).toEqual({ lat: -34.58, lng: -58.43 });
    const seen = (await q("select public.wa_driver_line_seen($1, $2) t", [OP, "+54 9 11 5555-0101"]))[0].t;
    expect(seen).not.toBeNull();
    expect(await ev("541155550101", "end")).toMatchObject({ allowed: true, wasOnShift: true, onShift: false });   // number without the 9
    expect((await q("select on_shift from drivers where full_name = 'Ana Ruiz'"))[0].on_shift).toBe(false);
  });

  it("unknown numbers and drivers under review get nothing switched on", async () => {
    expect(await ev("5491199999999", "location", -34.6, -58.4)).toEqual({ known: false });
    expect(await ev("5491155550102", "location", -34.6, -58.4)).toMatchObject({ known: true, allowed: false, status: "pending" });
    expect((await q("select on_shift from drivers where full_name = 'Pepe Pendiente'"))[0].on_shift).toBe(false);
  });

  it("only the server can use it", async () => {
    for (const role of ["anon", "authenticated"]) {
      const ok = (await q("select has_function_privilege($1, 'public.wa_driver_line(uuid, text, text, double precision, double precision, text)', 'execute') x", [role]))[0].x;
      expect(ok).toBe(false);
    }
  });
});

describe("WhatsApp GPS on the dispatch map", () => {
  it("plots as a working pin labelled WhatsApp, still current after 2 minutes", async () => {
    await q(`insert into drivers (operator_id, full_name, whatsapp_e164, approval_status, active, on_shift)
             values ($1, 'Mapa Test', '+5491155550199', 'approved', true, false)`, [OP]);
    await ev("5491155550199", "location", -34.6, -58.4);
    await q("update driver_locations set recorded_at = now() - interval '30 minutes' where driver_id = (select id from drivers where full_name = 'Mapa Test')");
    const [row] = await q("select lat, lng, map_status, location_source from dispatch_driver_board where full_name = 'Mapa Test'");
    expect(row).toEqual({ lat: -34.6, lng: -58.4, map_status: "free", location_source: "whatsapp" });
    await q("update driver_locations set recorded_at = now() - interval '4 hours' where driver_id = (select id from drivers where full_name = 'Mapa Test')");
    expect((await q("select map_status from dispatch_driver_board where full_name = 'Mapa Test'"))[0].map_status).toBe("stale");
    await ev("5491155550199", "end");
    expect((await q("select lat, map_status from dispatch_driver_board where full_name = 'Mapa Test'"))[0]).toEqual({ lat: null, map_status: "off" });
  });
});

describe("open driver line (testing: no registration)", () => {
  it("an unknown number becomes an approved driver with a vehicle; under review gets approved; suspended stays out", async () => {
    await q("update policies set config = config || '{\"whatsapp_driver_open\": true}'::jsonb where operator_id = $1", [OP]);
    const r = (await q("select public.wa_driver_line($1, $2, 'location', -34.6, -58.4, 'Juan Pérez') r", [OP, "5491166667777"]))[0].r;
    expect(r).toMatchObject({ known: true, allowed: true, created: true, name: "Juan Pérez", onShift: true });
    const [d] = await q("select approval_status, source, whatsapp_e164, app.driver_vehicle_at(id, now() + interval '1 day') is not null has_vehicle from drivers where id = $1", [r.driverId]);
    expect(d).toEqual({ approval_status: "approved", source: "whatsapp", whatsapp_e164: "+5491166667777", has_vehicle: true });
    // Second message: same driver, not created again.
    expect(await ev("5491166667777", "end")).toMatchObject({ created: false, onShift: false });
    // Someone still under review → approved; suspended → still blocked.
    await q(`insert into drivers (operator_id, full_name, whatsapp_e164, approval_status, active) values ($1, 'Rev', '+5491166660001', 'pending', true), ($1, 'Sus', '+5491166660002', 'suspended', true)`, [OP]);
    expect(await ev("5491166660001", "location", -34.6, -58.4)).toMatchObject({ allowed: true, onShift: true });
    expect(await ev("5491166660002", "location", -34.6, -58.4)).toMatchObject({ allowed: false, status: "suspended" });
    await q("update policies set config = config - 'whatsapp_driver_open' where operator_id = $1", [OP]);
    expect(await ev("5491166669999", "location", -34.6, -58.4)).toEqual({ known: false });       // switch off → as before
  });
});

describe("START without GPS", () => {
  it("switches on without a location", async () => {
    await q(`insert into drivers (operator_id, full_name, whatsapp_e164, approval_status, active, on_shift) values ($1, 'Desk Top', '+5491166665555', 'approved', true, false)`, [OP]);
    expect(await ev("5491166665555", "start")).toMatchObject({ allowed: true, wasOnShift: false, onShift: true });
    expect((await q("select on_shift from drivers where full_name = 'Desk Top'"))[0].on_shift).toBe(true);
    expect(await q("select 1 from driver_locations l join drivers d on d.id = l.driver_id where d.full_name = 'Desk Top'")).toEqual([]);
  });
});
