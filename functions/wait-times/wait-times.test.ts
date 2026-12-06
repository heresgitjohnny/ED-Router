import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadSource, getWaitTimes, isStale, type CacheStore, type CacheItem, type Deps } from "./wait-times";
import { waHealthEdLiveParser } from "./parsers/wa-health-ed-live";
import { validateRegistry } from "../../lib/registry";
import { serialize } from "../../lib/formatter";
import { selectCandidates, haversineMeters, type CountryFeature } from "../../lib/geo";
import { findServiceArea } from "../../lib/service-area";
import type { Registry } from "../../lib/schemas";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");
const fixture = read("./test/fixtures/wa-health-ed-live-2026-12-05.html");
const regResult = validateRegistry(JSON.parse(read("../../config/registry/v1.json")));
if (!regResult.ok) throw new Error("registry invalid");
const registry: Registry = regResult.registry;
const wa = registry.serviceAreas[0]!;
const source = wa.sources[0]!;
const countries = (JSON.parse(read("./data/countries-50m.geojson")) as { features: CountryFeature[] }).features;
const table = JSON.parse(read("./data/emergency-numbers.json"));

class MemoryStore implements CacheStore {
  items = new Map<string, CacheItem>();
  async get(id: string) { return this.items.get(id) ?? null; }
  async tryLease(id: string, now: number, leaseMs: number) {
    const it = this.items.get(id);
    if (it?.refreshingUntil && it.refreshingUntil > now) return false;
    this.items.set(id, { payload: it?.payload ?? "", fetchedAt: it?.fetchedAt ?? 0, refreshingUntil: now + leaseMs });
    return true;
  }
  async put(id: string, payload: string, fetchedAt: number) { this.items.set(id, { payload, fetchedAt }); }
}

const makeDeps = (store: CacheStore, now: number, fetchImpl?: () => Promise<string>) => {
  const calls = { fetch: 0, metrics: [] as string[] };
  const deps: Deps = {
    store,
    fetchSource: async () => { calls.fetch++; return fetchImpl ? fetchImpl() : fixture; },
    parsers: { "wa-health-ed-live": waHealthEdLiveParser },
    now: () => now,
    log: () => {},
    metric: (n) => calls.metrics.push(n),
  };
  return { deps, calls };
};

// Feature: emergency-department-finder, Property 5: Cache refresh rule
describe("Property 5: cache refresh rule", () => {
  it("fetches iff the entry is missing or older than Cache_TTL", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(fc.integer({ min: 0, max: 3_600_000 }), { nil: null }), async (ageMs) => {
        const store = new MemoryStore();
        const now = 1_800_000_000_000;
        const parsed = waHealthEdLiveParser.parse(fixture, { sourceId: source.sourceId, eds: wa.eds });
        if (ageMs !== null && parsed.ok) await store.put(source.sourceId, serialize(parsed.records), now - ageMs);
        const { deps, calls } = makeDeps(store, now);
        await loadSource(wa, source, registry, deps);
        const shouldFetch = ageMs === null || ageMs >= (source.cacheTtlSeconds ?? 300) * 1000;
        expect(calls.fetch).toBe(shouldFetch ? 1 : 0);
      }),
      { numRuns: 200 },
    );
  });

  it("runs at most one fetch for concurrent invocations", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 20 }), async (n) => {
        const store = new MemoryStore();
        const { deps, calls } = makeDeps(store, 1_800_000_000_000);
        await Promise.all(Array.from({ length: n }, () => loadSource(wa, source, registry, deps)));
        expect(calls.fetch).toBe(1);
      }),
      { numRuns: 50 },
    );
  });

  it("falls back to the cache and emits a metric when the fetch fails (Requirements 6.3, 6.5)", async () => {
    const store = new MemoryStore();
    const now = 1_800_000_000_000;
    const parsed = waHealthEdLiveParser.parse(fixture, { sourceId: source.sourceId, eds: wa.eds });
    if (!parsed.ok) throw new Error();
    await store.put(source.sourceId, serialize(parsed.records), now - 3_600_000);
    const { deps, calls } = makeDeps(store, now, async () => { throw new Error("timeout"); });
    const r = await loadSource(wa, source, registry, deps);
    expect(r.status).toBe("cached");
    expect(r.records).toHaveLength(10);
    expect(calls.metrics).toEqual(["WaitTimeSourceFailure"]);
  });

  it("is unavailable when the fetch fails and nothing is cached (Requirement 6.4)", async () => {
    const { deps } = makeDeps(new MemoryStore(), 1_800_000_000_000, async () => "<html>maintenance</html>");
    const r = await loadSource(wa, source, registry, deps);
    expect(r).toEqual({ records: [], status: "unavailable" });
  });
});

