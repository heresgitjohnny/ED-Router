import type { Registry, RegistrySource, ServiceArea, WaitTimeRecord } from "../../lib/schemas";
import { serialize, deserialize } from "../../lib/formatter";
import { selectCandidates } from "../../lib/geo";
import type { WaitTimeParser } from "./parsers/types";

export type CacheItem = { payload: string; fetchedAt: number; refreshingUntil?: number };

/** Storage used by the cache (DynamoDB in production, in-memory in tests). */
export interface CacheStore {
  get(sourceId: string): Promise<CacheItem | null>;
  /** Atomically take the refresh lease if absent or expired. Returns true when this caller holds it. */
  tryLease(sourceId: string, now: number, leaseMs: number): Promise<boolean>;
  put(sourceId: string, payload: string, fetchedAt: number): Promise<void>;
}

export type Deps = {
  store: CacheStore;
  /**
   * Fetches a source. `keys` are the area's EDs' sourceKeys for it; a source whose URL has a `{key}` placeholder
   * publishes one page per ED and is fetched once per key.
   */
  fetchSource: (source: RegistrySource, keys: readonly string[]) => Promise<string>;
  parsers: Record<string, WaitTimeParser>;
  now: () => number;
  log: (entry: Record<string, unknown>) => void;
  metric: (name: string, dims: Record<string, string>) => void;
};

export type SourceStatus = { sourceId: string; agency: string; status: "fresh" | "cached" | "unavailable"; lastUpdated: string | null };

export type WaitTimeCandidate = WaitTimeRecord & { stale: boolean; straightLineMeters: number };

const LEASE_MS = 15_000;

/** Requirements 5.1, 5.2, 5.9, 6.3, 6.5: read-through cache with a single-flight lease. */
export async function loadSource(
  area: ServiceArea,
  source: RegistrySource,
  registry: Registry,
  deps: Deps,
): Promise<{ records: WaitTimeRecord[]; status: SourceStatus["status"] }> {
  const ttlMs = (source.cacheTtlSeconds ?? registry.defaults.cacheTtlSeconds) * 1000;
  const now = deps.now();
  const cached = await deps.store.get(source.sourceId);
  const cachedRecords = cached ? safeDeserialize(cached.payload) : null;

  if (cached && cachedRecords && now - cached.fetchedAt < ttlMs) return { records: cachedRecords, status: "fresh" };

  if (!(await deps.store.tryLease(source.sourceId, now, LEASE_MS))) {
    // Another invocation is refreshing; use what we have.
    return cachedRecords ? { records: cachedRecords, status: "cached" } : { records: [], status: "unavailable" };
  }

  const failure = (errorType: string) => {
    deps.log({ event: "wait_time_source_failure", sourceId: source.sourceId, errorType });
    deps.metric("WaitTimeSourceFailure", { SourceId: source.sourceId });
    return cachedRecords ? { records: cachedRecords, status: "cached" as const } : { records: [], status: "unavailable" as const };
  };

  const parser = deps.parsers[source.parser];
  if (!parser) return failure("parser_not_found");
  let body: string;
  try {
    const keys = area.eds.map((ed) => ed.sourceKeys[source.sourceId]).filter((k): k is string => Boolean(k));
    body = await deps.fetchSource(source, keys);
  } catch {
    return failure("fetch_failed");
  }
  const result = parser.parse(body, {
    sourceId: source.sourceId,
    eds: area.eds,
    onUnknownRow: (name) => deps.log({ event: "unknown_source_row", sourceId: source.sourceId, name }),
  });
  if (!result.ok) return failure("parse_failed");
  await deps.store.put(source.sourceId, serialize(result.records), now);
  return { records: result.records, status: "fresh" };
}

function safeDeserialize(payload: string): WaitTimeRecord[] | null {
  try {
    return deserialize(payload);
  } catch {
    return null;
  }
}

export function isStale(publishedAt: string, now: number, staleThresholdSeconds: number): boolean {
  return now - Date.parse(publishedAt) > staleThresholdSeconds * 1000;
}

/** get_wait_times (design section 6). */
export async function getWaitTimes(
  input: { serviceAreaIds: string[]; lat: number; lng: number },
  registry: Registry,
  deps: Deps,
): Promise<{ candidates: WaitTimeCandidate[]; sources: SourceStatus[] }> {
  const areas = registry.serviceAreas.filter((a) => input.serviceAreaIds.includes(a.id));
  const sources: SourceStatus[] = [];
  const merged = new Map<string, WaitTimeCandidate>();
  const now = deps.now();
  let radius = registry.defaults.candidateRadiusMeters;

  for (const area of areas) {
    radius = Math.max(radius, area.candidateRadiusMeters ?? registry.defaults.candidateRadiusMeters);
    for (const source of area.sources) {
      const { records, status } = await loadSource(area, source, registry, deps);
      const staleSec = source.staleThresholdSeconds ?? registry.defaults.staleThresholdSeconds;
      sources.push({
        sourceId: source.sourceId,
        agency: source.agency,
        status,
        lastUpdated: records[0]?.publishedAt ?? null,
      });
      for (const r of records) {
        if (!merged.has(r.edId)) merged.set(r.edId, { ...r, stale: isStale(r.publishedAt, now, staleSec), straightLineMeters: 0 });
      }
    }
  }
  const candidates = selectCandidates(input.lat, input.lng, [...merged.values()], radius, registry.defaults.maxCandidates);
  return { candidates, sources };
}
