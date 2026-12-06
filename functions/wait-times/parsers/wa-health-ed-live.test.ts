import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { waHealthEdLiveParser, parseWaTimestamp, parseMinutes, SOURCE_ID } from "./wa-health-ed-live";
import type { RegistryEd } from "../../../lib/schemas";

const fixture = readFileSync(
  fileURLToPath(new URL("../test/fixtures/wa-health-ed-live-2026-12-05.html", import.meta.url)),
  "utf8",
);

const WA_NAMES = [
  "Armadale Hospital", "Fiona Stanley Hospital", "Joondalup Health Campus",
  "King Edward Memorial Hospital For Women", "Peel Health Campus", "Perth Children's Hospital",
  "Rockingham General Hospital", "Royal Perth Hospital", "Sir Charles Gairdner Hospital",
  "St John of God Midland Public Hospital",
];

const edFor = (name: string, i: number): RegistryEd => ({
  edId: `ed-${i}`,
  name,
  address: `${i} Test St`,
  lat: -31.9 - i / 100,
  lng: 115.8 + i / 100,
  restriction: "none",
  sourceKeys: { [SOURCE_ID]: name },
});

describe("WA parser on the real 5 December 2026 page", () => {
  it("parses all 10 EDs with the page timestamp", () => {
    const r = waHealthEdLiveParser.parse(fixture, { sourceId: SOURCE_ID, eds: WA_NAMES.map(edFor) });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.records).toHaveLength(10);
    expect(new Set(r.records.map((x) => x.publishedAt))).toEqual(new Set(["2026-12-05T21:05:00+08:00"]));
    const armadale = r.records.find((x) => x.name === "Armadale Hospital");
    expect(armadale?.waitMinutes).toBe(77);
    expect(r.records.every((x) => x.waitBasis === "triage4_average")).toBe(true);
  });

  it("reports rows the registry does not know", () => {
    const unknown: string[] = [];
    const r = waHealthEdLiveParser.parse(fixture, {
      sourceId: SOURCE_ID,
      eds: [edFor("Royal Perth Hospital", 0)],
      onUnknownRow: (n) => unknown.push(n),
    });
    expect(r.ok && r.records.length).toBe(1);
    expect(unknown).toHaveLength(9);
  });
});

describe("unit helpers", () => {
  it("parses 12 AM and 12 PM correctly", () => {
    expect(parseWaTimestamp("figures at Monday, 01 January 2027 12:00 AM")).toBe("2027-01-01T00:00:00+08:00");
    expect(parseWaTimestamp("figures at Monday, 01 January 2027 12:30 PM")).toBe("2027-01-01T12:30:00+08:00");
    expect(parseWaTimestamp("figures at Monday, 31 February 2027 10:00 AM")).toBeNull();
  });
  it("converts hours and minutes to whole minutes", () => {
    expect(parseMinutes("1 hr 25 min")).toBe(85);
    expect(parseMinutes("12.2")).toBe(13);
    expect(parseMinutes("-")).toBeNull();
    expect(parseMinutes("")).toBeNull();
  });
});

// ---------- generated pages ----------
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const arbTime = fc.date({ min: new Date("2024-01-01T00:00:00Z"), max: new Date("2034-12-31T00:00:00Z"), noInvalidDate: true }).map((d) => {
  const perth = new Date(Math.floor(d.getTime() / 60000) * 60000 + 8 * 3600_000);
  const h24 = perth.getUTCHours();
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const text = `${DAYS[(perth.getUTCDay() + 6) % 7]}, ${String(perth.getUTCDate()).padStart(2, "0")} ${MONTHS[perth.getUTCMonth()]} ${perth.getUTCFullYear()} ${String(h12).padStart(2, "0")}:${String(perth.getUTCMinutes()).padStart(2, "0")} ${h24 < 12 ? "AM" : "PM"}`;
  const iso = `${perth.toISOString().slice(0, 16)}:00+08:00`;
  return { text, iso };
});

const arbRow = fc.record({
  name: fc.stringMatching(/^[A-Z][a-z]{2,10}( [A-Z][a-z]{2,10}){0,3}$/),
  wait: fc.oneof(fc.integer({ min: 0, max: 900 }).map(String), fc.constantFrom("", "-", "n/a")),
});

function page(time: string, rows: { name: string; wait: string }[]) {
  const trs = rows
    .map((r) => `<tr class=""><td class="Highlight " data-title="">${esc(r.name)}</td><td class="" data-title="T4 ave wait mins">${esc(r.wait)}</td><td class="" data-title="in ED waiting">3</td><td class="" data-title="Total in ED">9</td></tr>`)
    .join("\n");
  return `<html><body><div class='ph-head3'>Preview of Emergency Department (ED) figures at ${time}</div><table class='rg-table zebra'><thead><tr><th>Hospital</th></tr></thead><tbody>${trs}</tbody></table></body></html>`;
}

// Feature: emergency-department-finder, Property 19: WA parser (also Properties 2 and 3)
describe("Property 19: WA parser on generated pages", () => {
  it("returns one record per row, page timestamp, null for non-numeric waits", () => {
    fc.assert(
      fc.property(arbTime, fc.uniqueArray(arbRow, { minLength: 1, maxLength: 12, selector: (r) => r.name }), (t, rows) => {
        const eds = rows.map((r, i) => edFor(r.name, i));
        const res = waHealthEdLiveParser.parse(page(t.text, rows), { sourceId: SOURCE_ID, eds });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.records).toHaveLength(rows.length);
        res.records.forEach((rec, i) => {
          expect(rec.publishedAt).toBe(t.iso);
          expect(rec.waitBasis).toBe("triage4_average");
          const w = rows[i]!.wait;
          expect(rec.waitMinutes).toBe(/^\d+$/.test(w) ? Number(w) : null);
          if (rec.waitMinutes !== null) expect(Number.isInteger(rec.waitMinutes)).toBe(true);
        });
      }),
      { numRuns: 200 },
    );
  });
});

// Feature: emergency-department-finder, Property 4: Parser rejects malformed content
describe("Property 4: malformed content is rejected with the source id", () => {
  it("rejects pages without timestamp or table", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (junk) => {
        const res = waHealthEdLiveParser.parse(junk, { sourceId: SOURCE_ID, eds: [] });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.sourceId).toBe(SOURCE_ID);
      }),
      { numRuns: 200 },
    );
    const noTable = `<div class='ph-head3'>figures at Saturday, 05 December 2026 09:05 PM</div>`;
    expect(waHealthEdLiveParser.parse(noTable, { sourceId: SOURCE_ID, eds: [] }).ok).toBe(false);
  });
});
