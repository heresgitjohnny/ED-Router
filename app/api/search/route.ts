import { randomUUID } from "node:crypto";
import { after, type NextRequest } from "next/server";
import type { MetricDatum } from "@aws-sdk/client-cloudwatch";
import { ACCEPTED_INPUT_HINT, SearchRequestSchema, type Mode } from "@lib/schemas";
import { buildResponse, type BuildResult } from "@lib/search/build-response";
import { decisionRecord, failureRecord, type DecisionRecord, type RunMeta } from "@lib/search/decision-record";
import { clientIpFrom, clientKey, mapsAvailable as quotaAllows, quotaDay, rateWindow } from "@lib/search/rate-limit";
import type { ToolCall } from "@lib/search/tool-calls";
import { newTrace, routeSegment } from "@lib/search/trace";
import { addMapsCalls, geocode, mapsCallsToday, putMetrics, putTraceSegment, takeRateLimitToken, writeDecisionRecord } from "./aws";
import { searchConfig, type SearchConfig } from "./config";
import { PIPELINE_VERSION, runPipeline } from "./pipeline";

/** POST /api/search (design section 2). */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 2048;
const GEOCODE_BUDGET_MS = 4_000;
/** Whole tool pipeline. The client gives up at 15 s (Requirement 12.4); the target is 5 s at p95 (12.3). */
const PIPELINE_BUDGET_MS = 9_000;

type Json = Record<string, unknown>;

function reply(body: Json, status: number, origin: string | null, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { "Cache-Control": "no-store", Vary: "Origin", ...extra };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  return Response.json(body, { status, headers });
}

/** Logs an error type with the Search_Reference only, never coordinates, query text or IP. */
function logError(event: string, searchReference: string | null, err: unknown) {
  const errorType = err instanceof Error ? err.name : typeof err;
  console.error(JSON.stringify({ event, searchReference, errorType }));
}

