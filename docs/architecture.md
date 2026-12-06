# ED_Finder Architecture

This document describes the deployed architecture (updated 2026-12-06). Every AWS resource is in ap-southeast-2 (Sydney). The app is live at `https://edrouter.johntechnologist.com` (production) and `https://ed-finder.amplify.app`.

**Changed 2026-12-06: fixed pipeline instead of an agent loop.** The first design had an AgentCore harness agent call the tools. A live run took 17.4 s inside the harness, against the 5 s p95 in Requirement 12.3. `/api/search` now calls the AgentCore Gateway tools itself in a fixed order, so AgentCore Policy and the Google key handling are unchanged. Measured: 0.9 s warm to 4.5 s cold. No model is on the search path. The harness `ed_finder_agent`, the `ranking` Gateway target and the `ed-rank` Lambda are still deployed but are not called. See `design.md`, Overview.

Other diagrams: `architecture.drawio`, `architecture-v2-aws-icons.drawio` (AWS icons), and `architecture.png` (rendered from `architecture.drawio`), all in this `docs/` folder. The spec (requirements, design, tasks) is in `.kiro/specs/emergency-department-finder/`.

## Component diagram

```mermaid
flowchart LR
    subgraph Device["User's phone"]
        Browser["Mobile browser<br/>Web_Client (Next.js page)<br/>Geolocation API"]
        MapsApp["Default maps app<br/>Apple Maps / geo: intent / Google Maps web"]
    end

    subgraph Amplify["AWS Amplify Gen 3 app: ed-finder (ap-southeast-2)"]
        Edge["Amplify edge<br/>HTTPS, managed certificate<br/>edrouter.johntechnologist.com (Route 53)<br/>managed firewall (AWS WAF rules)"]
        Pages["Pages rendered per request<br/>nonce CSP (proxy.ts)<br/>start page 180 KB compressed"]
        Api["Server route POST /api/search<br/>validate, CORS, rate limit, daily quota,<br/>geocode, fixed tool pipeline, rank,<br/>template reason, decision record, route span"]
        Role["IAM roles: ed-finder-app-role-preview / -production<br/>InvokeGateway on ed-finder-gateway only"]
    end

    subgraph Data["Shared state"]
        DDB[("DynamoDB: ed-finder-state<br/>rate-limit counters (hashed client IP, TTL)<br/>daily Maps call counter<br/>Wait_Time_Cache per source")]
        Registry[("S3: ed-finder-config<br/>Service_Area_Registry JSON")]
        Location["Amazon Location Service<br/>Places Geocode (typed places only)"]
    end

    subgraph AgentCore["Amazon Bedrock AgentCore (ap-southeast-2)"]
        Gateway["AgentCore Gateway: ed-finder-gateway<br/>MCP endpoint, IAM inbound"]
        Policy["AgentCore Policy (Cedar), ENFORCE<br/>permits 5 tools, denies the rest<br/>search_places: no Pro details, pageSize 5 or less"]
        Identity["AgentCore Identity<br/>API key provider: google-maps-platform-key"]
        Harness["AgentCore harness ed_finder_agent<br/>deployed, NOT on the search path"]
    end

    subgraph Tools["Gateway targets"]
        WaitFn["Lambda target service-area: ed-wait-times<br/>find_service_area, get_wait_times"]
        MatrixT["OpenAPI target routes-matrix<br/>compute_route_matrix<br/>DRIVE, TRAFFIC_AWARE, fixed field mask"]
        McpT["MCP server target google-maps-mcp<br/>search_places"]
        RankT["Lambda target ranking: ed-rank<br/>deployed, not called"]
    end

    subgraph External["External services"]
        Gov["Government ED wait-time pages<br/>(WA Health, Queensland Health)"]
        GMaps["Google Maps MCP server<br/>mapstools.googleapis.com"]
        Routes["Google Routes API<br/>computeRouteMatrix"]
    end

    subgraph Ops["Operations"]
        CW["CloudWatch<br/>logs, ED-Finder metrics, alarms"]
        Spans["aws/spans (Transaction Search)<br/>KMS key, 30-day retention"]
        Decisions["/ed-finder/decisions<br/>decision records, 1-year retention"]
        SNS["SNS: ed-finder-alerts"]
        Budget["AWS Budgets"]
    end

    Browser -- "1. HTTPS GET" --> Edge --> Pages
    Browser -- "2. POST lat/lng or place text" --> Edge --> Api
    Api --- Role
    Api <--> DDB
    Api -- "typed place only" --> Location
    Api -- "3. MCP tools/call (SigV4), fixed order, traceparent" --> Gateway
    Gateway --- Policy
    Identity -.-> Gateway
    Gateway --> WaitFn
    Gateway --> MatrixT
    Gateway --> McpT
    Gateway -.->|not called| RankT
    McpT -- "MCP + API key" --> GMaps
    MatrixT -- "HTTPS + X-Goog-Api-Key" --> Routes
    WaitFn <--> DDB
    WaitFn --> Registry
    WaitFn -- "at most once per Cache_TTL" --> Gov
    Api -- "4. recommendation JSON + attribution" --> Browser
    Browser -- "5. tap Get directions" --> MapsApp

    Api -. "route span (PutTraceSegments)" .-> Spans
    Gateway -. "Gateway, Policy, Identity spans" .-> Spans
    WaitFn -. "Lambda spans, logs" .-> CW
    Api -. "decision record, metrics" .-> Decisions
    CW -.-> SNS
    Budget -.-> SNS
```

