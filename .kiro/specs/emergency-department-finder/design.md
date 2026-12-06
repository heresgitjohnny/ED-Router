# Design Document: Emergency Department Finder

## Overview

ED_Finder is a mobile-first web app. A person opens the URL, ED_Finder finds their location and recommends the emergency department (ED) where they are likely to be seen soonest. It has three layers:

1. **Web_Client.** A Next.js page served by AWS Amplify Gen 3. It handles location, results, directions links, the emergency call button, and Google Maps attribution.
2. **Search API.** A Next.js server route, `POST /api/search`, running on Amplify compute. It validates input, enforces the rate limit and daily Maps quota, runs the tool pipeline, builds the response, and writes the decision record.
3. **Tools.** One AgentCore Gateway, with AgentCore Policy and AgentCore Identity, fronts the tools: service-area lookup and wait times (Lambda), Google Routes API route matrix (OpenAPI target), and Google Maps MCP `search_places` (MCP target). Ranking is the pure function in `lib/rank.ts`, run in-process.

**Changed 2026-12-06: fixed pipeline instead of an agent loop.** The first design had an AgentCore harness agent call the tools. A live run took 17.4 s inside the harness (2.1 s session start, 10.8 s over 5 sequential model turns, 3.9 s tools), against the 5 s p95 in Requirement 12.3. The Search API now calls the Gateway tools in a fixed order, so Policy and the Maps key handling are unchanged. Measured: 0.9 s warm and 3.6 s with cold Lambdas in Service_Area mode, 2.7 s in global mode. The Recommendation_Reason is always the template sentence for the ranking basis. No model is on the search path. The harness `ed_finder_agent` (section 3) stays deployed but unused, and the `ranking` Gateway target and `ed-rank` Lambda are no longer called by the Search API.

Every AWS resource is in ap-southeast-2.

Diagrams, in the repo's `docs/` folder: `architecture.md` (Mermaid), `architecture.drawio`, `architecture-v2-aws-icons.drawio` and `architecture.png`.

### Design decisions

| Decision | Choice | Reason |
|---|---|---|
| Who chooses the ED | `rank_candidates` Lambda, deterministic | Makes Requirement 7.7 testable and stops the model from inventing a ranking |
| Travel times | One Routes API `computeRouteMatrix` call per search | One call for up to 10 EDs keeps Requirement 12.3 (5 s at p95) reachable |
| Finding EDs outside a Service_Area | Google Maps MCP `search_places` | Requested by the user. Returns attribution data |
| Geocoding Manual_Location_Entry | Amazon Location Service Places `Geocode` (v2), called by the Search API | Google's terms forbid point-in-polygon analysis on Google coordinates, which the service-area check needs |
| Country of the User_Location | Bundled simplified country boundaries in the `ed-wait-times` Lambda | No external call, so the location doesn't leave AWS. Needed for emergency numbers (10.3) and units (11.5) |
| Orchestration | Fixed pipeline in the Search API (changed 2026-12-06, see Overview) | The agent loop took 17.4 s; the pipeline takes 1 to 4 s |
| Daily Maps quota exhausted | The pipeline skips `search_places` and `compute_route_matrix` | Service_Area mode ranks by wait and distance; global mode returns `no_ed_found` |
| Location in traces | Allowed for 30 days, encrypted, auditor-only (Requirement 13.3 and 17) | Coordinates are passed to the Gateway tools and appear in Gateway and Lambda spans. **Approved by the user on 2026-12-06** |
| Resource names | Hyphenated names everywhere except the harness, `ed_finder_agent`. Harness names allow only letters, digits, and underscores | Requirement 15.2 is met where the service allows hyphens. No name contains an em dash |
| Infrastructure as code | AWS CDK (TypeScript) stack `ed-finder-backend` for AgentCore, Lambda, DynamoDB, S3, alarms, KMS. Amplify Gen 3 app defined by `amplify.jsonc` | CloudFormation supports `AWS::BedrockAgentCore::Harness`, `Gateway`, `GatewayTarget`, `PolicyEngine`, and `Policy` in ap-southeast-2 |

## Architecture

```mermaid
flowchart LR
    U["Web_Client<br/>(mobile browser)"] -- "HTTPS [E1]" --> A["Amplify Gen 3<br/>POST /api/search"]
    A -- "Geocode (manual entry only)" --> LOC["Amazon Location<br/>Places v2"]
    A <--> D[("DynamoDB<br/>ed-finder-state")]
    A -- "MCP tools/call (SigV4)" --> G["AgentCore Gateway<br/>+ Policy + Identity"]
    G --> W["Lambda ed-wait-times"]
    G -- "[E5]" --> RM["Google Routes API<br/>computeRouteMatrix"]
    G -- "[E4]" --> GM["Google Maps MCP<br/>search_places"]
    W <--> D
    W --> S3[("S3 ed-finder-config")]
    W -- "[E3]" --> GOV["Government wait-time sources"]
    A -- "decision record" --> CWL["CloudWatch Logs"]
    W -. "spans" .-> XS["Transaction Search<br/>aws/spans"]
    U -- "deep link [E2]" --> MAPS["Default maps app"]
```

### Search flow

1. Web_Client gets a position from the Geolocation API (10 s timeout), or the User types a place.
2. Web_Client sends `POST /api/search`.
3. The Search API validates the body, checks the origin, applies the rate limit, and assigns a Search_Reference.
4. For typed places, the Search API calls Amazon Location `Geocode`. More than one match returns `status: "choose"` with up to 5 matches. The User picks one, and Web_Client sends a new search with coordinates.
5. The Search API reads the daily Maps counter.
6. It calls the Gateway tools in order, each with the same W3C `traceparent`: `find_service_area`, then `get_wait_times` (Service_Area mode) or `search_places` (global mode, only while the quota allows), then `compute_route_matrix` (only while the quota allows). It ranks the candidates with `rankCandidates` from `lib/rank.ts`.
7. It builds the response from the tool results and the ranking, with the template Recommendation_Reason. After the response it adds the Maps calls to the daily counter, emits metrics, and writes the decision record.
8. Web_Client shows the recommendation, other EDs, attribution, Search_Reference, and the "Get directions?" action.

## Components and Interfaces

### 1. Web_Client (Next.js App Router, TypeScript)

**Screens.** Each screen has at most 2 primary actions plus the Emergency_Call_Button (Requirement 11.1).

