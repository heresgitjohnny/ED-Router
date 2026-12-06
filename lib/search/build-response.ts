import { z } from "zod";
import { templateReason } from "../rank";
import { WaitBasisSchema, type CandidateView, type Mode, type RankBasis } from "../schemas";
import type { ToolCall } from "./tool-calls";

/**
 * Builds the Search API response from tool results (design section 2; Properties 15 and 17).
 * The recommendation and the Recommendation_Reason come from the rank_candidates result only.
 * Tool results come from our own Lambdas and Google through the Gateway; they are still validated here.
 */

export type Notice = "wait_times_unavailable" | "travel_times_unavailable" | "maps_quota_reached";

export type OkResponse = {
  status: "ok";
  searchReference: string;
  mode: Mode;
  emergencyNumber: string;
  emergencyNumberIsFallback: boolean;
  unitSystem: "metric" | "imperial";
  recommended: CandidateView;
  others: CandidateView[];
  reason: string;
  notices: Notice[];
  attribution: { routesApi: boolean; places: { title: string; url: string }[] };
  waitTimeSources: { agency: string; lastUpdated: string }[];
};

export type NoEdFoundResponse = {
  status: "no_ed_found";
  searchReference: string;
  emergencyNumber: string;
  /** Restricted EDs, when every candidate was restricted (Property 18). */
  others: CandidateView[];
};

export type BuildResult =
  | {
      kind: "response";
      response: OkResponse | NoEdFoundResponse;
      /** Facts for the decision record. None of them hold a location, query text or IP. */
      facts: DecisionFacts;
    }
  | { kind: "no_ranking"; stopReason: string | null; mapsCalls: number; policyDenials: string[] };

export type DecisionFacts = {
  mode: Mode;
  basis: RankBasis | null;
  serviceAreaIds: string[];
  sources: { sourceId: string; status: string; lastUpdated: string | null }[];
  candidates: { edId: string; waitMinutes: number | null; stale: boolean; travelMinutes: number | null; totalMinutes: number | null }[];
  ranking: string[];
  recommendedEdId: string | null;
  reason: string;
  reasonSource: "template";
  policyDenials: string[];
  mapsCalls: number;
};

const CandidateViewSchema = z.object({
  edId: z.string(),
  name: z.string(),
  address: z.string(),
  lat: z.number(),
  lng: z.number(),
  waitMinutes: z.number().nullable(),
  waitBasis: WaitBasisSchema.nullable(),
  waitPublishedAt: z.string().nullable(),
  travelMinutes: z.number().nullable(),
  distanceMeters: z.number().nullable(),
  totalMinutes: z.number().nullable(),
  restriction: z.enum(["none", "children", "women"]),
  source: z.enum(["government", "google"]),
});

const RankResultSchema = z.object({
  recommendedEdId: z.string().nullable(),
  ordered: z.array(CandidateViewSchema),
  basis: z.enum(["total_time", "travel_time_no_waits", "travel_time", "wait_and_distance"]),
  templateReason: z.string(),
  notices: z.array(z.enum(["wait_times_unavailable", "travel_times_unavailable"])),
});

const ServiceAreaResultSchema = z.object({
  serviceAreas: z.array(z.object({ id: z.string(), name: z.string(), emergencyNumber: z.string() })),
  countryCode: z.string().nullable(),
  emergencyNumber: z.string().regex(/^\d{2,4}$/),
  emergencyNumberIsFallback: z.boolean(),
  unitSystem: z.enum(["metric", "imperial"]),
});

const WaitTimesResultSchema = z.object({
  candidates: z.array(z.object({ edId: z.string(), stale: z.boolean() }).passthrough()),
  sources: z.array(z.object({
    sourceId: z.string(),
    agency: z.string(),
    status: z.enum(["fresh", "cached", "unavailable"]),
    lastUpdated: z.string().nullable(),
  })),
});

const RankInputSchema = z.object({
  mode: z.enum(["service_area", "global", "quota_limited"]),
  candidates: z.array(z.object({ edId: z.string(), stale: z.boolean().optional() }).passthrough()),
});

/** Tools that call Google and count against the daily Maps quota (Requirement 15.5). */
export const GOOGLE_TOOLS = new Set(["search_places", "compute_route_matrix"]);

const POLICY_DENIAL = /policy enforcement|denied by default/i;

const lastOk = (calls: readonly ToolCall[], tool: string) => [...calls].reverse().find((c) => c.tool === tool && !c.isError);

function parseWith<T>(schema: z.ZodType<T>, value: unknown): T | null {
  const r = schema.safeParse(value);
  return r.success ? r.data : null;
}

