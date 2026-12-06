import { rankCandidates, type RankCandidate } from "@lib/rank";
import type { Mode } from "@lib/schemas";
import { applyRouteMatrix, placeCandidates, routeMatrixArgs, searchPlacesArgs, waitTimeCandidates, waitTimesUnusable } from "@lib/search/candidates";
import type { ToolCall } from "@lib/search/tool-calls";
import { callTool } from "./gateway";

/**
 * Fixed search pipeline (design section 2, decision of 2026-12-06). Replaces the agent loop, which took 17 s
 * against the 5 s target. The Search API calls the Gateway tools in a fixed order; AgentCore Policy still checks
 * each call and the Google key stays in AgentCore Identity. Ranking runs in-process with the same pure function
 * the ed-rank Lambda uses (lib/rank.ts), which saves a network hop.
 */
export const PIPELINE_VERSION = "pipeline-2026-12-06";

export type PipelineResult = { calls: ToolCall[]; mode: Mode; stopReason: string | null };

export async function runPipeline(
  gw: { gatewayUrl: string; region: string; traceParent: string },
  input: { lat: number; lng: number; mapsAvailable: boolean },
  signal: AbortSignal,
): Promise<PipelineResult> {
  const { lat, lng, mapsAvailable } = input;
  const calls: ToolCall[] = [];
  const call = async (name: string, args: Record<string, unknown>) => {
    const c = await callTool(gw, name, args, signal);
    calls.push(c);
    return c;
  };

  // 1. Service area, emergency number and units.
  const area = await call("service-area___find_service_area", { lat, lng });
  if (area.isError) return { calls, mode: mapsAvailable ? "global" : "quota_limited", stopReason: "find_service_area_failed" };
  const ids = ((area.result as { serviceAreas?: { id?: unknown }[] } | null)?.serviceAreas ?? [])
    .map((a) => a.id)
    .filter((id): id is string => typeof id === "string");

  // 2. Service_Area mode: official wait times. Falls back to global mode when they give nothing usable.
  let candidates: RankCandidate[] = [];
  let mode: Mode = "global";
  if (ids.length > 0) {
    const waits = await call("service-area___get_wait_times", { serviceAreaIds: ids, lat, lng });
    const fromWaits = waits.isError ? [] : waitTimeCandidates(waits.result);
    if (!waits.isError && !waitTimesUnusable(waits.result, fromWaits)) {
      candidates = fromWaits;
      mode = "service_area";
    }
  }

  // 3. Global mode: nearby EDs from Google, only while the daily Maps quota allows it.
  if (mode === "global" && mapsAvailable) {
    const places = await call("google-maps-mcp___search_places", searchPlacesArgs(lat, lng));
    if (!places.isError) candidates = placeCandidates(places.result, lat, lng);
  }

  // 4. Travel times for every candidate in one route-matrix call.
  if (mapsAvailable && candidates.length > 0) {
    const matrix = await call("routes-matrix___compute_route_matrix", routeMatrixArgs(lat, lng, candidates));
    if (!matrix.isError) candidates = applyRouteMatrix(candidates, matrix.result);
  }

  // 5. Deterministic ranking.
  const rankMode: Mode = mapsAvailable ? mode : "quota_limited";
  const rankStart = Date.now();
  const rank = rankCandidates(rankMode, candidates);
  calls.push({
    toolUseId: "local",
    name: "local___rank_candidates",
    tool: "rank_candidates",
    input: { mode: rankMode, candidates },
    result: rank,
    resultText: "",
    isError: false,
    startedAt: rankStart,
    endedAt: Date.now(),
  });
  return { calls, mode: rankMode, stopReason: null };
}
