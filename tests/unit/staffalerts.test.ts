import { describe, expect, it } from "vitest";
import { composeTextJob } from "@shared/whatsapp/notify.ts";
import { trackFlights, type FlightCacheDb } from "@shared/flights/service.ts";

const NOW = new Date("2026-12-01T18:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const tpl = { "notify.staff.alert": { name: "stt_staff_alert", language: "es_AR" } };

describe("staff alerts and nudges", () => {
  it("staff alert: text inside the 24 h window, template (one line) outside, nothing without a template", () => {
    const p = { phone: "+44 7700 900001", text: "🚨 Sin chofer\nSTT-AB12CD · 01/12 23:00" };
    const inside = composeTextJob("notify.staff.alert", p, ago(60), { now: NOW, templates: tpl });
    expect(inside).toMatchObject({ send: true, to: "447700900001", message: { type: "text", text: p.text } });
    const outside = composeTextJob("notify.staff.alert", p, ago(25 * 60), { now: NOW, templates: tpl });
    expect(outside).toMatchObject({ send: true, message: { type: "template", name: "stt_staff_alert", params: ["🚨 Sin chofer · STT-AB12CD · 01/12 23:00"] } });
    expect(composeTextJob("notify.staff.alert", p, null, { now: NOW, templates: {} })).toMatchObject({ send: false, reason: "no_template" });
  });
  it("nudge: only inside the window, and not if the passenger just wrote again", () => {
    const p = { phone: "+5491172092323", text: "👋 ¿Seguimos con tu reserva?" };
    expect(composeTextJob("notify.passenger.nudge", p, ago(40), { now: NOW, templates: tpl })).toMatchObject({ send: true, message: { type: "text" } });
    expect(composeTextJob("notify.passenger.nudge", p, ago(5), { now: NOW, templates: tpl })).toMatchObject({ send: false, reason: "passenger_active" });
    expect(composeTextJob("notify.passenger.nudge", p, ago(25 * 60), { now: NOW, templates: tpl })).toMatchObject({ send: false, reason: "window_closed" });
  });
});

describe("flight tracking", () => {
  const mem = (): FlightCacheDb => { const m = new Map<string, { payload: unknown; fetchedAt: string; expiresAt: string }>();
    return { get: async (k) => m.get(k) ?? null, put: async (k, payload, expiresAt) => { m.set(k, { payload, fetchedAt: NOW.toISOString(), expiresAt }); } } as FlightCacheDb; };
  const target = (id: string, flight: string) => ({ booking_id: id, flight, local_date: "2026-12-01", airport: "EZE", agreed_pickup_at: "2026-12-01T21:00:00Z", checked_at: null, interval_minutes: 15 });
  it("a flight the provider doesn't have that day (AR131) is flagged; provider errors are reported", async () => {
    const flagged: string[] = [];
    const provider = { flight: async (f: string) => { if (f === "XX1") throw new Error("429 quota exceeded"); return []; }, board: async () => [] };
    const r = await trackFlights(mem(), provider as never, [target("b1", "AR131"), target("b2", "XX1")], async () => ({ outcome: "ok" }), NOW, async (id) => { flagged.push(id); });
    expect(flagged).toEqual(["b1"]);
    expect(r).toMatchObject({ notFound: 1, failed: 1, error: "429 quota exceeded" });
  });
});