// Feature: emergency-department-finder, Property 6: Stale records are not used for waits
describe("Property 6: staleness", () => {
  it("is stale iff now - publishedAt > threshold", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000 }), fc.integer({ min: 1, max: 7200 }), (ageSec, threshold) => {
        const now = Date.parse("2026-12-05T13:05:00Z") + ageSec * 1000;
        expect(isStale("2026-12-05T21:05:00+08:00", now, threshold)).toBe(ageSec > threshold);
      }),
      { numRuns: 300 },
    );
  });
});

// Feature: emergency-department-finder, Property 7: Candidate selection
describe("Property 7: candidate selection", () => {
  it("returns exactly the EDs within the radius, nearest first, capped", () => {
    const arbEd = fc.record({
      edId: fc.uuid(),
      lat: fc.double({ min: -33, max: -31, noNaN: true }),
      lng: fc.double({ min: 115, max: 117, noNaN: true }),
    });
    fc.assert(
      fc.property(fc.array(arbEd, { maxLength: 30 }), fc.integer({ min: 1000, max: 100_000 }), fc.integer({ min: 1, max: 10 }), (eds, radius, max) => {
        const lat = -32, lng = 116;
        const sel = selectCandidates(lat, lng, eds, radius, max);
        const within = eds.filter((e) => haversineMeters(lat, lng, e.lat, e.lng) <= radius);
        expect(sel).toHaveLength(Math.min(max, within.length));
        for (let i = 1; i < sel.length; i++) expect(sel[i]!.straightLineMeters).toBeGreaterThanOrEqual(sel[i - 1]!.straightLineMeters);
        const worstSelected = sel.at(-1)?.straightLineMeters ?? -1;
        const excluded = within.filter((e) => !sel.some((s) => s.edId === e.edId));
        for (const e of excluded) expect(haversineMeters(lat, lng, e.lat, e.lng)).toBeGreaterThanOrEqual(worstSelected);
      }),
      { numRuns: 300 },
    );
  });
});

// Feature: emergency-department-finder, Property 11: Service_Area resolution
describe("Property 11: service area and emergency number", () => {
  it("Perth is in the WA Service_Area with 000", () => {
    const r = findServiceArea(-31.95, 115.86, registry, countries, table);
    expect(r.serviceAreas.map((a) => a.id)).toEqual(["au-wa"]);
    expect(r.emergencyNumber).toBe("000");
    expect(r.emergencyNumberIsFallback).toBe(false);
    expect(r.unitSystem).toBe("metric");
  });

  it("Sydney is outside every Service_Area but uses Australia's 000", () => {
    const r = findServiceArea(-33.87, 151.21, registry, countries, table);
    expect(r.serviceAreas).toEqual([]);
    expect(r.countryCode).toBe("AU");
    expect(r.emergencyNumber).toBe("000");
  });

  it("London uses 999 and imperial distances", () => {
    const r = findServiceArea(51.5, -0.12, registry, countries, table);
    expect(r).toMatchObject({ countryCode: "GB", emergencyNumber: "999", unitSystem: "imperial" });
  });

  it("open ocean falls back to 112", () => {
    const r = findServiceArea(-40, -120, registry, countries, table);
    expect(r).toMatchObject({ serviceAreas: [], emergencyNumber: "112", emergencyNumberIsFallback: true });
  });

  it("returns exactly the areas whose boundary contains the point", () => {
    fc.assert(
      fc.property(fc.double({ min: -60, max: 10, noNaN: true }), fc.double({ min: 100, max: 160, noNaN: true }), (lat, lng) => {
        const r = findServiceArea(lat, lng, registry, countries, table);
        const inWa = lng >= 112 && lng <= 129 && lat >= -36 && lat <= -13;
        expect(r.serviceAreas.length === 1).toBe(inWa);
        if (inWa) expect(r.emergencyNumber).toBe("000");
      }),
      { numRuns: 200 },
    );
  });
});

describe("getWaitTimes end to end with the real WA page", () => {
  it("returns WA candidates near Perth CBD with stale flags", async () => {
    const now = Date.parse("2026-12-05T13:10:00Z");
    const { deps } = makeDeps(new MemoryStore(), now);
    const r = await getWaitTimes({ serviceAreaIds: ["au-wa"], lat: -31.9505, lng: 115.8605 }, registry, deps);
    expect(r.sources).toEqual([{ sourceId: "wa-health-ed-live", agency: "WA Health", status: "fresh", lastUpdated: "2026-12-05T21:05:00+08:00" }]);
    expect(r.candidates[0]!.edId).toBe("wa-rph");
    expect(r.candidates.every((c) => c.straightLineMeters <= 50_000)).toBe(true);
    expect(r.candidates.some((c) => c.edId === "wa-peel")).toBe(false); // Mandurah is about 70 km away
    expect(r.candidates.every((c) => !c.stale)).toBe(true);
  });
});
