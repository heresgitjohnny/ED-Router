import { z } from "zod";
import { haversineMeters } from "../geo";
import type { RankCandidate } from "../rank";
import { WaitBasisSchema } from "../schemas";

/**
 * Maps Gateway tool results to rank_candidates input for the Search API pipeline (design section 2).
 * Tool results are validated here; anything that does not match is dropped rather than guessed.
 */

const WaitCandidateSchema = z.object({
  edId: z.string(),
  name: z.string(),
  address: z.string(),
  lat: z.number(),
  lng: z.number(),
  waitMinutes: z.number().nullable(),
  waitBasis: WaitBasisSchema,
  restriction: z.enum(["none", "children", "women"]),
  publishedAt: z.string(),
  stale: z.boolean(),
  straightLineMeters: z.number(),
});

export const WaitTimesResultSchema = z.object({
  candidates: z.array(z.unknown()),
  sources: z.array(z.object({
    sourceId: z.string(),
    agency: z.string(),
    status: z.enum(["fresh", "cached", "unavailable"]),
    lastUpdated: z.string().nullable(),
  })),
});

export function waitTimeCandidates(result: unknown): RankCandidate[] {
  const parsed = WaitTimesResultSchema.safeParse(result);
  if (!parsed.success) return [];
  const out: RankCandidate[] = [];
  for (const raw of parsed.data.candidates) {
    const c = WaitCandidateSchema.safeParse(raw);
    if (!c.success) continue;
    out.push({
      edId: c.data.edId,
      name: c.data.name,
      address: c.data.address,
      lat: c.data.lat,
      lng: c.data.lng,
      waitMinutes: c.data.waitMinutes,
      waitBasis: c.data.waitBasis,
      waitPublishedAt: c.data.publishedAt,
      stale: c.data.stale,
      travelSeconds: null,
      distanceMeters: null,
      straightLineMeters: c.data.straightLineMeters,
      restriction: c.data.restriction,
      source: "government",
    });
  }
  return out;
}

/** True when the wait-time sources gave nothing usable, so the search continues in global mode. */
export function waitTimesUnusable(result: unknown, candidates: readonly RankCandidate[]): boolean {
  const parsed = WaitTimesResultSchema.safeParse(result);
  if (!parsed.success || candidates.length === 0) return true;
  return parsed.data.sources.length > 0 && parsed.data.sources.every((s) => s.status === "unavailable");
}

const PlaceSchema = z.object({
  id: z.string().min(1),
  location: z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }),
  attribution: z.object({ title: z.string() }).optional(),
});

/** Google results carry no name field; the name is the attribution title without its " - Google Maps" suffix. */
export const placeName = (title: string) => title.replace(/\s+-\s+Google Maps\s*$/i, "").trim();

/** search_places parameters (design section 3, step 3). Never sets includeExtendedDetails (Maps Pro tier). */
export function searchPlacesArgs(lat: number, lng: number) {
  return {
    textQuery: "hospital emergency department",
    pageSize: 5,
    locationBias: { circle: { center: { latitude: lat, longitude: lng } } },
  };
}

export function placeCandidates(result: unknown, lat: number, lng: number): RankCandidate[] {
  const places = (result as { places?: unknown } | null)?.places;
  if (!Array.isArray(places)) return [];
  const out: RankCandidate[] = [];
  const seen = new Set<string>();
  for (const raw of places) {
    const p = PlaceSchema.safeParse(raw);
    if (!p.success || seen.has(p.data.id)) continue;
    const name = placeName(p.data.attribution?.title ?? "");
    if (!name) continue;
    seen.add(p.data.id);
    const { latitude, longitude } = p.data.location;
    out.push({
      edId: p.data.id,
      name,
      address: "",
      lat: latitude,
      lng: longitude,
      waitMinutes: null,
      waitBasis: null,
      waitPublishedAt: null,
      stale: false,
      travelSeconds: null,
      distanceMeters: null,
      straightLineMeters: haversineMeters(lat, lng, latitude, longitude),
      restriction: "none",
      source: "google",
    });
  }
  return out;
}

export const ROUTE_FIELD_MASK = "originIndex,destinationIndex,duration,distanceMeters,status,condition";

const waypoint = (lat: number, lng: number) => ({ waypoint: { location: { latLng: { latitude: lat, longitude: lng } } } });

/** compute_route_matrix parameters: one origin, every candidate in order, driving with traffic. */
export function routeMatrixArgs(lat: number, lng: number, candidates: readonly RankCandidate[]) {
  return {
    origins: [waypoint(lat, lng)],
    destinations: candidates.map((c) => waypoint(c.lat, c.lng)),
    travelMode: "DRIVE",
    routingPreference: "TRAFFIC_AWARE",
    "X-Goog-FieldMask": ROUTE_FIELD_MASK,
  };
}

const ElementSchema = z.object({
  destinationIndex: z.number().int().nonnegative().optional(),
  duration: z.string().regex(/^\d+(\.\d+)?s$/).optional(),
  distanceMeters: z.number().nonnegative().optional(),
  condition: z.string().optional(),
});

/** Adds travel time and distance by destinationIndex. Elements without a route leave the candidate at null. */
export function applyRouteMatrix(candidates: readonly RankCandidate[], result: unknown): RankCandidate[] {
  const out = candidates.map((c) => ({ ...c }));
  if (!Array.isArray(result)) return out;
  for (const raw of result) {
    const e = ElementSchema.safeParse(raw);
    if (!e.success) continue;
    const i = e.data.destinationIndex ?? 0;
    const c = out[i];
    if (!c || e.data.condition !== "ROUTE_EXISTS" || !e.data.duration) continue;
    c.travelSeconds = Math.round(Number(e.data.duration.slice(0, -1)));
    c.distanceMeters = e.data.distanceMeters ?? null;
  }
  return out;
}
