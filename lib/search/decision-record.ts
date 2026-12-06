import type { DecisionFacts } from "./build-response";

/**
 * One JSON line per search in /ed-finder/decisions (design section 8; Property 16).
 * Built only from DecisionFacts and run metadata, which never hold the User_Location, Manual_Location_Entry text,
 * IP address or client key, so the record cannot contain them.
 */
export type DecisionRecord = {
  v: 2;
  searchReference: string;
  at: string;
  traceId: string;
  /** Version of the Search API pipeline that made the decision (replaces harness version and model id). */
  pipelineVersion: string;
  mode: DecisionFacts["mode"];
  basis: DecisionFacts["basis"];
  serviceAreaIds: string[];
  sources: DecisionFacts["sources"];
  candidates: DecisionFacts["candidates"];
  ranking: string[];
  recommendedEdId: string | null;
  reason: string;
  reasonSource: DecisionFacts["reasonSource"] | "none";
  policyDenials: string[];
  mapsCalls: number;
  latencyMs: number;
  outcome: "ok" | "no_ed_found" | "no_ranking";
  stopReason?: string | null;
};

export type RunMeta = {
  searchReference: string;
  at: Date;
  traceId: string;
  pipelineVersion: string;
  latencyMs: number;
};

export function decisionRecord(meta: RunMeta, facts: DecisionFacts, outcome: "ok" | "no_ed_found"): DecisionRecord {
  return {
    v: 2,
    searchReference: meta.searchReference,
    at: meta.at.toISOString(),
    traceId: meta.traceId,
    pipelineVersion: meta.pipelineVersion,
    mode: facts.mode,
    basis: facts.basis,
    serviceAreaIds: facts.serviceAreaIds,
    sources: facts.sources,
    candidates: facts.candidates,
    // Property 16: recommendedEdId equals ranking[0] whenever there is a recommendation.
    ranking: facts.recommendedEdId ? [facts.recommendedEdId, ...facts.ranking.filter((id) => id !== facts.recommendedEdId)] : facts.ranking,
    recommendedEdId: facts.recommendedEdId,
    reason: facts.reason,
    reasonSource: facts.reasonSource,
    policyDenials: facts.policyDenials,
    mapsCalls: facts.mapsCalls,
    latencyMs: meta.latencyMs,
    outcome,
  };
}

export function failureRecord(
  meta: RunMeta,
  info: { mode: DecisionFacts["mode"]; stopReason: string | null; mapsCalls: number; policyDenials: string[] },
): DecisionRecord {
  return {
    v: 2,
    searchReference: meta.searchReference,
    at: meta.at.toISOString(),
    traceId: meta.traceId,
    pipelineVersion: meta.pipelineVersion,
    mode: info.mode,
    basis: null,
    serviceAreaIds: [],
    sources: [],
    candidates: [],
    ranking: [],
    recommendedEdId: null,
    reason: "",
    reasonSource: "none",
    policyDenials: info.policyDenials,
    mapsCalls: info.mapsCalls,
    latencyMs: meta.latencyMs,
    outcome: "no_ranking",
    stopReason: info.stopReason,
  };
}