| Screen | Content | Primary actions |
|---|---|---|
| Start | One sentence: "We'll use your location to find the emergency department you can reach and be seen at soonest." Disclaimer. | "Find the best emergency department" |
| Locating / searching | Progress indicator with one status line: "Finding your location…", then "Checking wait times and traffic…" | none |
| Manual entry | One sentence: "Type your suburb, town or postcode." One text field, max 100 characters. | "Search" |
| Choose place | Up to 5 geocoder matches as a list | Tap a match |
| Recommendation | Recommended ED card, Recommendation_Reason, "Get directions?", other EDs, attribution, Search_Reference, Disclaimer | "Get directions", "Search again" |
| No ED found / rate limited / quota | One-sentence message | Emergency_Call_Button becomes the primary action |

With location permission granted, the path is: tap "Find the best emergency department", then tap "Get directions". That is 2 taps (Requirement 11.2).

**Emergency_Call_Button.** A fixed header bar on every screen, rendered as `<a href="tel:NNN">`. The number comes from `emergencyNumber` in the response. Before a response arrives it is `112`, with the note "Use your local emergency number" (Requirement 10.4).

**Directions_Launcher.** `buildDirectionsUrl(platform, ed)` is a pure function:

| Platform | URL |
|---|---|
| iOS (iPhone, iPad, or iPadOS user agent) | `https://maps.apple.com/?daddr={lat},{lng}&q={encodedName}` |
| Android | `geo:{lat},{lng}?q={lat},{lng}({encodedName})` |
| Other | `https://www.google.com/maps/dir/?api=1&destination={lat},{lng}&travelmode=driving` |

The ED name is in the Apple Maps and Android links. Google's web URL takes only coordinates or a place ID as the destination, so for that link the name is shown on the page beside the button (Requirement 9.6).

Platform detection uses `navigator.userAgentData.platform` when present, otherwise `navigator.userAgent`.

**Google Maps attribution component.** `<GoogleMapsAttribution sources={...} />` renders:
- The Google Maps logo (official asset, 16 to 19 px high, `alt="Google Maps"`) in the card that shows travel times.
- One link per place after the global-mode ED list, attributed to Google Maps. The link target is the place's `googleMapsLinks.placeUrl` and the link text is its `attribution.title` (or the place name), with the text "Google Maps" before them.
- The text "Google Maps" in a `<span translate="no" class="gmp-attribution">` with `white-space: nowrap`, Roboto or the system sans-serif, weight 400, 14 px, colour #5E5E5E on white.

Google content sits in a card with a border. Government wait times sit in a separate block labelled with the publishing agency and its last-updated time.

**Privacy controls.**
- No cookies, `localStorage`, `sessionStorage`, or IndexedDB.
- No third-party scripts. The Google Maps logo is served from the app's own static assets.
- The `Content-Security-Policy` header is set per request in `proxy.ts` with a nonce, because the App Router hydrates with inline scripts that `script-src 'self'` would block: `default-src 'self'; script-src 'self' 'nonce-…' 'strict-dynamic'; style-src 'self' 'nonce-…'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests`. Every page is therefore rendered per request. No inline styles are used.
- Google Maps attribution uses the "Google Maps" text form (Requirement 16.1) until the official logo asset is added to `public/`.
- `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer` are also set.
- A privacy statement page (`/privacy`) is linked from the footer of every screen.

**Performance.** The start screen is a static page with no client framework code beyond the search island. The JavaScript budget is 120 KB compressed, inside the 200 KB total budget (Requirement 12.2). The client aborts the search request after 15 s and shows "This is taking longer than expected" with a retry action (Requirement 12.4).

### 2. Search API (`POST /api/search`)

**Request** (validated with `zod`):

```ts
type SearchRequest =
  | { kind: "coords"; lat: number; lng: number }          // -90..90, -180..180
  | { kind: "text"; query: string };                       // 1..100 chars after trim
```

**Response** (HTTP 200):

```ts
type SearchResponse =
  | { status: "choose"; matches: PlaceMatch[] }            // up to 5
  | { status: "not_found" }                                 // geocoder found nothing
  | {
      status: "ok";
      searchReference: string;                              // UUID v4
      mode: "service_area" | "global" | "quota_limited";
      emergencyNumber: string;
      emergencyNumberIsFallback: boolean;                   // true when 112 was used
      unitSystem: "metric" | "imperial";
      recommended: CandidateView;
      others: CandidateView[];                              // display order, Req 7.9 / 8.5
      reason: string;                                       // Recommendation_Reason
      notices: Notice[];                                    // e.g. "wait_times_unavailable", "travel_times_unavailable"
      attribution: { routesApi: boolean; places: { title: string; url: string }[] };
      waitTimeSources: { agency: string; lastUpdated: string }[];
    }
  | { status: "no_ed_found"; searchReference: string; emergencyNumber: string };

type CandidateView = {
  edId: string; name: string; address: string; lat: number; lng: number;
  waitMinutes: number | null;        // null = "Wait time not available"
  waitPublishedAt: string | null;    // ISO 8601 with offset
  travelMinutes: number | null;
  distanceMeters: number | null;
  totalMinutes: number | null;
  source: "government" | "google";
};
```

**Errors.** `400` for invalid input, with `{ error: "invalid_input", accepted: "..." }`. `403` for a disallowed origin. `429` for the rate limit, with a `Retry-After` header. `503` when the agent fails and no fallback is possible.

**Processing order:**

1. Reject anything except `POST` with `Content-Type: application/json`. Reject a request whose `Origin` header is not the ED_Finder origin (Requirement 14.7). Responses carry `Access-Control-Allow-Origin` set to the ED_Finder origin only.
2. Validate the body (Requirements 3.4, 14.6).
3. **Rate limit.** Compute `clientKey = HMAC-SHA256(rateLimitSalt, clientIp)`. `clientIp` is the address in `cloudfront-viewer-address` (port removed), which CloudFront sets and overwrites. Checked on preview 2026-12-06: the first `X-Forwarded-For` entry is whatever the client sends, so keying on it let a client bypass the limit. `rateLimitSalt` is the Amplify Gen 3 secret `ED_FINDER_RATE_LIMIT_SALT`. Run `UpdateItem` on `pk = "rate#" + clientKey + "#" + floor(now / 600 s)` with `ADD n :1`, the condition `attribute_not_exists(n) OR n < :10`, and `ttl = window end + 600 s`. A failed condition returns 429 (Requirement 14.3).
4. Generate `searchReference = crypto.randomUUID()`.
5. For `kind: "text"`, call Amazon Location `Geocode` with `QueryText`, `MaxResults: 5`, and `IntendedUse: SingleUse`. Zero results returns `not_found`. More than one returns `choose`. One result continues with its coordinates. The query text is never logged (Requirement 13.3).
6. **Quota check.** Read `quota#YYYY-MM-DD` (date in UTC). If `count + 2 > dailyQuota`, the pipeline skips `search_places` and `compute_route_matrix`.
7. **Tool pipeline** (`app/api/search/pipeline.ts`), 9 s budget. Each call is an MCP `tools/call` to `ED_FINDER_GATEWAY_URL`, SigV4-signed with the Amplify environment role, with the search's `traceparent`. Policy denials and tool errors come back as data and are recorded.
   1. `service-area___find_service_area {lat, lng}`.
   2. If it returns Service_Areas: `service-area___get_wait_times {serviceAreaIds, lat, lng}`. No candidates, or every source `unavailable`, continues as global mode.
   3. Global mode, quota allowing: `google-maps-mcp___search_places {textQuery: "hospital emergency department", pageSize: 5, locationBias: circle at the user}`. A place has no name field; the name is `attribution.title` without " - Google Maps", and the address is empty.
   4. Quota allowing, with candidates: `routes-matrix___compute_route_matrix`, one origin and every candidate in order. Elements map back by `destinationIndex` (absent means 0).
   5. `rankCandidates(mode, candidates)` in-process.