## Request sequence

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant W as Web_Client
    participant A as /api/search (Amplify)
    participant D as DynamoDB
    participant LS as Amazon Location
    participant G as AgentCore Gateway + Policy
    participant L as ed-wait-times Lambda
    participant M as Google Maps MCP
    participant RM as Google Routes API

    U->>W: Tap "Find the best emergency department"
    W->>W: Geolocation API (10 s timeout, else manual entry)
    W->>A: POST {kind: coords, lat, lng} or {kind: text, query}
    A->>A: Check Origin and content type, validate body
    A->>D: Rate-limit counter for HMAC(cloudfront-viewer-address)
    alt More than 10 requests in 10 minutes
        A-->>W: HTTP 429 + Retry-After, call button is the primary action
    end
    opt Typed place
        A->>LS: Geocode (max 5 results, SingleUse)
        alt Several matches
            A-->>W: status choose, up to 5 places
        end
    end
    A->>D: Read today's Maps counter
    A->>G: find_service_area(lat, lng)
    G->>L: Lambda invoke
    L-->>A: Service_Areas, emergency number, unit system
    alt Inside a Service_Area
        A->>G: get_wait_times(service areas, lat, lng)
        G->>L: Lambda invoke
        L->>D: Read Wait_Time_Cache, refresh from the gov source if older than Cache_TTL
        L-->>A: Candidate_EDs within Candidate_Radius (max 10), source status
    else Global mode, quota allowing
        A->>G: search_places("hospital emergency department", near the user, pageSize 5)
        G->>M: MCP call with the API key from AgentCore Identity
        M-->>A: Up to 5 places with attribution
    end
    opt Quota allowing and candidates found
        A->>G: compute_route_matrix(1 origin, every Candidate_ED)
        G->>RM: One computeRouteMatrix call with the API key
        RM-->>A: Duration and distance per ED
    end
    A->>A: rankCandidates (lib/rank.ts), template Recommendation_Reason,<br/>attribution from search_places results only
    A-->>W: Recommendation, other EDs, attribution, Search_Reference
    A--)D: Add Google calls to today's counter (after the response)
    A--)A: Decision record, metrics, route span (after the response)
    U->>W: Tap "Get directions"
    W->>U: Open Apple Maps / geo: intent / Google Maps URL
