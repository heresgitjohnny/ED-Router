# Implementation Plan: Emergency Department Finder

## Overview

Build ED_Finder in TypeScript: shared logic and parsers first, then the two Lambdas, then the CDK backend with AgentCore, then the Search API and Web_Client, then deploy to `preview` and `edrouter.johntechnologist.com`. Tasks marked `*` are optional test tasks.

## Tasks

- [x] 1. Set up the project and shared libraries
  - [x] 1.1 Scaffold the `ed-finder/` workspace
    - Create npm workspaces: `app` (Next.js 16, App Router, TypeScript), `functions/wait-times`, `functions/rank`, `infra` (CDK, TypeScript), `lib` (shared pure logic)
    - Add Vitest, fast-check, zod, ESLint, Prettier
    - _Requirements: 15.1_
  - [x] 1.2 Implement shared types and validation in `lib/`
    - `SearchRequest` and `SearchResponse` zod schemas, `WaitTimeRecord`, `CandidateView`, registry schema
    - _Requirements: 3.4, 14.6_
  - [x]* 1.3 Write property test for input validation
    - **Property 12: Input validation**
    - **Validates: Requirements 3.4, 14.6**

- [x] 2. Implement the Wait_Time_Formatter and WA parser
  - [x] 2.1 Implement `serialize` and `deserialize` (versioned JSON)
    - _Requirements: 5.6_
  - [x]* 2.2 Write property test for the formatter round trip
    - **Property 1: Wait_Time_Record round trip**
    - **Validates: Requirements 5.6, 5.7**
  - [x] 2.3 Implement `parsers/wa-health-ed-live.ts` with cheerio
    - Read the `.ph-head3` timestamp in `Australia/Perth`, rows from `table.rg-table`, and `td[data-title="T4 ave wait mins"]`
    - Set `waitBasis: "triage4_average"`. Map names through registry `sourceKeys`
    - Test against `test/fixtures/wa-health-ed-live-2026-12-05.html`
    - _Requirements: 4.6, 5.3, 5.4, 5.5, 5.8_
  - [x]* 2.4 Write property tests for the WA parser
    - **Property 19: WA parser**, **Property 2: Parser normalization**, **Property 3: Parser completeness**, **Property 4: Parser rejects malformed content**
    - **Validates: Requirements 4.6, 5.3, 5.4, 5.5, 5.8**

- [x] 3. Build the WA Service_Area_Registry
  - [x] 3.1 Write `config/registry/v1.json` with the WA Service_Area
    - WA boundary polygon, emergency number 000, the 10 EDs from the WA Health page, `restriction` set for Perth Children's Hospital (`children`) and King Edward Memorial Hospital For Women (`women`)
    - ED coordinates from Amazon Location `Geocode` with `IntendedUse: Storage`, checked by hand against each hospital's published address
    - _Requirements: 4.5, 4.6, 4.7, 10.2_
  - [ ] 3.2 Add registry schema validation to CI
    - _Requirements: 4.5_

- [x] 4. Implement the `ed-wait-times` Lambda
  - [x] 4.1 Implement `find_service_area`
    - Point-in-polygon against the registry, plus a country lookup from bundled Natural Earth boundaries
    - Choose the emergency number and unit system
    - _Requirements: 4.1, 4.4, 10.2, 10.3, 10.4, 11.5_
  - [x]* 4.2 Write property test for service-area resolution
    - **Property 11: Service_Area resolution**
    - **Validates: Requirements 4.1, 4.4, 10.2, 10.3, 10.4**
  - [x] 4.3 Implement `get_wait_times`
    - DynamoDB cache with TTL and lease, fetch with a descriptive User-Agent, stale marking, candidate selection, failure metric
    - _Requirements: 5.1, 5.2, 5.9, 6.2, 6.3, 6.4, 6.5, 7.1, 7.6, 15.3_
  - [x]* 4.4 Write property tests for caching, staleness, and candidate selection
    - **Property 5: Cache refresh rule**, **Property 6: Stale records are not used for waits**, **Property 7: Candidate selection**
    - **Validates: Requirements 5.1, 5.2, 5.9, 6.2, 6.6, 7.1, 15.3**

