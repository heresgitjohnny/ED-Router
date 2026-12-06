import { randomBytes } from "node:crypto";

/**
 * Search API tracing (Requirement 17.2; design section 8).
 *
 * One trace per search. The trace id is W3C-valid and also X-Ray-valid: its first 8 hex digits are the epoch
 * seconds, which X-Ray requires. The route's own span is the parent of every Gateway call (through traceparent),
 * so Gateway, Policy and Lambda spans hang under it. The route span is sent as one X-Ray segment after the
 * response (PutTraceSegments); with Transaction Search on, X-Ray stores it in aws/spans like the other spans.
 * Amplify Gen 3 documents no OpenTelemetry hook for app server code, so this avoids an ADOT SDK that could not be
 * started or flushed reliably there.
 */

export type SearchTrace = {
  /** 32 hex digits, as in traceparent. */
  traceId: string;
  /** X-Ray form, 1-<8 hex>-<24 hex>. */
  xrayTraceId: string;
  /** Id of the route span, 16 hex digits. */
  rootSpanId: string;
  traceParent: string;
};

export function newTrace(nowMs: number): SearchTrace {
  const epoch = Math.floor(nowMs / 1000).toString(16).padStart(8, "0").slice(-8);
  const rest = randomBytes(12).toString("hex");
  const rootSpanId = randomBytes(8).toString("hex");
  const traceId = epoch + rest;
  return { traceId, xrayTraceId: `1-${epoch}-${rest}`, rootSpanId, traceParent: `00-${traceId}-${rootSpanId}-01` };
}

export type TracedCall = { tool: string; isError: boolean; startedAt?: number; endedAt?: number };

/**
 * X-Ray segment document for the route span, with one subsegment per tool call.
 * Holds no coordinates, query text, IP or client key: only the Search_Reference, mode, outcome and tool names.
 */
export function routeSegment(
  trace: SearchTrace,
  run: {
    searchReference: string;
    startedAt: number;
    endedAt: number;
    status: number;
    mode: string;
    outcome: string;
    calls: readonly TracedCall[];
  },
): string {
  const sec = (ms: number) => ms / 1000;
  const segment = {
    name: "ed-finder-search-api",
    id: trace.rootSpanId,
    trace_id: trace.xrayTraceId,
    start_time: sec(run.startedAt),
    end_time: sec(Math.max(run.endedAt, run.startedAt)),
    http: { request: { method: "POST", url: "/api/search" }, response: { status: run.status } },
    annotations: { search_reference: run.searchReference, mode: run.mode, outcome: run.outcome },
    ...(run.status >= 500 ? { fault: true } : run.status >= 400 ? { error: true } : {}),
    subsegments: run.calls
      .filter((c) => c.startedAt !== undefined && c.endedAt !== undefined)
      .map((c) => ({
        id: randomBytes(8).toString("hex"),
        name: c.tool,
        start_time: sec(c.startedAt!),
        end_time: sec(Math.max(c.endedAt!, c.startedAt!)),
        ...(c.isError ? { error: true } : {}),
      })),
  };
  return JSON.stringify(segment);
}
