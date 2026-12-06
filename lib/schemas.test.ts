import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { SearchRequestSchema, MAX_QUERY_LENGTH } from "./schemas";

// Feature: emergency-department-finder, Property 12: Input validation
describe("Property 12: input validation", () => {
  it("accepts coords iff lat in [-90,90] and lng in [-180,180]", () => {
    fc.assert(
      fc.property(fc.double({ noNaN: false }), fc.double({ noNaN: false }), (lat, lng) => {
        const ok = SearchRequestSchema.safeParse({ kind: "coords", lat, lng }).success;
        const expected =
          Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
        expect(ok).toBe(expected);
      }),
      { numRuns: 500 },
    );
  });

  it("accepts text iff 1..100 characters after trimming", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (query) => {
        const ok = SearchRequestSchema.safeParse({ kind: "text", query }).success;
        const trimmed = query.trim().length;
        expect(ok).toBe(trimmed >= 1 && trimmed <= MAX_QUERY_LENGTH);
      }),
      { numRuns: 500 },
    );
  });

  it("rejects any other shape", () => {
    fc.assert(
      fc.property(fc.anything(), (body) => {
        const r = SearchRequestSchema.safeParse(body);
        if (r.success) {
          expect(["coords", "text"]).toContain((body as { kind: string }).kind);
        }
      }),
      { numRuns: 300 },
    );
  });
});
