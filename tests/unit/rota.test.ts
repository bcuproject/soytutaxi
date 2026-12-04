// Driver rota (3 Dec): the coverage maths behind Despacho → Choferes → Turnos.
import { describe, expect, it } from "vitest";
import { cellAt, coverage, dayRanges, dayTimeOff, gaps, onShift, zonedToUtc, type RotaDriver } from "../../src/lib/rota";

const TZ = "America/Argentina/Buenos_Aires";
// 2027-03-01 is a Monday.
const A: RotaDriver = { id: "a", name: "Ana", tt: { shifts: [1, 2, 3, 4, 5].map((w) => ({ weekday: w, start: "06:00", end: "14:00" })), timeOff: [] } };
const B: RotaDriver = { id: "b", name: "Beto", tt: { shifts: [{ weekday: 1, start: "22:00", end: "06:00" }], timeOff: [] } };
const C: RotaDriver = { id: "c", name: "Ceci", tt: null };

describe("driver rota", () => {
  it("weekly hours, including past midnight", () => {
    expect(onShift(A.tt!, "2027-03-01", 6 * 60)).toBe(true);
    expect(onShift(A.tt!, "2027-03-01", 14 * 60)).toBe(false);
    expect(onShift(A.tt!, "2027-03-06", 8 * 60)).toBe(false);           // Saturday
    expect(onShift(B.tt!, "2027-03-01", 23 * 60)).toBe(true);           // Monday night
    expect(onShift(B.tt!, "2027-03-02", 5 * 60)).toBe(true);            // …into Tuesday
    expect(onShift(B.tt!, "2027-03-02", 23 * 60)).toBe(false);
    expect(cellAt(A, "2027-03-01", 13, TZ)).toBe("works");
    expect(cellAt(A, "2027-03-01", 14, TZ)).toBe("off");
    expect(cellAt(C, "2027-03-01", 3, TZ)).toBe("no_timetable");
  });

  it("time off wins over the hours", () => {
    const off: RotaDriver = { ...A, tt: { ...A.tt!, timeOff: [{ from: zonedToUtc("2027-03-02", 0, TZ).toISOString(), to: zonedToUtc("2027-03-03", 0, TZ).toISOString(), note: "médico" }] } };
    expect(cellAt(off, "2027-03-02", 8, TZ)).toBe("time_off");
    expect(cellAt(off, "2027-03-03", 8, TZ)).toBe("works");
    expect(dayTimeOff(off.tt, "2027-03-02", TZ)).toEqual({ label: "Ausente todo el día", note: "médico" });
    expect(dayTimeOff(off.tt, "2027-03-03", TZ)).toBeNull();
  });

  it("coverage by hour and the gaps; drivers without hours count unless a timetable is required", () => {
    const cov = coverage([A, B], "2027-03-01", TZ);
    expect(cov[3]).toBe(0); expect(cov[8]).toBe(1); expect(cov[23]).toBe(1); expect(cov[16]).toBe(0);
    expect(gaps([A, B], ["2027-03-01"], TZ)).toEqual([{ date: "2027-03-01", from: 0, to: 6 }, { date: "2027-03-01", from: 14, to: 22 }]);
    expect(gaps([A, B, C], ["2027-03-01"], TZ)).toEqual([]);                    // Ceci has no hours: available
    expect(gaps([A, B, C], ["2027-03-01"], TZ, true)).toHaveLength(2);           // …unless hours are required
  });

  it("each day shows the ranges that start on it", () => {
    expect(dayRanges(B.tt, "2027-03-01")).toEqual(["22:00–06:00"]);
    expect(dayRanges(B.tt, "2027-03-02")).toEqual([]);
    expect(dayRanges(null, "2027-03-01")).toEqual([]);
  });
});