```

## Component responsibilities

| Component | Responsibility | Requirements |
|---|---|---|
| Web_Client (`app/`) | Start screen, geolocation, manual entry, choose place, results, Google Maps attribution, directions deep links, emergency call bar, disclaimer, privacy page. No cookies, analytics, or browser storage. Nonce CSP from `proxy.ts`. | 1, 2, 3, 9, 10, 11, 12.1, 12.2, 13.4, 13.5, 13.7, 16 |
| `/api/search` (`app/api/search/`) | Origin and input checks, rate limit, geocoding, daily Maps quota, the fixed Gateway tool pipeline, ranking with `lib/rank.ts`, response and template reason, decision record, metrics, route span. | 3, 4, 7, 8, 12.3, 12.4, 13.1 to 13.3, 14.3 to 14.7, 15.4, 16.4, 17 |
| `ed-finder-app-role-<env>` | The only AWS permissions the Amplify app has. See "IAM role for the Amplify app". | 14.1, 15.7 |
| AgentCore Gateway + Policy + Identity | Single MCP endpoint for the tools. Policy (ENFORCE) permits `find_service_area`, `get_wait_times`, `search_places`, `compute_route_matrix` and `rank_candidates` and denies the rest. Identity holds the Google key. Trace delivery to X-Ray. | 14.1, 14.2, 17.2, 17.3 |
| `routes-matrix` OpenAPI target | `computeRouteMatrix` as one tool. Single-value enums fix `travelMode` to `DRIVE`, `routingPreference` to `TRAFFIC_AWARE` and the field mask; `maxItems: 10` limits destinations. The Gateway rejects other values. | 7.2, 8.2, 12.3 |
| `google-maps-mcp` MCP target | `search_places` for global mode. Policy denies `includeExtendedDetails` and `pageSize` over 5. | 8.1, 16.2 |
| `ed-wait-times` Lambda | Service_Area lookup, fetch and parse each Wait_Time_Source, shared cache with TTL, stale handling, failure metrics. | 4, 5, 6, 15.3 |
| Amazon Location Service | Geocodes Manual_Location_Entry, so the service-area check never runs on Google coordinates. | 3.1 to 3.3 |
| DynamoDB `ed-finder-state` | Rate-limit counters keyed by HMAC of the client IP, daily Maps counter, Wait_Time_Cache. No Google content. | 5.1, 5.2, 14.3, 14.5, 15.3 |
| S3 `ed-finder-config` | Service_Area_Registry, including ED names and coordinates from government data. | 4.5, 10.2, 10.3 |
| CloudWatch, SNS, Budgets | Metrics, 80% quota alarm, source-failure alarm, latency alarm, monthly budget alert. | 6.5, 15.4 to 15.6 |
| Transaction Search (`ed-finder-tracing` stack) | `aws/spans` with the trace KMS key and 30-day retention, 1% trace-summary indexing. | 17 |
| Decision record log group, `ed-finder-auditor` | Location-free record of each recommendation, and read-only access for investigations. | 17 |
| Harness `ed_finder_agent`, `ranking` target, `ed-rank` Lambda | Deployed, not on the search path, kept for now. | none |

## Google Maps attribution

| Source | What is shown | Rule |
|---|---|---|
| Routes API route matrix (all modes) | Travel_Time and distance for every Candidate_ED | The card that shows travel times carries the text `Google Maps` (Requirement 16.1 allows the text where the logo is not used). The official logo can replace it when the asset is added to `public/`. |
| Maps MCP `search_places` (global mode) | ED names | After the ED list, one link per place, using `attribution.title` as the text and `googleMapsLinks.placeUrl` as the target, under "Places from Google Maps". A place has no name field; the ED name is the attribution title without " - Google Maps", and no address is shown. |

Implementation rules:
- `/api/search` takes attribution only from `search_places` tool results, never from other text.
- The text `Google Maps` uses `translate="no"`, does not wrap, and uses Roboto or the system sans-serif at weight 400, 14 px, #5E5E5E on white (6.5:1).
- Google content sits in a bordered container; government wait-time data has its own source line with the agency and last-updated time.

## IAM role for the Amplify app

Each environment uses its own role, set with `aws amplifygen3 env edit --role-arn`, in `full` role-permissions mode (approved 2026-12-06). The trust policy allows `amplifygen3.amazonaws.com` for `app/ed-finder/environment/<env>` only.

| Statement | Actions | Resource |
|---|---|---|
| Gateway | `bedrock-agentcore:InvokeGateway` | `ed-finder-gateway` only |
| Counters | `dynamodb:UpdateItem`, `dynamodb:GetItem` | `ed-finder-state`, with `dynamodb:LeadingKeys` limited to `rate#*` and `quota#*` |
| Geocoding | `geo-places:Geocode` | `arn:aws:geo-places:ap-southeast-2::provider/default` |
| Decision records | `logs:CreateLogStream`, `logs:PutLogEvents` | `/ed-finder/decisions` |
| Metrics | `cloudwatch:PutMetricData` | `*`, with `cloudwatch:namespace` = `ED-Finder` |
| Tracing | `xray:PutTraceSegments`, `xray:PutTelemetryRecords` | `*` |
| Amplify | build and runtime log groups, cache revalidation | this app and environment only |