8. **Build the response from tool results.** The ranking result decides the recommendation and display order. Attribution comes from `search_places` results. `emergencyNumber`, `unitSystem`, and the wait-time sources come from `find_service_area` and `get_wait_times` results. The Recommendation_Reason is `templateReason` (section 7).
9. After the response: add the Google calls made to `quota#YYYY-MM-DD` (`ADD`), emit metrics, and write the decision record (section 8).

### 3. AgentCore harness `ed_finder_agent` (not on the search path since 2026-12-06)

The harness below is still deployed but the Search API no longer invokes it, and the app role cannot (`InvokeGateway` only). It is kept for a possible future use of the model, such as writing the Recommendation_Reason, outside the latency-critical path.

| Setting | Value |
|---|---|
| Model | `bedrockModelConfig`: `au.anthropic.claude-haiku-4-5-20251001-v1:0`, `maxTokens` 1024, `temperature` 0 |
| System prompt | Versioned text in the CDK stack, summarized below |
| Tools | One `agentcore_gateway` tool pointing at `ed-finder-gateway`. The built-in `shell` and `file_operations` tools are excluded through `allowedTools` |
| Memory | `disabled` |
| Limits | `maxIterations` 8, `maxTokens` 4096, `timeoutSeconds` 20 |
| Inbound auth | SigV4. Only `ed-finder-app-role` may call `InvokeHarness` |
| Execution role | `ed-finder-harness-role` |
| Endpoint | Named endpoint `live` pointing at a tested version, so a rollback is an endpoint repoint |

**System prompt (summary).** You find the best emergency department for the coordinates in the user message.

1. Call `find_service_area`.
2. If it returns Service_Areas, call `get_wait_times`. If that returns no candidates, or the source is unavailable with no cache, continue as global mode.
3. In global mode, call `search_places` once with the text "hospital emergency department", the user location as the location bias, and `page_size` 5. Never set `include_extended_details`.
4. Call `compute_route_matrix` once with all candidates as destinations, unless the tool is unavailable.
5. Call `rank_candidates` with every candidate and every result from the earlier tools.
6. Reply with only `{"reason": "..."}`: one sentence that names the first ED in the ranking and states its wait, travel, and total minutes. In global mode, state its travel minutes and say that no official wait times are published for this area.

Never rank EDs yourself. Never give medical advice.

**Execution role `ed-finder-harness-role`.**
- **Trust:** `bedrock-agentcore.amazonaws.com`, with `aws:SourceAccount` set to the account and `aws:SourceArn` set to `arn:aws:bedrock-agentcore:ap-southeast-2:<account>:harness/*`.
- **Bedrock:** `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the `au.` Haiku 4.5 inference profile ARN and the foundation-model ARNs it routes to.
- **Gateway:** `bedrock-agentcore:InvokeGateway` on the `ed-finder-gateway` ARN.
- **Telemetry:** CloudWatch Logs and X-Ray write actions on the harness log group and `aws/spans`.
- **Denied:** an explicit `Deny` on `sts:AssumeRole`.

### 4. AgentCore Gateway `ed-finder-gateway`

**Inbound auth:** IAM. Only `ed-finder-harness-role` can call it.

| Target | Type | Tool name seen by the agent | Outbound auth |
|---|---|---|---|
| `service-area` | Lambda `ed-wait-times` | `service-area___find_service_area`, `service-area___get_wait_times` | Gateway IAM role (`lambda:InvokeFunction` on that function only) |
| `ranking` | Lambda `ed-rank` | `ranking___rank_candidates` | Gateway IAM role |
| `routes-matrix` | OpenAPI (Routes API `computeRouteMatrix`) | `routes-matrix___compute_route_matrix` | API key from AgentCore Identity in header `X-Goog-Api-Key` |
| `google-maps-mcp` | MCP server `https://mapstools.googleapis.com/mcp` | `google-maps-mcp___search_places` | API key from AgentCore Identity in header `X-Goog-Api-Key` |

**Routes matrix OpenAPI schema.** One operation, `POST /distanceMatrix/v2:computeRouteMatrix` on `https://routes.googleapis.com`. Two constrained fields:
- Header parameter `X-Goog-FieldMask`: required, with `enum: ["originIndex,destinationIndex,duration,distanceMeters,status,condition"]`.
- Body: `origins` (`maxItems: 1`), `destinations` (`maxItems: 10`), `travelMode` (`enum: ["DRIVE"]`), and `routingPreference` (`enum: ["TRAFFIC_AWARE"]`).

**Spike before build (task 1).** Confirm that the Gateway passes the enum header value and that Policy can read it in `context.input`. If not, the fallback is a third Lambda target, `routes-matrix-proxy`, which sets the header itself and reads the key through AgentCore Identity `GetResourceApiKey`.

**AgentCore Identity.** One API key credential provider, `google-maps-platform-key`, created by a deployment script from an environment variable, never from the CDK template. The Google key is restricted in Google Cloud to the `mapstools.googleapis.com` and `routes.googleapis.com` APIs.

**Gateway header propagation.** The Gateway forwards `traceparent` to the Lambda targets through `metadataConfiguration.allowedRequestHeaders`, so Lambda spans join the search trace.

### 5. AgentCore Policy (Cedar)

A policy engine is attached to `ed-finder-gateway`. Cedar denies by default, so only these `permit` statements allow calls. `<gw>` is the Gateway ARN.