- [x] 5. Implement the `ed-rank` Lambda
  - [x] 5.1 Implement `rank_candidates` for every basis and the template reasons
    - Restricted EDs are never recommended and are listed last
    - _Requirements: 6.6, 7.3, 7.4, 7.5, 7.9, 7.10, 7.11, 8.3, 8.5, 14.5_
  - [x]* 5.2 Write property tests for ranking
    - **Property 8: Recommendation is optimal**, **Property 9: Fallback rankings**, **Property 10: Display order**, **Property 18: Restricted EDs are never recommended**
    - **Validates: Requirements 7.3, 7.4, 7.5, 7.7, 7.9, 7.10, 7.11, 8.3, 8.5, 14.5**

- [x] 6. Checkpoint
  - Ensure all tests pass, and ask the user if questions arise.

- [x] 7. Implement the CDK stack `ed-finder-backend`
  - [x] 7.1 Data, config, and key resources
    - DynamoDB `ed-finder-state` (on-demand, TTL), S3 `ed-finder-config-<account>` (encrypted, TLS only, registry upload), KMS `alias/ed-finder-traces`
    - _Requirements: 15.1, 15.3, 17.6_
  - [x] 7.2 Lambda functions and roles
    - `ed-wait-times` and `ed-rank` on arm64 Node.js 26, least-privilege roles, resource policies limited to the Gateway role
    - _Requirements: 15.1_
  - [x] 7.3 AgentCore Gateway, targets, Policy engine, and Cedar policies
    - Lambda targets, `routes-matrix` OpenAPI target, `google-maps-mcp` MCP target, API key credential provider reference, header propagation
    - _Requirements: 7.2, 8.1, 8.2, 14.1, 14.2_
  - [x] 7.4 AgentCore harness `ed_finder_agent` and execution role
    - Model `au.anthropic.claude-haiku-4-5-20251001-v1:0`, system prompt, Gateway tool, memory disabled, limits, `live` endpoint
    - _Requirements: 4.1, 4.2, 4.3, 7, 8, 13.2_
  - [x] 7.5 Observability, alarms, and budget
    - Log groups (KMS, retention), decision-record log group, `ED-Finder` metrics, alarms, SNS `ed-finder-alerts` with an email subscription, AWS Budgets
    - _Requirements: 6.5, 15.4, 15.5, 15.6, 17.5, 17.6_
  - [x] 7.6 App role `ed-finder-app-role` and auditor role
    - _Requirements: 15.7, 17.6_
  - [x] 7.7 Script `scripts/create-maps-key.sh`
    - Reads `$GOOGLE_MAPS_API_KEY` and creates or updates the AgentCore Identity API key provider. Never echoes the key
    - _Requirements: 14.1_

- [ ] 8. Spike against the deployed backend
  - [x] 8.1 Confirm that the `routes-matrix` OpenAPI target sends the fixed `X-Goog-FieldMask` header and that Policy sees `context.input`
    - If either fails, switch to the `routes-matrix-proxy` Lambda target
    - Result 2026-12-06: both confirmed, no proxy needed. A `DRIVE` call returned only the masked fields. The Gateway's schema validation rejected `travelMode: "WALK"` and a different field mask. Policy denied `search_places` with `includeExtendedDetails: true` or `pageSize: 10` and denied `lookup_weather`. `tools/list` shows only the 5 permitted tools
    - _Requirements: 7.2, 14.2_
  - [x] 8.2 Confirm the span attribute that holds the session id in `aws/spans`
    - Result 2026-12-06: `attributes.session.id` holds the Search_Reference. The harness spans carry the trace id of the `traceparent` the Search API sends, so the trace joins (Requirement 17.2)
    - _Requirements: 17.1, 17.2_