export async function POST(req: NextRequest) {
  const started = Date.now();
  let cfg: SearchConfig;
  try {
    cfg = searchConfig();
  } catch (e) {
    logError("config_error", null, e);
    return reply({ error: "unavailable" }, 503, null);
  }

  // 1. Origin (Requirement 14.7) and content type.
  const origin = req.headers.get("origin");
  if (!origin || !cfg.allowedOrigins.includes(origin)) return reply({ error: "forbidden_origin" }, 403, null);
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return reply({ error: "invalid_input", accepted: ACCEPTED_INPUT_HINT }, 400, origin);
  }

  // 2. Validation (Requirements 3.4, 14.6).
  const raw = await req.text();
  let body: unknown;
  try {
    body = raw.length <= MAX_BODY_BYTES ? JSON.parse(raw) : undefined;
  } catch {
    body = undefined;
  }
  const parsed = SearchRequestSchema.safeParse(body);
  if (!parsed.success) return reply({ error: "invalid_input", accepted: ACCEPTED_INPUT_HINT }, 400, origin);

  // 3. Rate limit (Requirement 14.3).
  const window = rateWindow(clientKey(cfg.rateLimitSalt, clientIpFrom(req.headers)), started);
  try {
    if (!(await takeRateLimitToken(cfg, window))) {
      after(() => putMetrics(cfg, [{ MetricName: "RateLimitRejections", Value: 1, Unit: "Count" }]).catch((e) => logError("metric_failed", null, e)));
      return reply({ error: "rate_limited" }, 429, origin, { "Retry-After": String(window.retryAfterSeconds) });
    }
  } catch (e) {
    logError("rate_limit_failed", null, e);
    return reply({ error: "unavailable" }, 503, origin);
  }

  // 4. Search_Reference (Requirement 17.1).
  const searchReference = randomUUID();

  // 5. Manual_Location_Entry: geocode with Amazon Location (Requirements 3.1 to 3.3).
  let lat: number;
  let lng: number;
  if (parsed.data.kind === "text") {
    try {
      const matches = await geocode(cfg, parsed.data.query, AbortSignal.timeout(GEOCODE_BUDGET_MS));
      if (matches.length === 0) return reply({ status: "not_found" }, 200, origin);
      if (matches.length > 1) return reply({ status: "choose", matches }, 200, origin);
      ({ lat, lng } = matches[0]!);
    } catch (e) {
      logError("geocode_failed", searchReference, e);
      return reply({ error: "unavailable", searchReference }, 503, origin);
    }
  } else {
    ({ lat, lng } = parsed.data);
  }

  // 6. Daily Maps quota (Requirement 15.5). If the counter can't be read, treat Google tools as unavailable.
  const day = quotaDay(started);
  let mapsAvailable = false;
  try {
    mapsAvailable = quotaAllows(await mapsCallsToday(cfg, day.pk), cfg.dailyMapsQuota);
  } catch (e) {
    logError("quota_read_failed", searchReference, e);
  }

  // 7 and 8. Tool pipeline through the Gateway, then the response from its results.
  // The route span is the traceparent parent of every Gateway call (Requirement 17.2).
  const trace = newTrace(started);
  let built: BuildResult;
  let calls: ToolCall[] = [];
  let mode: Mode = mapsAvailable ? "global" : "quota_limited";
  try {
    const run = await runPipeline(
      { gatewayUrl: cfg.gatewayUrl, region: cfg.region, traceParent: trace.traceParent },
      { lat, lng, mapsAvailable },
      AbortSignal.timeout(PIPELINE_BUDGET_MS),
    );
    mode = run.mode;
    calls = run.calls;
    built = buildResponse(run.calls, { searchReference, mapsAvailable, stopReason: run.stopReason });
  } catch (e) {
    logError("pipeline_failed", searchReference, e);
    const stopReason = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? "budget_exceeded" : "gateway_failed";
    built = { kind: "no_ranking", stopReason, mapsCalls: 0, policyDenials: [] };
  }

  const latencyMs = Date.now() - started;
  const meta: RunMeta = { searchReference, at: new Date(started), traceId: trace.traceId, pipelineVersion: PIPELINE_VERSION, latencyMs };
  if (built.kind === "response") mode = built.facts.mode;
  const record: DecisionRecord = built.kind === "response"
    ? decisionRecord(meta, built.facts, built.response.status === "ok" ? "ok" : "no_ed_found")
    : failureRecord(meta, { mode, stopReason: built.stopReason, mapsCalls: built.mapsCalls, policyDenials: built.policyDenials });
  const mapsCalls = built.kind === "response" ? built.facts.mapsCalls : built.mapsCalls;
  const status = built.kind === "response" ? 200 : 503;
  const segment = routeSegment(trace, {
    searchReference,
    startedAt: started,
    endedAt: started + latencyMs,
    status,
    mode,
    outcome: record.outcome,
    calls,
  });

  // 9 and 10. Quota counter, metrics, decision record and route span, after the response is sent.
  after(async () => {
    const metrics: MetricDatum[] = [
      { MetricName: "SearchRequests", Value: 1, Unit: "Count", Dimensions: [{ Name: "Mode", Value: mode }] },
      { MetricName: "MapsCalls", Value: mapsCalls, Unit: "Count" },
      { MetricName: "SearchLatency", Value: latencyMs, Unit: "Milliseconds" },
    ];
    const results = await Promise.allSettled([
      addMapsCalls(cfg, day, mapsCalls),
      putMetrics(cfg, metrics),
      writeDecisionRecord(cfg, record),
      putTraceSegment(cfg, segment),
    ]);
    const names = ["quota_update_failed", "metric_failed", "decision_record_failed", "trace_failed"];
    results.forEach((r, i) => r.status === "rejected" && logError(names[i]!, searchReference, r.reason));
  });

  if (built.kind === "no_ranking") {
    console.error(JSON.stringify({ event: "no_ranking", searchReference, stopReason: built.stopReason }));
    return reply({ error: "unavailable", searchReference }, 503, origin);
  }
  return reply(built.response as unknown as Json, 200, origin);
}