/** Property 17: attribution comes only from search_places results, in order. */
export function placesAttribution(calls: readonly ToolCall[]): { title: string; url: string }[] {
  const out: { title: string; url: string }[] = [];
  for (const call of calls) {
    if (call.tool !== "search_places" || call.isError || !call.result || typeof call.result !== "object") continue;
    const places = (call.result as { places?: unknown }).places;
    if (!Array.isArray(places)) continue;
    for (const p of places) {
      if (!p || typeof p !== "object") continue;
      const place = p as Record<string, unknown>;
      const links = place.googleMapsLinks as Record<string, unknown> | undefined;
      const url = typeof links?.placeUrl === "string" ? links.placeUrl : null;
      if (!url || !url.startsWith("https://")) continue;
      const attribution = place.attribution as Record<string, unknown> | undefined;
      const displayName = place.displayName as Record<string, unknown> | string | undefined;
      const title =
        (typeof attribution?.title === "string" && attribution.title) ||
        (typeof displayName === "string" ? displayName : typeof displayName?.text === "string" ? displayName.text : "") ||
        "Google Maps";
      out.push({ title, url });
    }
  }
  return out;
}

export function buildResponse(
  calls: readonly ToolCall[],
  ctx: { searchReference: string; mapsAvailable: boolean; stopReason?: string | null },
): BuildResult {
  const mapsCalls = calls.filter((c) => GOOGLE_TOOLS.has(c.tool) && !c.isError).length;
  const policyDenials = calls.filter((c) => c.isError && POLICY_DENIAL.test(c.resultText)).map((c) => c.tool);

  const rankCall = lastOk(calls, "rank_candidates");
  const rank = rankCall ? parseWith(RankResultSchema, rankCall.result) : null;
  if (!rankCall || !rank) {
    return { kind: "no_ranking", stopReason: ctx.stopReason ?? null, mapsCalls, policyDenials };
  }
  const rankInput = parseWith(RankInputSchema, rankCall.input);

  const area = parseWith(ServiceAreaResultSchema, lastOk(calls, "find_service_area")?.result);
  const waits = parseWith(WaitTimesResultSchema, lastOk(calls, "get_wait_times")?.result);

  const mode: Mode = !ctx.mapsAvailable ? "quota_limited" : (rankInput?.mode ?? (area?.serviceAreas.length ? "service_area" : "global"));
  const emergencyNumber = area?.emergencyNumber ?? "112";
  const emergencyNumberIsFallback = area?.emergencyNumberIsFallback ?? true;

  const staleById = new Map((waits?.candidates ?? []).map((c) => [c.edId, c.stale]));
  const facts: DecisionFacts = {
    mode,
    basis: rank.basis,
    serviceAreaIds: area?.serviceAreas.map((a) => a.id) ?? [],
    sources: (waits?.sources ?? []).map((s) => ({ sourceId: s.sourceId, status: s.status, lastUpdated: s.lastUpdated })),
    candidates: rank.ordered.map((c) => ({
      edId: c.edId,
      waitMinutes: c.waitMinutes,
      stale: staleById.get(c.edId) ?? false,
      travelMinutes: c.travelMinutes,
      totalMinutes: c.totalMinutes,
    })),
    ranking: rank.ordered.map((c) => c.edId),
    recommendedEdId: rank.recommendedEdId,
    reason: "",
    reasonSource: "template",
    policyDenials,
    mapsCalls,
  };

  const recommended = rank.recommendedEdId ? rank.ordered.find((c) => c.edId === rank.recommendedEdId) : undefined;
  if (!recommended) {
    // Property 18: no unrestricted ED. List the restricted ones; never recommend them.
    return {
      kind: "response",
      response: { status: "no_ed_found", searchReference: ctx.searchReference, emergencyNumber, others: rank.ordered },
      facts: { ...facts, recommendedEdId: null },
    };
  }

  // Property 15: the recommendation is the tool's, and the reason states its figures (Requirements 7.8, 8.4).
  const reason = templateReason(rank.basis, recommended);

  const notices = new Set<Notice>(rank.notices);
  if (!ctx.mapsAvailable) notices.add("maps_quota_reached");
  if (waits && waits.sources.length > 0 && waits.sources.every((s) => s.status === "unavailable")) notices.add("wait_times_unavailable");

  // Display order is the ranking order; restricted EDs are already last (Requirements 7.9, 7.11, 8.5).
  const others = rank.ordered.filter((c) => c.edId !== recommended.edId);
  const response: OkResponse = {
    status: "ok",
    searchReference: ctx.searchReference,
    mode,
    emergencyNumber,
    emergencyNumberIsFallback,
    unitSystem: area?.unitSystem ?? "metric",
    recommended,
    others,
    reason,
    notices: [...notices],
    attribution: {
      routesApi: calls.some((c) => c.tool === "compute_route_matrix" && !c.isError),
      places: placesAttribution(calls),
    },
    waitTimeSources: (waits?.sources ?? [])
      .filter((s): s is typeof s & { lastUpdated: string } => s.lastUpdated !== null)
      .map((s) => ({ agency: s.agency, lastUpdated: s.lastUpdated })),
  };
  return { kind: "response", response, facts: { ...facts, reason } };
}