```cedar
permit(principal, action == AgentCore::Action::"service-area___find_service_area", resource == AgentCore::Gateway::"<gw>");
permit(principal, action == AgentCore::Action::"service-area___get_wait_times",  resource == AgentCore::Gateway::"<gw>");
permit(principal, action == AgentCore::Action::"ranking___rank_candidates",      resource == AgentCore::Gateway::"<gw>");

permit(principal, action == AgentCore::Action::"routes-matrix___compute_route_matrix", resource == AgentCore::Gateway::"<gw>");

permit(principal, action == AgentCore::Action::"google-maps-mcp___search_places", resource == AgentCore::Gateway::"<gw>")
when {
  !(context.input has includeExtendedDetails && context.input.includeExtendedDetails == true)
}
unless {
  context.input has pageSize && context.input.pageSize > 5
};
```

What the policy service accepts, found while deploying on 2026-12-06:
- **Route matrix.** Policy types a JSON-schema `enum` field as a generated entity type (`AgentCore::ID_<hash>_<gateway>..._Input_travelMode`), so `travelMode == "DRIVE"` is rejected as a type error. The type name is only known after the Gateway exists. `travelMode` and `routingPreference` are single-value enums in the OpenAPI schema, so the permit has no condition and the schema limits the values. Cedar has no `size()` method, so `maxItems: 10` in the schema enforces the destination limit. Task 8.1 confirms that a `WALK` call is denied.
- **search_places.** The Maps MCP server uses camelCase inputs (`includeExtendedDetails`, `pageSize`). The validator rejects the `!(has f) || f <= 5` form, so the page-size limit is an `unless` with a positive `has` guard.
- **Unconditional permits** are reported as "Overly Permissive", which is their intent, so they are created with `validationMode: IGNORE_ALL_FINDINGS`. The `search_places` policy keeps full validation.
- **Policies are created after every Gateway target is ready**, because validation needs the targets' tool lists.

The MCP server's `compute_routes`, `search_along_route`, `lookup_weather`, and `resolve_*` tools have no `permit`, so they are denied. Each denial is recorded in the trace and in the decision record.

### 6. Lambda `ed-wait-times` (Node.js 26, arm64, 512 MB, 10 s timeout)

**Tool `find_service_area`.**
- **Input:** `{ lat, lng }`.
- **Processing:** reads the Service_Area_Registry from S3, caching it in memory for 5 minutes. It runs point-in-polygon (`@turf/boolean-point-in-polygon`) against every Service_Area boundary. It finds the country with the bundled Natural Earth 1:50m country boundaries.
- **Output:** `{ serviceAreas: [{ id, name, emergencyNumber }], countryCode, emergencyNumber, emergencyNumberIsFallback, unitSystem }`.
  - Inside a Service_Area, `emergencyNumber` is that area's number.
  - Outside every Service_Area, it is the country's number from the bundled table `emergency-numbers.json`.
  - With no match, it is `112` with `emergencyNumberIsFallback: true` (Requirements 10.2 to 10.4).
  - With more than one Service_Area, all of them are returned (Requirement 4.4).

**Tool `get_wait_times`.**
- **Input:** `{ serviceAreaIds: string[], lat, lng }`.
- **Processing, per Wait_Time_Source of each Service_Area:**
  1. Read the cache item `cache#<sourceId>`.
  2. If it is younger than Cache_TTL, use it (Requirement 5.2).
  3. Otherwise take a lease. A conditional `UpdateItem` sets `refreshing_until = now + 15 s` only if it is absent or expired, so at most one fetch runs per source per TTL (Requirement 5.9). With the lease, fetch the source with `User-Agent: ED-Finder/1.0 (+https://<domain>/about)` and a 4 s timeout. Parse, format, and replace the cache item (Requirement 5.1).
  4. If the fetch or parse fails, keep the old cache item, log `{ sourceId, errorType }`, and emit `WaitTimeSourceFailure` with dimension `SourceId` (Requirements 6.3, 6.5).
- **Candidates:** merge the records from every source. Mark records whose `publishedAt` is older than Stale_Threshold as `stale` (Requirement 6.2). Select Candidate_EDs within Candidate_Radius by haversine distance, sorted by distance and capped at Max_Candidates (Requirement 7.1).
- **Output:** `{ candidates: WaitTimeCandidate[], sources: [{ sourceId, agency, status: "fresh" | "cached" | "unavailable", lastUpdated }] }`.
  - With no candidates, output `candidates: []`, which sends the agent to global mode (Requirement 7.6).
  - When every source failed with no cache, output `sources[].status = "unavailable"`, which sends the agent to global mode with a notice (Requirement 6.4).

**Wait_Time_Parser interface.** One module per source in `parsers/<sourceId>.ts`:

```ts
interface WaitTimeParser {
  sourceId: string;
  parse(body: string, fetchedAt: Date): ParseResult;
}
type ParseResult =
  | { ok: true; records: WaitTimeRecord[] }
  | { ok: false; error: { sourceId: string; message: string } };   // Requirement 5.4
```

- A missing wait time for one ED produces a record with `waitMinutes: null`, and parsing continues (Requirement 5.5).
- Parsers convert every duration to whole minutes, rounding up. Hours and minutes text such as "1 hr 25 min" becomes 85.
- Parsers convert every timestamp to ISO 8601 with an offset, using the source's documented time zone (Requirement 5.8).

**Wait_Time_Formatter.** `serialize(records): string` and `deserialize(text): WaitTimeRecord[]`. The format is versioned JSON, `{ "v": 1, "records": [...] }`, with fields in a fixed order. `deserialize` validates with `zod` and rejects unknown versions.

**Source survey (5 December 2026).**

| Source | Status | Format | What it publishes |
|---|---|---|---|
| **WA: WA Health "Emergency department live activity"**, `https://www.health.wa.gov.au/reports-and-publications/emergency-department-activity/data?report=ed_activity_now` | **Ready, first release** | Server-rendered HTML table `table.rg-table`. Rows have a hospital name cell, then `td[data-title="T4 ave wait mins"]`, `td[data-title="in ED waiting"]`, `td[data-title="Total in ED"]`. One page timestamp in `.ph-head3`: "Preview of Emergency Department (ED) figures at Saturday, 05 December 2026 09:05 PM" in Perth time (`Australia/Perth`, UTC+8, no daylight saving) | **Triage category 4 average waiting time** in minutes, for 10 Perth metropolitan public EDs. No robots.txt (404) |
| **QLD: Queensland Health "Queensland Open Hospitals"**, `https://openhospitals.health.qld.gov.au/facility/<slug>` | **Live, added 6 December 2026** | One server-rendered Next.js page per facility. The facility is an object in the page data: `name`, `address`, `data_update_time` ("Last Updated: 6 December 2026 4:45:10 PM", Brisbane time, UTC+10, no daylight saving), `wait_time_all_patients` ("17 minutes" or "-"), `currently_closed`, `live_data_availability`, `mic`, `slug`. Updated every 15 to 30 minutes | **Median time from triage to the start of treatment, all patients**, for 31 public EDs. 9 further facilities with `mic: 1` are minor injury and illness clinics and are not in the registry |
| NSW: NSW Health ED waiting times, `https://www.emergencywait.health.nsw.gov.au/` | Not used (checked 6 December 2026) | Live page | Counts of patients waiting, not minutes |
| SA, Tasmania | Not used (checked 6 December 2026) | Return HTTP 403 to the identified ED Finder user agent (bot protection). Tasmania also publishes bands only | Would need the agency's permission |
| Victoria, ACT, NT | Not used (checked 6 December 2026) | No live public wait data | None |

