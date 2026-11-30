// The weekly cap that governs a visit comes from the service record covering
// its date, so a mid-year plan revision changes the cap from its start date
// on and not before.
import { describe, expect, it } from "vitest";
import { weeklyCapUnitsFromServices, type ServiceLineForCap } from "../weekly-cap";

const line = (over: Partial<ServiceLineForCap>): ServiceLineForCap => ({
  clientId: "c1",
  service: "SCC",
  status: "active",
  startDate: "2026-01-01",
  endDate: "2026-12-31",
  weeklyCapUnits: 10,
  unitBasis: "hour",
  ...over,
});

describe("weeklyCapUnitsFromServices", () => {
  it("converts hours to 15-minute units and leaves units as they are", () => {
    expect(weeklyCapUnitsFromServices([line({})], "c1", "SCC", "2026-03-02")).toBe(40);
    expect(weeklyCapUnitsFromServices([line({ unitBasis: "unit", weeklyCapUnits: 24 })], "c1", "SCC", "2026-03-02")).toBe(24);
  });

  it("says nothing when no record covers the client, the service or the date", () => {
    const lines = [line({})];
    expect(weeklyCapUnitsFromServices(lines, "c2", "SCC", "2026-03-02")).toBeNull();
    expect(weeklyCapUnitsFromServices(lines, "c1", "Job_Coaching", "2026-03-02")).toBeNull();
    expect(weeklyCapUnitsFromServices(lines, "c1", "SCC", "2027-01-01")).toBeNull();
    expect(weeklyCapUnitsFromServices(lines, "c1", "SCC", "2025-12-31")).toBeNull();
  });

  it("ignores records that are pending or void, have no weekly amount, or are counted in trips or dollars", () => {
    for (const over of [{ status: "pending" }, { status: "void" }, { weeklyCapUnits: null }, { unitBasis: "trip" }, { unitBasis: "dollar" }]) {
      expect(weeklyCapUnitsFromServices([line(over)], "c1", "SCC", "2026-03-02")).toBeNull();
    }
  });

  it("lets a mid-year revision govern from its start date, and the original before it", () => {
    const lines = [line({}), line({ startDate: "2026-08-01", weeklyCapUnits: 6 })];
    expect(weeklyCapUnitsFromServices(lines, "c1", "SCC", "2026-07-31")).toBe(40);
    expect(weeklyCapUnitsFromServices(lines, "c1", "SCC", "2026-08-01")).toBe(24);
    // The order the records arrive in does not matter.
    expect(weeklyCapUnitsFromServices([...lines].reverse(), "c1", "SCC", "2026-09-15")).toBe(24);
  });

  it("reads a weekly amount of zero as none given, so the client record's figure applies", () => {
    expect(weeklyCapUnitsFromServices([line({ weeklyCapUnits: 0 })], "c1", "SCC", "2026-03-02")).toBeNull();
    // …and a zero revision does not hide the amount it would otherwise replace.
    expect(weeklyCapUnitsFromServices([line({}), line({ startDate: "2026-08-01", weeklyCapUnits: 0 })], "c1", "SCC", "2026-09-01")).toBe(40);
  });
});
