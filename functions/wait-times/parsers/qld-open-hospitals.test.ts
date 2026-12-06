import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { qldOpenHospitalsParser, parseQldTimestamp, parseQldWait, SOURCE_ID } from "./qld-open-hospitals";
import type { RegistryEd } from "../../../lib/schemas";

const page = (slug: string) =>
  readFileSync(fileURLToPath(new URL(`../test/fixtures/qld-open-hospitals-2026-12-06/${slug}.html`, import.meta.url)), "utf8");

const SLUGS = ["princess-alexandra-hospital", "atherton-hospital", "bribie-island-satellite-health-centre"];
const body = JSON.stringify({ pages: Object.fromEntries(SLUGS.map((s) => [s, page(s)])) });

const edFor = (slug: string, i: number): RegistryEd => ({
  edId: `qld-${i}`,
  name: slug,
  address: `${i} Test St`,
  lat: -27.4 - i / 100,
  lng: 153.0 + i / 100,
  restriction: "none",
  sourceKeys: { [SOURCE_ID]: slug },
});

describe("Queensland parser on real 6 December 2026 pages", () => {
  it("reads the median wait and the dataset timestamp", () => {
    const r = qldOpenHospitalsParser.parse(body, { sourceId: SOURCE_ID, eds: [edFor("princess-alexandra-hospital", 0)] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.records).toEqual([
      expect.objectContaining({ edId: "qld-0", waitMinutes: 17, waitBasis: "median_all_patients", publishedAt: "2026-12-06T16:45:10+10:00" }),
    ]);
  });

  it("gives a null wait for '-' and drops minor injury and illness clinics", () => {
    const unknown: string[] = [];
    const r = qldOpenHospitalsParser.parse(body, { sourceId: SOURCE_ID, eds: SLUGS.map(edFor), onUnknownRow: (s) => unknown.push(s) });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.records.map((x) => [x.name, x.waitMinutes])).toEqual([
      ["princess-alexandra-hospital", 17],
      ["atherton-hospital", null],
    ]);
    expect(unknown).toEqual(["bribie-island-satellite-health-centre"]);
  });

  it("skips EDs whose page did not arrive", () => {
    const r = qldOpenHospitalsParser.parse(body, { sourceId: SOURCE_ID, eds: [edFor("princess-alexandra-hospital", 0), edFor("logan-hospital", 1)] });
    expect(r.ok && r.records.map((x) => x.edId)).toEqual(["qld-0"]);
  });
});

describe("unit helpers", () => {
  it("parses Brisbane timestamps, including 12 AM and 12 PM", () => {
    expect(parseQldTimestamp("Last Updated: 6 December 2026 4:45:10 PM")).toBe("2026-12-06T16:45:10+10:00");
    expect(parseQldTimestamp("Last Updated: 1 January 2027 12:00:00 AM")).toBe("2027-01-01T00:00:00+10:00");
    expect(parseQldTimestamp("Last Updated: 1 January 2027 12:30:00 PM")).toBe("2027-01-01T12:30:00+10:00");
    expect(parseQldTimestamp("Last Updated: 31 February 2027 10:00:00 AM")).toBeNull();
    expect(parseQldTimestamp("Last Updated: -")).toBeNull();
  });
  it("converts waits to whole minutes", () => {
    expect(parseQldWait("17 minutes")).toBe(17);
    expect(parseQldWait("1 minutes")).toBe(1);
    expect(parseQldWait("1 hour 5 minutes")).toBe(65);
    expect(parseQldWait("2 hours")).toBe(120);
    expect(parseQldWait("-")).toBeNull();
    expect(parseQldWait("")).toBeNull();
  });
});

// Feature: emergency-department-finder, Property 4: Parser rejects malformed content
describe("Property 4: malformed content is rejected with the source id", () => {
  it("rejects bodies that are not the per-page document or contain no facility data", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (junk) => {
        const res = qldOpenHospitalsParser.parse(junk, { sourceId: SOURCE_ID, eds: [edFor("princess-alexandra-hospital", 0)] });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.sourceId).toBe(SOURCE_ID);
      }),
      { numRuns: 200 },
    );
    const empty = JSON.stringify({ pages: { "princess-alexandra-hospital": "<html></html>" } });
    expect(qldOpenHospitalsParser.parse(empty, { sourceId: SOURCE_ID, eds: [edFor("princess-alexandra-hospital", 0)] }).ok).toBe(false);
  });
});