Before production, the operator confirms that each source's terms of use allow automated access at one fetch per Cache_TTL, and that the attribution is correct. For Queensland Open Hospitals the licence could not be confirmed (the site says "© The State of Queensland (Queensland Health)"); the operator chose to go ahead and attributes Queensland Health.

**Queensland parser (`parsers/qld-open-hospitals.ts`):**
- The registry `url` contains `{key}`, so `ed-wait-times` fetches one page per ED `sourceKey` (the facility slug), 8 at a time, within a 6 s budget. It passes the parser `{"pages": {slug: html}}`. The refresh fails, and the cache is used, if fewer than half the pages arrive.
- For each ED, the parser finds the flat object ending in `"slug":"<slug>"` (escaped inside a JavaScript string), decodes it, and reads it. `mic: 1` objects are skipped and logged.
- `waitMinutes` = the parsed `wait_time_all_patients`, or `null` for "-", a closed ED, or no live data. `publishedAt` = `data_update_time` with `+10:00`.
- `waitBasis: "median_all_patients"`. Cache_TTL 900 s.
- The Service_Area boundary is the Natural Earth (public domain) 10m Queensland outline, buffered 0.15° for coastal and island addresses, minus NSW, NT and SA, with 1.5 km of tolerance on the land border west of 153.3°E (Natural Earth puts the border about 1 km south of Goondiwindi). The Tweed Heads and Coolangatta border stays exact.

**WA parser (`parsers/wa-health-ed-live.ts`):**
- Parses with `cheerio`. Finds `.ph-head3` and reads the timestamp with the pattern `/figures at \w+, (\d{2} \w+ \d{4} \d{2}:\d{2} [AP]M)/`, in the `Australia/Perth` zone, converted to ISO 8601 with `+08:00`.
- For each `table.rg-table tbody tr`:
  - name = the first `td` text, trimmed. It is mapped to `edId` through the registry's `sourceKeys["wa-health-ed-live"]`. Unknown names are logged and skipped.
  - `waitMinutes` = the integer in `td[data-title="T4 ave wait mins"]`, or `null` if it is empty or not a number.
- A missing timestamp, missing table, or zero parsed rows returns `ok: false` (Requirement 5.4).
- `waitBasis: "triage4_average"` is set on every WA record. The default Cache_TTL for this source is 300 s.

**Wait basis.** Sources publish different measures. Each record carries `waitBasis`: `"triage4_average"` for WA, labelled "Average wait for less urgent (category 4) patients", and `"median_all_patients"` for Queensland, labelled "Median wait to start treatment, all patients". The Recommendation_Reason names the measure ("a published average wait of ... for less urgent (category 4) patients" or "a published median wait of ... to start treatment"), never "your wait". Requirement 7.8 still holds, because the published figure is stated.

**Specialist EDs.** The registry marks EDs that serve specific groups with `restriction: "children" | "women"`. In WA these are Perth Children's Hospital (`children`) and King Edward Memorial Hospital For Women (`women`). In Queensland it is Queensland Children's Hospital (`children`). `ed-rank` never recommends a restricted ED. Restricted EDs are listed after the others with the label "Children's hospital" or "Women's and maternity emergencies". On each card, a link to the government's own page tells the User to go there if it applies to them.

### 7. Lambda `ed-rank` (Node.js 26, arm64, 256 MB, 3 s timeout)

**Tool `rank_candidates`.**
- **Input:** `{ mode, candidates: [{ edId, name, address, lat, lng, waitMinutes|null, waitPublishedAt|null, stale, travelSeconds|null, distanceMeters|null, straightLineMeters, source }] }`.
- **Output:** `{ recommendedEdId, ordered: CandidateView[], basis, templateReason }`.

**Rules:**
0. A candidate with `restriction` other than `"none"` is never recommended. It is placed after all unrestricted candidates in display order.
1. A candidate is **eligible** when it is unrestricted, its wait time is present and not stale, and its travel time is present.
2. `travelMinutes = ceil(travelSeconds / 60)`. `totalMinutes = waitMinutes + travelMinutes` for eligible candidates.
3. **Service_Area mode with at least 1 eligible candidate** (`basis: "total_time"`). Sort eligible candidates by `(totalMinutes, travelMinutes, edId)` ascending. The first is recommended. Ineligible candidates follow, sorted by `(travelMinutes, edId)`, with nulls last (Requirements 7.3, 7.4, 7.9).
4. **Service_Area mode with no eligible candidate** (`basis: "travel_time_no_waits"`). Sort by `(travelMinutes, edId)`. The reason states that wait times were not used (Requirement 7.5).
5. **Global mode** (`basis: "travel_time"`). Sort by `(travelMinutes, edId)` (Requirements 8.3, 8.5).
6. **Quota-limited mode** (`basis: "wait_and_distance"`). Sort candidates with a non-stale wait by `(waitMinutes, straightLineMeters, edId)`, then the rest by `straightLineMeters`. Add the notice "travel_times_unavailable" (Requirement 14.5).
7. Every `CandidateView` with `waitMinutes: null` or a stale wait shows "Wait time not available" (Requirement 6.6).

`templateReason` is a fixed sentence for each basis. For example: "{name} is likely the quickest: about {wait} min wait plus {travel} min drive, {total} min in total." The Search API uses it when the model's reason fails its check.

When `mapsAvailable` is false, the agent skips `search_places` and `compute_route_matrix` and calls `rank_candidates` with `mode: "quota_limited"`. In global mode with Maps unavailable, no candidates exist, so the Search API returns `no_ed_found` with a notice that travel information is temporarily unavailable.

### 8. Observability and the decision record

