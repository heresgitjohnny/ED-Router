import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { serialize, deserialize } from "./formatter";
import type { WaitTimeRecord } from "./schemas";

export const arbIsoWithOffset = fc
  .tuple(
    fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 0, 1) }),
    fc.constantFrom("Z", "+08:00", "+10:00", "+09:30", "-05:00"),
  )
  .map(([ms, off]) => {
    const d = new Date(ms);
    d.setUTCSeconds(0, 0);
    return d.toISOString().replace(".000Z", "").slice(0, 19) + off;
  });

export const arbRecord: fc.Arbitrary<WaitTimeRecord> = fc.record({
  edId: fc.stringMatching(/^[a-z0-9-]{1,20}$/),
  name: fc.string({ minLength: 1, maxLength: 40 }),
  address: fc.string({ maxLength: 60 }),
  // JSON has no -0; -0 and 0 are the same coordinate, so normalize it.
  lat: fc.double({ min: -90, max: 90, noNaN: true }).map((x) => x + 0),
  lng: fc.double({ min: -180, max: 180, noNaN: true }).map((x) => x + 0),
  waitMinutes: fc.option(fc.integer({ min: 0, max: 2000 }), { nil: null }),
  waitBasis: fc.constant("triage4_average" as const),
  restriction: fc.constantFrom("none", "children", "women"),
  publishedAt: arbIsoWithOffset,
  sourceId: fc.stringMatching(/^[a-z0-9-]{1,20}$/),
});

// Feature: emergency-department-finder, Property 1: Wait_Time_Record round trip
describe("Property 1: formatter round trip", () => {
  it("deserialize(serialize(x)) equals x", () => {
    fc.assert(
      fc.property(fc.array(arbRecord, { maxLength: 15 }), (records) => {
        expect(deserialize(serialize(records))).toEqual(records);
      }),
      { numRuns: 200 },
    );
  });

  it("rejects unknown versions", () => {
    expect(() => deserialize('{"v":2,"records":[]}')).toThrow();
  });
});
