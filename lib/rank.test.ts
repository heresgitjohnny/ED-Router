import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { rankCandidates, reasonIsValid, type RankCandidate } from "./rank";
import type { Mode } from "./schemas";

const arbCandidate = (i: number): fc.Arbitrary<RankCandidate> =>
  fc.record({
    edId: fc.constant(`ed-${String(i).padStart(2, "0")}`),
    name: fc.constant(`Hospital ${i}`),
    address: fc.constant(""),
    lat: fc.constant(-31.9),
    lng: fc.constant(115.8),
    waitMinutes: fc.option(fc.integer({ min: 0, max: 300 }), { nil: null, freq: 4 }),
    waitBasis: fc.constant("triage4_average" as const),
    waitPublishedAt: fc.constant("2026-12-05T21:05:00+08:00"),
    stale: fc.boolean(),
    travelSeconds: fc.option(fc.integer({ min: 0, max: 7200 }), { nil: null, freq: 5 }),
    distanceMeters: fc.constant(null),
    straightLineMeters: fc.integer({ min: 0, max: 50000 }),
    restriction: fc.constantFrom("none", "none", "none", "none", "children", "women"),
    source: fc.constant("government" as const),
  });

const arbSet = fc.integer({ min: 0, max: 10 }).chain((n) => fc.tuple(...Array.from({ length: n }, (_, i) => arbCandidate(i))));
const arbMode = fc.constantFrom<Mode>("service_area", "global", "quota_limited");

const travel = (c: RankCandidate) => (c.travelSeconds === null ? null : Math.ceil(c.travelSeconds / 60));
const eligible = (c: RankCandidate) => c.restriction === "none" && c.waitMinutes !== null && !c.stale && c.travelSeconds !== null;
const total = (c: RankCandidate) => c.waitMinutes! + travel(c)!;

// Feature: emergency-department-finder, Property 8: Recommendation is optimal
describe("Property 8: optimal recommendation in Service_Area mode", () => {
  it("recommends an eligible ED with the minimum total, ties broken by travel", () => {
    fc.assert(
      fc.property(arbSet, (cands) => {
        const el = cands.filter(eligible);
        fc.pre(el.length > 0);
        const r = rankCandidates("service_area", cands);
        const rec = cands.find((c) => c.edId === r.recommendedEdId)!;
        expect(eligible(rec)).toBe(true);
        for (const o of el) {
          expect(total(rec)).toBeLessThanOrEqual(total(o));
          if (total(o) === total(rec)) expect(travel(rec)!).toBeLessThanOrEqual(travel(o)!);
        }
        expect(r.basis).toBe("total_time");
      }),
      { numRuns: 500 },
    );
  });
});

// Feature: emergency-department-finder, Property 9: Fallback rankings
describe("Property 9: fallback rankings", () => {
  it("uses minimum travel time when no ED is eligible, and in global mode", () => {
    fc.assert(
      fc.property(arbSet, fc.constantFrom<Mode>("service_area", "global"), (cands, mode) => {
        const unr = cands.filter((c) => c.restriction === "none");
        const withTravel = unr.filter((c) => c.travelSeconds !== null);
        fc.pre(withTravel.length > 0 && (mode === "global" || !cands.some(eligible)));
        const r = rankCandidates(mode, cands);
        const rec = cands.find((c) => c.edId === r.recommendedEdId)!;
        const min = Math.min(...withTravel.map((c) => travel(c)!));
        expect(travel(rec)).toBe(min);
      }),
      { numRuns: 500 },
    );
  });

  it("uses minimum wait then straight-line distance in quota-limited mode", () => {
    fc.assert(
      fc.property(arbSet, (cands) => {
        const withWait = cands.filter((c) => c.restriction === "none" && c.waitMinutes !== null && !c.stale);
        fc.pre(withWait.length > 0);
        const r = rankCandidates("quota_limited", cands);
        const rec = cands.find((c) => c.edId === r.recommendedEdId)!;
        const minWait = Math.min(...withWait.map((c) => c.waitMinutes!));
        expect(rec.waitMinutes).toBe(minWait);
        const tied = withWait.filter((c) => c.waitMinutes === minWait);
        expect(rec.straightLineMeters).toBe(Math.min(...tied.map((c) => c.straightLineMeters)));
        expect(r.notices).toContain("travel_times_unavailable");
      }),
      { numRuns: 500 },
    );
  });
});

// Feature: emergency-department-finder, Property 10: Display order
describe("Property 10: display order", () => {
  it("is a permutation; eligible by total first, then the rest by travel", () => {
    fc.assert(
      fc.property(arbSet, arbMode, (cands, mode) => {
        const r = rankCandidates(mode, cands);
        expect([...r.ordered.map((v) => v.edId)].sort()).toEqual(cands.map((c) => c.edId).sort());
        if (r.basis === "total_time") {
          const totals = r.ordered.filter((v) => v.totalMinutes !== null).map((v) => v.totalMinutes!);
          expect(totals).toEqual([...totals].sort((a, b) => a - b));
          const firstNonEligible = r.ordered.findIndex((v) => v.totalMinutes === null);
          if (firstNonEligible >= 0) expect(r.ordered.slice(firstNonEligible).every((v) => v.totalMinutes === null)).toBe(true);
        }
        if (r.basis === "travel_time") {
          const unr = r.ordered.filter((v) => v.restriction === "none").map((v) => v.travelMinutes);
          const nonNull = unr.filter((x): x is number => x !== null);
          expect(nonNull).toEqual([...nonNull].sort((a, b) => a - b));
        }
      }),
      { numRuns: 500 },
    );
  });

  it("shows stale waits as unavailable (Requirement 6.6)", () => {
    fc.assert(
      fc.property(arbSet, arbMode, (cands, mode) => {
        const r = rankCandidates(mode, cands);
        for (const v of r.ordered) {
          const c = cands.find((x) => x.edId === v.edId)!;
          if (c.stale) expect(v.waitMinutes).toBeNull();
        }
      }),
      { numRuns: 300 },
    );
  });
});

// Feature: emergency-department-finder, Property 18: Restricted EDs are never recommended
describe("Property 18: restricted EDs", () => {
  it("are never recommended and always listed after unrestricted EDs", () => {
    fc.assert(
      fc.property(arbSet, arbMode, (cands, mode) => {
        const r = rankCandidates(mode, cands);
        if (r.recommendedEdId) {
          expect(cands.find((c) => c.edId === r.recommendedEdId)!.restriction).toBe("none");
        } else {
          expect(cands.every((c) => c.restriction !== "none")).toBe(true);
        }
        const firstRestricted = r.ordered.findIndex((v) => v.restriction !== "none");
        if (firstRestricted >= 0) expect(r.ordered.slice(firstRestricted).every((v) => v.restriction !== "none")).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});

describe("template reasons pass the reason check", () => {
  it("for every basis", () => {
    fc.assert(
      fc.property(arbSet, arbMode, (cands, mode) => {
        const r = rankCandidates(mode, cands);
        if (!r.recommendedEdId) return;
        expect(reasonIsValid(r.templateReason, r.basis, r.ordered[0]!)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});