**Tracing (Requirement 17).**
- CloudWatch Transaction Search is turned on in ap-southeast-2. Spans go to `aws/spans`, with the default 1% trace-summary indexing.
- The `aws/spans` log group and the harness log group are encrypted with the KMS key `alias/ed-finder-traces`, with 30-day retention.
- **Route span (changed 2026-12-06).** The Search API sends its own span as one X-Ray segment through `PutTraceSegments` after the response (`lib/search/trace.ts`), with one subsegment per tool call. Amplify Gen 3 documents no OpenTelemetry hook for app server code, so an ADOT SDK could not be started or flushed reliably there. The trace id is W3C-valid with the epoch seconds in its first 8 hex digits, which X-Ray requires. The segment's annotations hold `search_reference`, `mode` and `outcome`, and no location.
- **Gateway spans.** Trace delivery is enabled on `ed-finder-gateway` (`AWS::Logs::DeliverySource` `TRACES` to an `XRAY` destination). Application logs are not delivered, because they carry request and response bodies with the User_Location.
- **One trace per search.** Every Gateway call carries `traceparent` with the route segment's id as parent, so Gateway, Policy and Lambda spans join the route span.
- Investigation query in Logs Insights on `aws/spans`: `filter traceId = "<traceId from the decision record>"`.

**Decision record.** The Search API writes one JSON line per search to the log group `/ed-finder/decisions` (1-year retention, KMS encrypted):

```json
{
  "v": 2, "searchReference": "…", "at": "2026-12-05T10:15:02Z", "traceId": "…",
  "pipelineVersion": "pipeline-2026-12-06", "mode": "service_area", "basis": "total_time",
  "serviceAreaIds": ["…"], "sources": [{ "sourceId": "…", "status": "fresh", "lastUpdated": "…" }],
  "candidates": [{ "edId": "…", "waitMinutes": 35, "stale": false, "travelMinutes": 12, "totalMinutes": 47 }],
  "ranking": ["edA", "edB", "edC"], "recommendedEdId": "edA",
  "reason": "…", "reasonSource": "template",
  "policyDenials": [], "mapsCalls": 1, "latencyMs": 3120, "outcome": "ok"
}
```

The record has no coordinates, Manual_Location_Entry text, IP address, or `clientKey`. A schema test enforces this (Requirement 13.3, 17.4).

**Metrics.** Namespace `ED-Finder`, emitted with Embedded Metric Format:

| Metric | Emitted by | Requirement |
|---|---|---|
| `SearchRequests` (dimension `Mode`) | Search API | 15.4 |
| `MapsCalls` | Search API | 15.4, 15.5 |
| `RateLimitRejections` | Search API | 15.4 |
| `WaitTimeSourceFailure` (dimension `SourceId`) | `ed-wait-times` | 6.5, 15.4 |
| `ReasonFallback` | Search API | Quality signal |
| `SearchLatency` | Search API | 12.3 |

**Alarms** (all notify SNS `ed-finder-alerts`, with an email subscription to the operator):

| Alarm | Rule |
|---|---|
| `ed-finder-maps-quota-80` | `SUM(MapsCalls)` over a 1-day period ≥ 0.8 × `dailyQuota` |
| `ed-finder-source-failure-<sourceId>` | `WaitTimeSourceFailure` ≥ 3 in 15 minutes |
| `ed-finder-latency-p95` | p95 `SearchLatency` > 5000 ms for 3 of 5 five-minute periods |
| AWS Budgets `ed-finder-monthly` | Forecast monthly cost > the configured threshold |

## Data Models

### DynamoDB table `ed-finder-state`

On-demand capacity, with a `pk` string key and no sort key. TTL is on the attribute `ttl`.

| Item | `pk` | Attributes | TTL |
|---|---|---|---|
| Rate-limit window | `rate#<clientKey>#<windowIndex>` | `n` (number) | Window end + 10 min |
| Daily Maps counter | `quota#YYYY-MM-DD` | `count` (number) | Day end + 2 days |
| Wait-time cache | `cache#<sourceId>` | `payload` (Wait_Time_Formatter output), `fetchedAt`, `refreshing_until` | none. The item is replaced on refresh and kept as a fallback |

**Leading-key permissions.**
- `ed-finder-app-role` may only touch items starting `rate#` or `quota#`.
- The `ed-wait-times` role may only touch `cache#` items.

### Service_Area_Registry (`s3://ed-finder-config-<account>/registry/v1.json`)

```ts
type ServiceAreaRegistry = {
  v: 1;
  defaults: { cacheTtlSeconds: 300; staleThresholdSeconds: 3600; candidateRadiusMeters: 50000; maxCandidates: 10 };
  serviceAreas: {
    id: string;                    // e.g. "au-nsw"
    name: string;
    countryCode: "AU";
    emergencyNumber: string;       // "000"
    boundary: GeoJSON.MultiPolygon;
    candidateRadiusMeters?: number;
    sources: {
      sourceId: string;
      agency: string;              // shown to the User as the source label
      url: string;
      parser: string;              // module name in parsers/
      cacheTtlSeconds?: number;
      staleThresholdSeconds?: number;
      timeZone: string;            // IANA, e.g. "Australia/Sydney"
    }[];
    eds: {
      edId: string; name: string; address: string; lat: number; lng: number;
      restriction: "none" | "children" | "women";
      sourceKeys: Record<string, string>;   // source's hospital name or id -> edId
    }[];
  }[];
};
```

ED coordinates come from government data and the registry, never from Google (Google caching terms). The `sourceKeys` field maps each source's own ED identifier to `edId`. Adding a Service_Area means adding a registry entry and a parser module, with no change to `ed-rank` (Requirement 4.5). The registry is validated against this schema in CI before upload.

### WaitTimeRecord

```ts
type WaitTimeRecord = {
  edId: string; name: string; address: string; lat: number; lng: number;
  waitMinutes: number | null;      // whole minutes, null = unavailable
  waitBasis: "triage4_average" | "median_all_patients";  // WA | Queensland; extended as sources are added
  restriction: "none" | "children" | "women";
  publishedAt: string;             // ISO 8601 with UTC offset
  sourceId: string;
};
```

### IAM roles