The role has no Bedrock model access, no harness access, and no access to the Google key. The IAM policy simulator confirms `InvokeGateway` on this Gateway is allowed and `InvokeHarness` and other gateways are denied.

## Tracing and explainability

**Correlation.** `/api/search` gives each search a Search_Reference (a UUID) and a trace id. The trace id is W3C-valid, with the epoch seconds in its first 8 hex digits so X-Ray accepts it. Every Gateway call carries `traceparent` with the route span as parent. The decision record stores the trace id.

**What one trace holds:**

| Span | Emitted by | What it answers |
|---|---|---|
| `POST /api` and one subsegment per tool call | `/api/search`, sent with X-Ray `PutTraceSegments` after the response | Mode, outcome, Search_Reference (annotations), and the time each tool took |
| `AgentCore.Gateway.InboundAuth`, `AuthorizeRequest`, `InvokeTool.<tool>`, `TargetInvocation` | Gateway trace delivery | Each tool call and its target |
| `AgentCore.Policy.AuthorizeAction` | Policy | The Cedar decision for each call |
| `AgentCore.Identity.GetResourceApiKey` | Identity | The Google key fetch |
| `ed-wait-times/...` | Lambda | Cache, source fetch, cold start |

**Storage and access.** Spans go to `aws/spans` through CloudWatch Transaction Search, encrypted with `alias/ed-finder-traces`, with 30-day retention. Gateway and Lambda spans contain the User_Location, which the user approved on 2026-12-06. Only `ed-finder-auditor` can read and decrypt them. Gateway application logs are not delivered, because they carry request and response bodies.

**Decision record.** One JSON line per search in `/ed-finder/decisions`, 1-year retention: Search_Reference, traceId, pipelineVersion, mode, ranking basis, Candidate_EDs with waits and travel times, source timestamps, ranking, recommended ED, reason, Policy denials, Maps calls and latency. No User_Location, query text, IP or client key.

**Investigation.** Start from the Search_Reference (shown on the results screen) to find the decision record. Within 30 days, query `aws/spans` by its `traceId` for the full trace.

## Design decisions

1. **Fixed pipeline, not an agent loop** (2026-12-06). The agent loop took 17 s; the pipeline takes 1 to 5 s. Ranking runs in-process with the same pure function the `ed-rank` Lambda uses, and the reason is a template that states the ranking's figures.
2. **One route matrix call per search** for every candidate's travel time.
3. **Cost.** AgentCore Gateway, the Identity secret, Routes elements and Places calls are billed per use. The daily quota (500 Google calls by default), the 80% alarm and the budget alert cap it.
4. **Rate limiting** in `/api/search` with DynamoDB counters, keyed on `cloudfront-viewer-address`, which CloudFront overwrites. The first `X-Forwarded-For` entry is client-controlled on Amplify and is not trusted.
5. **Google caching terms.** Travel times and place details are not cached. Only government data is cached. Service_Area ED coordinates come from the registry.
6. **Geocoding** (resolved). Typed places are geocoded with Amazon Location Service, so the point-in-polygon check never uses Google coordinates.
7. **Gateway capabilities** (resolved in task 8.1). The OpenAPI target sends the fixed `X-Goog-FieldMask` and the schema rejects other values. Policy reads `context.input`. Enum fields are typed entities in Cedar, so the route-matrix limits are enforced by the schema, not by a Cedar condition.
