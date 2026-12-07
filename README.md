# ED Finder

ED Finder is a free, anonymous web app that suggests the public emergency department (ED) where you are likely to be seen soonest. It combines live driving time with the wait times that Australian state health departments publish.

**Live app:** https://edrouter.johntechnologist.com (also https://ed-finder.amplify.app)

> **In an emergency, call 000.** ED Finder gives an estimate from published figures, not medical advice. Published waits are averages or medians for recent patients. Your own wait depends on how urgent your condition is.

## What it does

1. You share your location, or type a suburb or address.
2. ED Finder works out whether you are in an area with published wait times:
   - **Western Australia:** WA Health "Emergency department live activity", 10 Perth metropolitan EDs. Average wait for less urgent (triage category 4) patients.
   - **Queensland:** Queensland Health "Queensland Open Hospitals", 31 public EDs. Median wait from triage to the start of treatment, all patients.
3. Inside these areas, it ranks the nearby EDs by **drive time with traffic + published wait**. It recommends one and explains why, for example: "about 19 min drive plus a published median wait of 10 min to start treatment, about 29 min in total."
4. Anywhere else, it lists the nearest hospitals with emergency departments by drive time.
5. Every result has a call button for the local emergency number and a link that opens directions in your maps app.

Children's and women's hospitals are labelled and are never the main recommendation.

No account, no cookies, and your location is not stored with your search. See the in-app privacy page.

## Architecture

![ED Finder architecture](docs/architecture.png)

- **AWS Amplify Gen 3** hosts the Next.js app and its `/api/search` route. The route validates input, rate-limits by client address, and runs a fixed pipeline of tool calls.
- **Amazon Bedrock AgentCore Gateway** is the single endpoint for every tool, signed with IAM (SigV4):
  - Lambda target `ed-wait-times`: finds the service area, then fetches, parses and caches government wait times.
  - MCP server target: Google Maps "search places" (used outside the covered areas).
  - OpenAPI target: Google Routes `computeRouteMatrix` for drive times with traffic.
- **AgentCore Policy (Cedar)** allows only the five tools and limits their parameters. **AgentCore Identity** holds the Google Maps key, so the app never sees it.
- **Amazon Location Service** geocodes typed places. **DynamoDB** stores rate-limit counters, the daily Maps quota and the wait-time cache. **S3** holds the service-area registry.
- **Explainability:** each search writes a decision record (candidates, waits, drive times, ranking, reason; no location) to CloudWatch Logs. One trace per search goes to X-Ray / CloudWatch Transaction Search.

More detail is in [docs/architecture.md](docs/architecture.md). The draw.io sources are in [docs/](docs/).

## Built with Kiro and the AWS Agent Toolkit

The app was specified and built in [Kiro](https://kiro.dev) using a spec-driven workflow. The spec is in [.kiro/specs/emergency-department-finder/](.kiro/specs/emergency-department-finder/): [requirements](.kiro/specs/emergency-department-finder/requirements.md), [design](.kiro/specs/emergency-department-finder/design.md) and [tasks](.kiro/specs/emergency-department-finder/tasks.md). The AWS Agent Toolkit rules are in [.kiro/steering/aws-agent-rules.md](.kiro/steering/aws-agent-rules.md) (also [CLAUDE.md](CLAUDE.md)). The Amplify deployment follows the toolkit's `aws-amplify` skill.

## Repository layout

```
app/                    Next.js pages, web client and the /api/search route
lib/                    shared logic: schemas, ranking, formatting, service areas, search pipeline helpers
functions/wait-times/   Lambda: service-area lookup and government wait-time parsers (WA, Queensland)
functions/rank/         Lambda: ranking tool (deployed, not on the search path)
config/registry/        service-area registry: boundaries, sources, ED coordinates
infra/                  AWS CDK app: stacks ed-finder-backend and ed-finder-tracing
scripts/                registry validator, live source check, Google Maps key setup
proxy.ts                per-request nonce Content Security Policy
docs/                   architecture document and diagrams
.kiro/                  Kiro spec and steering
```

## Running it yourself

The full step-by-step guide, including prerequisites, configuration, testing, updating and teardown, is [docs/deployment-guide.md](docs/deployment-guide.md). The short version:

You need Node.js 22.12 or later, an AWS account, the AWS CLI with Amplify Gen 3 commands (`aws amplifygen3`), and a Google Cloud project with the Routes API and Maps Experience agent tools enabled. Everything deploys to `ap-southeast-2`.

```bash
npm ci
(cd infra && npm ci)

npm test                     # unit and property tests (Vitest + fast-check)
npm run typecheck
npm run validate:registry    # checks config/registry/v1.json
```

Deploy:

1. **Store the Google Maps key in AgentCore Identity.** Do this in your own terminal. The key is read without echo and passed only on stdin:
   ```bash
   read -s GOOGLE_MAPS_API_KEY && export GOOGLE_MAPS_API_KEY
   AWS_PROFILE=<profile> ./scripts/create-maps-key.sh
   ```
2. **Deploy the backend** (bootstrap the account for CDK first):
   ```bash
   cd infra
   AWS_PROFILE=<profile> npx cdk deploy ed-finder-backend ed-finder-tracing
   ```
   Note the `GatewayUrl` output.
3. **Create the Amplify app** from `amplify.jsonc`. Give each environment the app role from the backend stack (`role-permissions-mode full`), then set its variables:
   ```bash
   aws amplifygen3 var set ED_FINDER_GATEWAY_URL <GatewayUrl> -e production
   aws amplifygen3 var set ED_FINDER_ALLOWED_ORIGINS https://<your-domain> -e production
   printf %s "$(openssl rand -hex 32)" | aws amplifygen3 var set ED_FINDER_RATE_LIMIT_SALT --secret -e production
   aws amplifygen3 deploy -e production
   ```

## Adding a region

A new area needs an entry in `config/registry/v1.json` (boundary, emergency number, sources, EDs with coordinates) and a parser in `functions/wait-times/parsers/`. The ranking engine does not change. A source URL containing `{key}` is fetched once per ED.

Status of the other Australian states (checked December 2026):
- **NSW** publishes counts of patients waiting, not minutes.
- **SA and Tasmania** block automated requests that identify themselves, so they would need the agency's permission. Tasmania also publishes time bands only.
- **Victoria, ACT and NT** publish no live wait times.

## Data sources and attribution

- Wait times: © Government of Western Australia (WA Health) and © State of Queensland (Queensland Health). They are fetched at most once per cache period (5 min for WA, 15 min for Queensland) with an identifying User-Agent.
- Drive times and places: Google Maps Platform. Results are attributed to Google Maps.
- Boundaries: [Natural Earth](https://www.naturalearthdata.com/) (public domain).
- The test fixtures in `functions/wait-times/test/fixtures/` are saved copies of the public WA Health and Queensland Health pages, used only to test the parsers.

## Known limitations

- Some beachfront addresses fall just outside the simplified country outline, so they get the fallback emergency number 112 instead of 000.
- Outside WA and Queensland, Google Places results can include clinics that are not full emergency departments.