| Role | Grants |
|---|---|
| `ed-finder-app-role` (Amplify environment role, `full` mode) | `bedrock-agentcore:InvokeGateway` on `ed-finder-gateway` only. `dynamodb:UpdateItem` and `dynamodb:GetItem` on the table, with `dynamodb:LeadingKeys` limited to `rate#*` and `quota#*`. `geo-places:Geocode` on `arn:aws:geo-places:ap-southeast-2::provider/default`. `logs:PutLogEvents` and `logs:CreateLogStream` on `/ed-finder/decisions`. `kms:GenerateDataKey` on the trace key through `kms:ViaService` = `logs.ap-southeast-2.amazonaws.com`. `cloudwatch:PutMetricData` with the condition `cloudwatch:namespace = ED-Finder`. X-Ray `PutTraceSegments` and `PutSpans` for ADOT. The Amplify log actions |
| `ed-finder-harness-role` | See section 3 |
| `ed-finder-gateway-role` | `lambda:InvokeFunction` on `ed-wait-times` and `ed-rank`. AgentCore Identity read for `google-maps-platform-key` only |
| `ed-wait-times-role` | `s3:GetObject` on `registry/*`. DynamoDB on `cache#*` only. Logs, X-Ray |
| `ed-rank-role` | Logs, X-Ray only |
| `ed-finder-auditor` (IAM Identity Center permission set, MFA) | Logs Insights read on `aws/spans`, the harness log group, and `/ed-finder/decisions`. `kms:Decrypt` on the trace key. X-Ray read |

Each Lambda resource policy allows invocation only by the Gateway role, with `aws:SourceAccount` and `aws:SourceArn` conditions.

### Deployment layout

```
ed-finder/
  amplify.jsonc                 Amplify Gen 3 app (Next.js), environments preview + production
  app/                          Next.js pages, /api/search route
  lib/                          shared pure logic: validation, directions, ranking types, formatter
  infra/                        CDK app: stack ed-finder-backend
  functions/wait-times/         ed-wait-times Lambda + parsers/
  functions/rank/               ed-rank Lambda
  config/registry/v1.json       Service_Area_Registry source
  scripts/create-maps-key.sh    creates the AgentCore Identity API key provider from $GOOGLE_MAPS_API_KEY
```