- [ ] 9. Implement the Search API `POST /api/search`
  - [x] 9.1 Origin check, validation, rate limiter, Search_Reference
    - `app/api/search/route.ts`, `lib/search/rate-limit.ts`. Origins come from `ED_FINDER_ALLOWED_ORIGINS`
    - _Requirements: 14.3, 14.6, 14.7, 17.1_
  - [ ]* 9.2 Write property test for the rate limiter
    - **Property 13: Rate limit**
    - **Validates: Requirements 14.3**
  - [x] 9.3 Amazon Location geocoding for typed places
    - `geocode()` in `app/api/search/aws.ts`, `IntendedUse: SingleUse`, 4 s budget. Not yet called live
    - _Requirements: 3.1, 3.2, 3.3_
  - [x] 9.4 Tool pipeline, response building, and reason (changed 2026-12-06 from harness invocation)
    - The harness agent loop took 17.4 s; replaced by a fixed pipeline (`app/api/search/pipeline.ts`, `gateway.ts`, `lib/search/candidates.ts`, `build-response.ts`) that calls the Gateway tools with SigV4 and ranks in-process. Template reason always. App role now has `InvokeGateway` on this Gateway only (deployed; IAM simulator: Gateway allowed, harness and other gateways denied)
    - Live check 2026-12-06: Perth CBD `service_area` 3.6 s cold, 0.9 s warm (Armadale 37 + 40 = 77 min); London `global` 2.7 s (St Thomas' Hospital, 6 min, emergency number 999, imperial, 5 place attributions). Requirements 15.7 and 17.1 to 17.4 and design sections 2, 3 and 8 updated
    - _Requirements: 7.7, 7.8, 8.4, 12.3, 14.5, 16.4_
  - [ ]* 9.5 Write property tests for response building and attribution
    - **Property 15: Response built from tool results**, **Property 17: Attribution taken from tool results**
    - **Validates: Requirements 7.7, 7.8, 8.4, 16.2, 16.4**
  - [x] 9.6 Decision record, metrics, and tracing (route span through X-Ray `PutTraceSegments` instead of ADOT)
    - Decision record v2 (`lib/search/decision-record.ts`, written after the response with `after()`) holds the trace id. Metrics through `PutMetricData` (EMF extraction from Amplify runtime logs is unconfirmed)
    - Route span: `lib/search/trace.ts`, one X-Ray segment per search with a subsegment per tool call, annotations `search_reference`, `mode`, `outcome`, no location. Amplify Gen 3 documents no OpenTelemetry hook, so no ADOT SDK; no new IAM permission needed
    - Gateway trace delivery deployed (`AWS::Logs::DeliverySource` `TRACES` to `XRAY`); application logs not delivered (they carry the User_Location)
    - Live check 2026-12-06, trace `6b14ee3bd5e5ff1f80270c91d969cf26`: one trace holds `POST /api` (ed-finder-search-api) and its 4 tool subsegments, Gateway `InboundAuth`, `InvokeTool` and `TargetInvocation` spans, 3 `AgentCore.Policy.AuthorizeAction` spans, Identity `GetResourceApiKey`, and the `ed-wait-times` Lambda spans. A search 8 minutes after the delivery was created had no Gateway spans; the next one did (activation delay, inferred)
    - _Requirements: 13.3, 15.4, 17.2, 17.3, 17.4_
  - [ ]* 9.7 Write property test for decision-record privacy
    - **Property 16: Decision record privacy and consistency**
    - **Validates: Requirements 13.2, 13.3, 17.4, 17.8**

- [ ] 10. Implement the Web_Client
  - [x] 10.1 Start, locating, manual entry, and choose-place screens
    - `app/search-app.tsx` (one client island), `app/page.tsx`, `app/layout.tsx`, `app/globals.css`. Geolocation 10 s timeout, client search timeout 15 s, User_Location kept in memory only
    - _Requirements: 1, 2, 3, 11.1, 11.3_
  - [x] 10.2 Recommendation screen
    - Cards, wait basis label, restricted labels, Search_Reference, "Search again"
    - Also no-ED, rate-limited (call button primary), timeout and error screens
    - _Requirements: 6.1, 6.6, 7.8, 7.9, 7.11, 7.12, 8.4 to 8.7, 11.6, 17.7_
  - [x] 10.3 Directions_Launcher
    - `lib/directions.ts`: Apple Maps on iOS (incl. iPadOS), `geo:` on Android, Google Maps web otherwise; the page shows the ED name beside the Google web link
    - _Requirements: 9_
  - [ ]* 10.4 Write property test for directions links
    - **Property 14: Directions links**
    - **Validates: Requirements 9.2, 9.3, 9.4, 9.6**
  - [x] 10.5 Emergency_Call_Button, Disclaimer, privacy page, Google Maps attribution, security headers
    - `app/components.tsx`, `app/privacy/page.tsx`, `proxy.ts` (nonce CSP, so every page is dynamic), `next.config.ts` (HSTS, nosniff, no-referrer, frame DENY, Permissions-Policy). Google attribution is the "Google Maps" text (16.1 allows it); no logo asset added
    - Local check 2026-12-06 (`next start` against the deployed backend): headers present, all 12 scripts carry the nonce, no Set-Cookie, no third-party origins. Start page 179.6 KB compressed (Requirement 12.2 limit 200 KB); JS 175.9 KB is over the design's 120 KB JS target, almost all React and Next.js runtime. `/api/search` over HTTP: Perth 200 in 2.6 s, "Fremantle" returns `choose`, foreign origin 403, bad latitude 400, GET 405, 11th request 429 with Retry-After, decision record written without coordinates
    - Not checked: behaviour in a real browser (geolocation prompt, screen flow, focus, 320 px layout). That is task 10.6
    - _Requirements: 10, 13.4 to 13.7, 16_
  - [ ]* 10.6 Write Playwright and axe tests
    - 320 px layout, 2-tap path, timeouts, no storage, WCAG 2.2 AA
    - _Requirements: 1.3, 11.2, 11.4, 12.4, 13.5_

- [x] 11. Checkpoint
  - Ensure all tests pass, and ask the user if questions arise.
  - 2026-12-06: 36/36 unit tests, app and infra type checks, registry validation, `cdk synth --strict` and `next build` pass. `cdk diff`: `ed-finder-tracing` matches; `ed-finder-backend` differs only in the two Lambda bundles (rebuilt after the `lib/schemas.ts` refactor, no behaviour change). Open questions raised with the user before task 12

- [x] 12. Deploy
  - [x] 12.1 Turn on CloudWatch Transaction Search in ap-southeast-2 (account-wide setting, needs user approval)
    - Approved and done 2026-12-06 with stack `ed-finder-tracing` (`infra/lib/tracing-stack.ts`), kept apart from the backend so a backend teardown does not turn it off. Destination `CloudWatchLogs` ACTIVE, 1% indexing, `aws/spans` on `alias/ed-finder-traces` with 30-day retention
    - _Requirements: 17.3_
  - [x] 12.2 `cdk bootstrap`, `cdk deploy ed-finder-backend`, run the Maps key script
    - Deployed 2026-12-06. Fixes needed on the way are listed in design section 5 (Policy service rules) and in `backend-stack.ts` comments
  - [x] 12.3 Create the Amplify Gen 3 app and the app role in `full` mode (approved 2026-12-06; no harness integration, see design section 2)
    - App `ed-finder` in ap-southeast-2, `full` mode, environments use `ed-finder-app-role-preview` / `-production`. Variables set as in the design's deployment order. `create` also made two unused `PowerUserAccess` roles (`Amplify-ed-finder-*-role-*`), kept until the user decides
  - [x] 12.4 Deploy `preview` and run the integration tests
    - https://preview-gvt6--ed-finder.amplify.app. Checks run by hand 2026-12-06 (no automated suite):
      - Headers and nonce CSP served through Amplify; Perth `service_area` 200 in 4.0 s; London `global` 200 in 3.3 s (999, imperial, 5 place attributions); foreign origin 403
      - Decision record written without coordinates; one trace holds route, Gateway/Policy and Lambda spans; no runtime log errors
      - Quota 0: Perth `quota_limited` with no Routes call, London `no_ed_found`; quota override removed afterwards
      - Rate limit: found and fixed a bypass (client-set `X-Forwarded-For`); now keyed on `cloudfront-viewer-address`, which CloudFront overwrites; 9th request with forged headers got 429
    - _Requirements: 12.3, 14.3, 14.7, 16, 17_
  - [x] 12.5 Attach `edrouter.johntechnologist.com` and deploy `production` (approved by the user 2026-12-06)
    - Production https://ed-finder.amplify.app and https://edrouter.johntechnologist.com (Route 53 zone in this account; Amplify created the records; Amazon-issued certificate valid to 2027-06-22). `ED_FINDER_ALLOWED_ORIGINS` holds both. The unused `PowerUserAccess` roles from `create` were deleted with the user's approval
    - Live check: headers and nonce CSP, HTTP to HTTPS 301, Perth 200 in 4.5 s (`service_area`, Armadale), foreign origin 403, rate limit 429 on the 9th forged-header request
    - _Requirements: 13.6, 15.1_

- [x] 13. Final checkpoint
  - Ensure all tests pass, and ask the user if questions arise.
  - 2026-12-06: 36/36 unit tests, type checks, `cdk synth --strict`, `next build` pass. Open, by the user's choice or for later: optional test tasks (1.3 and others marked `*` that are not done, 9.2, 9.5, 9.7, 10.4, 10.6), 3.2 registry check in CI (no CI exists), the design's 120 KB JS target (176 KB now; Requirement 12.2's 200 KB is met), the unused harness, `ranking` target and `ed-rank` Lambda, the Google Maps logo asset, and two rebuilt Lambda bundles in `ed-finder-backend` not yet deployed (no behaviour change)

- [x] 14. Add the Queensland Service_Area
  - [x] 14.1 Add `waitBasis: "median_all_patients"` to the schema, formatter labels and Recommendation_Reason templates
    - _Requirements: 7.12_
  - [x] 14.2 Support per-page sources: a registry `url` with `{key}` makes `ed-wait-times` fetch one page per ED `sourceKey`, 8 at a time within 6 s, and fail if fewer than half arrive
    - _Requirements: 4.5, 5.1_
  - [x] 14.3 Implement `parsers/qld-open-hospitals.ts` and its test against real pages from 6 December 2026 in `test/fixtures/qld-open-hospitals-2026-12-06/`
    - _Requirements: 5.3, 5.4, 5.5, 5.8_
  - [x] 14.4 Add `au-qld` to `config/registry/v1.json`: Natural Earth boundary, emergency number 000, 31 EDs (`mic: 0`), Queensland Children's Hospital `children`, Cache_TTL 900 s. Coordinates from Amazon Location with `IntendedUse: Storage`, checked by hand
    - _Requirements: 4.5, 4.6, 4.7_
  - [x] 14.5 Deploy `ed-finder-backend` and the Amplify production branch; live checks
    - 2026-12-06: 42/42 tests pass. Brisbane recommends QEII (median 10 min, 29 min total), cold 31-page refresh 4.7 s end to end. Townsville recommends Townsville University Hospital. Perth unchanged. Tweed Heads (NSW) stays in global mode

## Notes

- Deployment steps that change account-wide settings, make the app public, or start billing (12.1, 12.5) wait for the user's approval.
- The Google Maps API key is supplied through `$GOOGLE_MAPS_API_KEY` in the user's own terminal and is never written to files, templates, or logs.
- Queensland was added on 6 December 2026 (task 14). NSW publishes counts of patients waiting, not minutes. SA and Tasmania block the identified user agent and would need the agency's permission. Victoria, ACT and NT publish no live wait data.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 1, "tasks": ["1.1"] },
    { "id": 2, "tasks": ["1.2", "1.3"] },
    { "id": 3, "tasks": ["2.1", "2.2", "2.3", "2.4", "3.1", "3.2", "5.1", "5.2", "10.1", "10.3", "10.4"] },
    { "id": 4, "tasks": ["4.1", "4.2", "4.3", "4.4", "10.2", "10.5", "10.6"] },
    { "id": 5, "tasks": ["7.1", "7.2", "7.3", "7.4", "7.5", "7.6", "7.7"] },
    { "id": 6, "tasks": ["8.1", "8.2"] },
    { "id": 7, "tasks": ["9.1", "9.2", "9.3", "9.4", "9.5", "9.6", "9.7"] },
    { "id": 8, "tasks": ["12.1", "12.2", "12.3", "12.4"] },
    { "id": 9, "tasks": ["12.5"] }
  ]
}
```