Deployment order (as done 2026-12-06):
1. Create the Maps key provider with the script, then `cdk deploy ed-finder-backend ed-finder-tracing`. The backend outputs `GatewayUrl`.
2. `aws amplifygen3 create --name ed-finder --role-permissions-mode full`, then `aws amplifygen3 env edit --env <env> --role-arn <ed-finder-app-role-env>` for `preview` and `production`.
3. Variables per environment: `ED_FINDER_GATEWAY_URL`, `ED_FINDER_ALLOWED_ORIGINS` (the environment's URL), and the secret `ED_FINDER_RATE_LIMIT_SALT` (random, piped on stdin). Optional: `ED_FINDER_DAILY_MAPS_QUOTA` (default 500).
4. `aws amplifygen3 deploy` to `preview`. `.amplifyignore` keeps `infra/` out of the upload.
5. Deploy `production` after your approval.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system: a formal statement about what the system should do. Properties are the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Each property is tested with `fast-check` (minimum 100 runs) against the pure functions in `lib/` and the Lambda handlers with stubbed I/O.

### Property 1: Wait_Time_Record round trip

*For any* list of valid WaitTimeRecords, `deserialize(serialize(records))` equals `records`.

**Validates: Requirements 5.6, 5.7**

### Property 2: Parser normalization

*For any* source document that a parser accepts, every produced record has `waitMinutes` that is null or a non-negative integer, and `publishedAt` that is a valid ISO 8601 timestamp with an explicit offset. For a generated duration of `h` hours and `m` minutes, the record holds `60h + m`.

**Validates: Requirements 5.8**

### Property 3: Parser completeness with missing values

*For any* valid source document with `n` EDs, any subset of which have no wait time, the parser returns exactly `n` records. EDs without a wait time have `waitMinutes: null`, and all other records match their input.

**Validates: Requirements 5.3, 5.5**

### Property 4: Parser rejects malformed content

*For any* input that does not match a source's documented format, the parser returns `ok: false` with an error whose `sourceId` equals the parser's source.

**Validates: Requirements 5.4**

### Property 5: Cache refresh rule

*For any* cache state (missing, or with any age) and any Cache_TTL, `get_wait_times` fetches the source if and only if the entry is missing or older than Cache_TTL. With concurrent invocations at the same moment, at most one fetch runs per source.

**Validates: Requirements 5.1, 5.2, 5.9, 15.3**

### Property 6: Stale records are not used for waits

*For any* record and Stale_Threshold, the record is marked stale if and only if `now - publishedAt > Stale_Threshold`. A stale record never contributes a wait time to a Total_Time_Estimate.

**Validates: Requirements 6.2, 6.6**

### Property 7: Candidate selection

*For any* User_Location, set of EDs, Candidate_Radius, and Max_Candidates, the selected candidates are exactly the EDs within the radius, sorted by non-decreasing straight-line distance and truncated to Max_Candidates.

**Validates: Requirements 7.1**

### Property 8: Recommendation is optimal

*For any* Service_Area candidate set with at least one eligible candidate, the recommended ED is eligible. Its Total_Time_Estimate is less than or equal to that of every other eligible candidate. Among candidates with an equal Total_Time_Estimate, it has the lowest Travel_Time.

**Validates: Requirements 7.3, 7.4, 7.7**

### Property 9: Fallback rankings

*For any* candidate set, the recommended ED has the minimum Travel_Time among candidates with a Travel_Time when either of these holds:
- the mode is Service_Area and no candidate is eligible, or
- the mode is global.

In quota-limited mode it has the minimum wait time among candidates with a non-stale wait, with ties broken by straight-line distance.

**Validates: Requirements 7.5, 8.3, 14.5**

### Property 10: Display order

*For any* ranking output, `[recommended, ...others]` is a permutation of the input candidates. In Service_Area mode, eligible candidates come first in non-decreasing Total_Time_Estimate, followed by ineligible candidates in non-decreasing Travel_Time. In global mode the order is non-decreasing Travel_Time.

**Validates: Requirements 7.9, 8.5, 8.6**

### Property 11: Service_Area resolution

*For any* registry and point, `find_service_area` returns exactly the Service_Areas whose boundary contains the point. The emergency number follows this order:
1. The first matched area's number, when the point is inside an area.
2. Otherwise, the country's configured number.
3. Otherwise, `112` with `emergencyNumberIsFallback: true`.

**Validates: Requirements 4.1, 4.4, 10.2, 10.3, 10.4**

### Property 12: Input validation

*For any* request body, the Search API accepts it if and only if it is `coords` with latitude in [-90, 90] and longitude in [-180, 180], or `text` with 1 to 100 characters after trimming. It rejects everything else with HTTP 400.

**Validates: Requirements 3.4, 14.6**

### Property 13: Rate limit

*For any* sequence of request timestamps from one client, the limiter accepts at most 10 requests in each 10-minute window and rejects the rest with HTTP 429. Requests from other clients are not affected.

**Validates: Requirements 14.3**

### Property 14: Directions links

*For any* ED (any name, including characters that need URL encoding, and any valid coordinates) and any platform:
- `buildDirectionsUrl` returns a URL of the platform's scheme whose destination decodes to the ED's latitude and longitude.
- For iOS and Android, the URL also decodes to the ED's name.

**Validates: Requirements 9.2, 9.3, 9.4, 9.6**

### Property 15: Response built from tool results

*For any* harness event stream that contains a `rank_candidates` result, the Search API response's recommended ED equals that result's `recommendedEdId`, whatever the model's final text says. A reason that does not contain the recommended ED's name and figures is replaced with `templateReason`.

**Validates: Requirements 7.7, 7.8, 8.4, 16.4**

### Property 16: Decision record privacy and consistency

*For any* search, the decision record contains no field holding the User_Location, Manual_Location_Entry text, IP address, or client key. Its `recommendedEdId` equals `ranking[0]`.

**Validates: Requirements 13.2, 13.3, 17.4, 17.8**

### Property 17: Attribution taken from tool results

*For any* `search_places` result with attribution entries, the response's `attribution.places` equals exactly those entries, in order, and contains no entries from any other source.

**Validates: Requirements 16.2, 16.4**

### Property 18: Restricted EDs are never recommended

*For any* candidate set in any mode, the recommended ED has `restriction: "none"`. Every restricted candidate appears after every unrestricted candidate in display order. If every candidate is restricted, the response is `no_ed_found` with the restricted EDs listed.

**Validates: Requirements 7.10, 7.11**

### Property 19: WA parser

*For any* generated WA live-activity page with `n` hospital rows and a valid "figures at" timestamp:
- the parser returns `n` records, each with `waitBasis: "triage4_average"`;
- every record has a `publishedAt` with offset `+08:00` that equals the page timestamp;
- each row with a non-numeric wait cell has `waitMinutes: null`.

A page without the timestamp or table returns `ok: false`.

**Validates: Requirements 4.6, 5.3, 5.4, 5.5, 5.8, 7.12**

## Error Handling

| Condition | Detected by | Behaviour | User sees |
|---|---|---|---|
| Location denied, unsupported, or 10 s timeout | Web_Client | Show Manual_Location_Entry | "Type your suburb, town or postcode." |
| Invalid input | Search API | HTTP 400 | Accepted format hint |
| Wrong origin | Search API | HTTP 403 | Generic error |
| Rate limit exceeded | Search API | HTTP 429, `Retry-After` | "Please wait a few minutes." Call button primary |
| Geocoder no match / several matches | Search API | `not_found` / `choose` | Spelling hint / list of up to 5 |
| Wait_Time_Source fetch or parse fails, cache exists | `ed-wait-times` | Use cache, apply Stale_Threshold, metric + log | Last-updated time; stale waits show "Wait time not available" |
| Source fails, no cache | `ed-wait-times` | `status: unavailable`, agent uses global mode | Notice "Official wait times are unavailable right now" |
| No ED within Candidate_Radius | `ed-wait-times` | Empty candidates, agent uses global mode | Global-mode result |
| Route matrix fails or an element has no route | Gateway / agent | Candidate gets `travelMinutes: null`. If no candidate has travel time, `ed-rank` ranks by wait then straight-line distance | Notice "Travel times are unavailable" |
| `search_places` returns nothing | Agent | `rank_candidates` with an empty list | `no_ed_found`, call button primary |
| Daily Maps quota reached | Search API | `mapsAvailable: false`, Google tools removed from `allowedTools` | Service_Area mode ranked by wait and distance, with a notice. Global mode returns `no_ed_found` |
| Policy denies a tool call | Gateway | Error to agent, denial recorded | Normally nothing. The agent continues with allowed tools |
| Model reply not valid JSON or reason fails the check | Search API | Use `templateReason`, metric `ReasonFallback` | Template sentence |
| No `rank_candidates` result in the stream (agent error, iteration limit, 12 s budget) | Search API | HTTP 503, log `{ searchReference, stopReason }` | "Something went wrong. Try again or call {number}." |
| Client waits 15 s | Web_Client | Abort the request | "This is taking longer than expected" + retry |

All errors are logged with the Search_Reference and an error type, never with coordinates or query text.

## Testing Strategy

**Unit tests (Vitest).** These cover:
- Validation, directions URLs, ranking rules, the formatter, and the reason check.
- Emergency-number and unit-system selection.
- Attribution rendering. A snapshot asserts `translate="no"` and the CSS class.
- The rate-limit key and window calculation.

**Property-based tests (fast-check, at least 100 runs each).** Properties 1 to 17 above.
- Generators produce EDs with random coordinates and names that include Unicode and reserved URL characters.
- Wait times are null, zero, or large values. Published times are around the Stale_Threshold edge. Candidate sets include ties.

**Parser contract tests.** Each Wait_Time_Parser has recorded fixtures of its real source: current format, missing values, and a malformed variant. A scheduled CI job fetches each live source once a day and runs the parser, so a format change is found before users are affected.

**Integration tests (deployed `preview` environment).**
- A Service_Area search at a fixed coordinate. It asserts `mode: "service_area"`, a recommendation consistent with the returned figures, and a decision record written.
- A global search at a fixed coordinate outside Australia. It asserts up to 5 EDs, `attribution.places` not empty, and the `routesApi` attribution flag.
- Quota reached (the test sets `dailyQuota` to 0 in `preview`). It asserts `quota_limited` and that no Google calls are made.
- A Policy test: invoke the Gateway directly with `search_along_route` and with `include_extended_details: true`. It asserts both are denied.
- Tracing: after a search, a Logs Insights query on `aws/spans` by Search_Reference finds the harness, Gateway, and Lambda spans in one trace.
- Rate limit: 11 requests in a row get a 429 on the 11th.
- CORS: a request with a foreign `Origin` gets 403.

**Front-end tests (Playwright, iPhone SE and Pixel 5 viewports).**
- The 320 px layout has no horizontal scroll.
- The 2-tap path works with mocked geolocation.
- Denied geolocation shows manual entry.
- The 15 s timeout message appears.
- The Emergency_Call_Button is visible without scrolling on every screen.
- No cookies or storage are written.
- The CSP header is present.
- `axe-core` finds no WCAG 2.2 AA violations, and touch targets are at least 24 × 24 CSS px.

**Performance checks.**
- A Lighthouse CI budget: start screen under 200 KB compressed, and Largest Contentful Paint under 2 s on the "Slow 4G" profile.
- A k6 load test of 20 concurrent searches against `preview` checks p95 latency under 5 s (Requirement 12.3).

**Explainability check.** For 20 sampled `preview` searches, an auditor-role script fetches the decision record and the trace by Search_Reference. It checks that the recorded ranking matches the `rank_candidates` span output.
