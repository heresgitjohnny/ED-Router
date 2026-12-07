# ED Finder deployment guide

This guide deploys ED Finder into a new AWS account, in the same order the live app was deployed on 6 December 2026. It takes about an hour, most of it waiting for CloudFormation and DNS.

What you end up with:

| Part | Deployed by | Name |
|---|---|---|
| Google Maps key in AgentCore Identity | `scripts/create-maps-key.sh` | credential provider `google-maps-platform-key` |
| Backend: AgentCore Gateway, Policy, Identity wiring, Lambdas, DynamoDB, S3 registry, logs, alarms, budget, IAM roles | AWS CDK | stack `ed-finder-backend` |
| CloudWatch Transaction Search (account-wide) | AWS CDK | stack `ed-finder-tracing` |
| Web app and `/api/search` | Amplify Gen 3 | app `ed-finder`, environments `preview` and `production` |

Everything runs in **ap-southeast-2 (Sydney)**. The Region is set in `infra/bin/app.ts`.

## 1. Prerequisites

**Tools**

- Node.js 22.12 or later, and npm.
- Python 3 (the Maps key script uses it to build JSON).
- AWS CLI v2 **2.43 or later**, which includes the `aws amplifygen3` commands. Older versions fail with `invalid choice`. Run `aws --version` and check that `aws amplifygen3 help` works. If you have more than one AWS CLI installed (for example Homebrew and the official installer), make sure the new one is first on your `PATH`, or call it by full path.

**AWS account**

- An account you can deploy to with administrator-level permissions (CDK creates IAM roles, KMS keys and AgentCore resources).
- Sign in with `aws login --profile <profile>`. The commands below use `AWS_PROFILE=<profile>`. Don't export temporary credentials into your shell: a stale export overrides the profile and causes confusing "expired token" errors later.
- For a custom domain: a Route 53 hosted zone for it in the same account (or access to your DNS provider).

**Google Cloud**

1. A Google Cloud project with billing enabled.
2. Enable two APIs: **Routes API** and **Maps Experience agent tools** (`mapstools.googleapis.com`).
3. Create an API key and restrict it to those two APIs.
4. Set daily quotas on both APIs so a bug or abuse can't run up a large bill. The app also enforces its own daily limit (500 searches that use Maps by default).

## 2. Configure the project for your account

```bash
git clone <repo-url> ed-finder
cd ed-finder
npm ci
(cd infra && npm ci)
npm test && npm run typecheck && npm run validate:registry
```

Edit the context values in `infra/cdk.json`:

| Key | What it does | Live value |
|---|---|---|
| `alertEmail` | Receives alarm and budget emails (SNS subscription) | your address |
| `appDomain` | Your public hostname. It goes into the User-Agent sent to government sites (`ED-Finder/1.0 (+https://<appDomain>/about)`) | `edrouter.johntechnologist.com` |
| `amplifyAppName` | Must match the Amplify app name you create in step 6. The app roles trust only this app's environments | `ed-finder` |
| `monthlyBudgetUsd` | AWS Budgets forecast alert | `50` |
| `dailyMapsQuota` | Threshold for the Maps quota alarm (80% of this) | `500` |
| `mapsKeyProviderName` | AgentCore Identity credential provider name | `google-maps-platform-key` |

If you change `dailyMapsQuota`, also set `ED_FINDER_DAILY_MAPS_QUOTA` on the Amplify environments (step 7) so the app and the alarm agree.

## 3. Bootstrap CDK (once per account and Region)

```bash
cd infra
AWS_PROFILE=<profile> npx cdk bootstrap aws://<account-id>/ap-southeast-2
```

## 4. Store the Google Maps key

Do this **before** deploying the backend. The Gateway's Google targets point at this credential provider, and the deploy fails with "Token Vault not found" if it doesn't exist.

Run it in your own terminal so the key never reaches a chat, a log or a file:

```bash
read -s GOOGLE_MAPS_API_KEY && export GOOGLE_MAPS_API_KEY
AWS_PROFILE=<profile> ./scripts/create-maps-key.sh
unset GOOGLE_MAPS_API_KEY
```

The script:
1. Tests the key against the Routes API and Maps Experience agent tools, and stops if either check fails.
2. Creates or updates the AgentCore Identity API key provider. AgentCore stores the key in Secrets Manager.
3. Passes the key only on stdin and through a temporary file readable only by you, deleted on exit. It never appears in the process list, shell history or the CDK template.

## 5. Deploy the backend and tracing stacks

```bash
cd infra
AWS_PROFILE=<profile> npx cdk synth --strict        # runs cdk-nag (AWS Solutions checks)
AWS_PROFILE=<profile> npx cdk diff
AWS_PROFILE=<profile> npx cdk deploy ed-finder-backend ed-finder-tracing
```

Then:
- **Confirm the SNS subscription** email sent to `alertEmail`, or you won't get alerts.
- **Record the outputs** of `ed-finder-backend`. You need `GatewayUrl`, `AppRolePreviewArn` and `AppRoleProductionArn` in the next steps:
  ```bash
  aws cloudformation describe-stacks --stack-name ed-finder-backend --region ap-southeast-2 \
    --query "Stacks[0].Outputs" --output table --profile <profile>
  ```

Things to know:
- **Both stacks have termination protection on.**
- **`ed-finder-tracing` changes an account-wide setting.** It turns on CloudWatch Transaction Search for the account and Region (1% indexing) and sets `aws/spans` to the stack's KMS key with 30-day retention. If the account already uses Transaction Search, check its current settings before deploying this stack. Deleting the stack turns Transaction Search off but keeps `aws/spans`. Creating the stack again then fails; see the comment at the top of `infra/lib/tracing-stack.ts`.
- **The service-area registry** (`config/registry/v1.json`) is uploaded to the config bucket by this stack.
- **The AgentCore harness** (`ed_finder_agent`) is deployed but not on the search path. If you ever invoke it, Bedrock may first ask you to submit the Anthropic use-case form for Claude Haiku in the Bedrock console.

## 6. Create the Amplify app

Run these from the repository root (where `amplify.jsonc` is):

```bash
export AWS_PROFILE=<profile> AWS_REGION=ap-southeast-2
aws amplifygen3 create --name ed-finder --role-permissions-mode full
aws amplifygen3 env edit --env preview    --role-arn <AppRolePreviewArn>
aws amplifygen3 env edit --env production --role-arn <AppRoleProductionArn>
```

- The app name must match `amplifyAppName` in `infra/cdk.json`.
- `full` role-permissions mode makes the server code run as the role you set. The CDK app roles give only what `/api/search` needs: invoke the Gateway, read and write its DynamoDB counters, geocode, write decision records, publish metrics and traces.
- `create` may also make its own `Amplify-ed-finder-*` roles with `PowerUserAccess`. Once both environments use the CDK roles, check with `aws amplifygen3 env get --env <env>` and delete the unused `Amplify-ed-finder-*` roles. Least privilege matters here, since this code is reachable from the internet.

## 7. Set the environment variables

Set these on **each** environment (`preview` and `production`). A variable takes effect on the next deployment.

| Variable | Value |
|---|---|
| `ED_FINDER_GATEWAY_URL` | the `GatewayUrl` output (`https://<id>.gateway.bedrock-agentcore.ap-southeast-2.amazonaws.com/mcp`) |
| `ED_FINDER_ALLOWED_ORIGINS` | comma-separated origins allowed to call `/api/search`: the environment's own URL, plus your custom domain on production |
| `ED_FINDER_RATE_LIMIT_SALT` | **secret**: a random value used to hash client addresses for rate limiting |
| `ED_FINDER_DAILY_MAPS_QUOTA` | optional, default `500` |

```bash
GW=<GatewayUrl>
aws amplifygen3 var set ED_FINDER_GATEWAY_URL "$GW" -e preview -e production

aws amplifygen3 var set ED_FINDER_ALLOWED_ORIGINS "https://<preview-url>" -e preview
aws amplifygen3 var set ED_FINDER_ALLOWED_ORIGINS "https://ed-finder.amplify.app,https://<your-domain>" -e production

# Secrets: pipe the value in so it never appears on the command line. Use a different value per environment.
openssl rand -hex 32 | tr -d '\n' | aws amplifygen3 var set ED_FINDER_RATE_LIMIT_SALT --secret -e preview
openssl rand -hex 32 | tr -d '\n' | aws amplifygen3 var set ED_FINDER_RATE_LIMIT_SALT --secret -e production
```

The preview URL looks like `https://preview-<id>--ed-finder.amplify.app`. `aws amplifygen3 env get --env preview` shows it once the environment has a deployment. If you don't have it yet, deploy preview once (step 8), set the variable, and deploy again.

`aws amplifygen3 var list --all -e production` shows what is set. Secrets are shown without their values.

## 8. Deploy and test preview

```bash
aws amplifygen3 deploy            # deploys to preview
```

`.amplifyignore` keeps `infra/` out of the upload; Amplify builds the Next.js app with the settings in `amplify.jsonc`.

Test it (use the preview URL as both the host and the `Origin`):

```bash
URL=https://<preview-url>
# Perth: WA Health waits
curl -s -X POST "$URL/api/search" -H "Origin: $URL" -H "Content-Type: application/json" \
  -d '{"kind":"coords","lat":-31.9505,"lng":115.8605}' | head -c 400; echo
# Brisbane: Queensland Health waits
curl -s -X POST "$URL/api/search" -H "Origin: $URL" -H "Content-Type: application/json" \
  -d '{"kind":"coords","lat":-27.4698,"lng":153.0251}' | head -c 400; echo
# London: global mode (no published waits), emergency number 999
curl -s -X POST "$URL/api/search" -H "Origin: $URL" -H "Content-Type: application/json" \
  -d '{"kind":"coords","lat":51.5072,"lng":-0.1276}' | head -c 400; echo
# A foreign origin must get 403
curl -s -o /dev/null -w "%{http_code}\n" -X POST "$URL/api/search" -H "Origin: https://example.com" \
  -H "Content-Type: application/json" -d '{"kind":"coords","lat":-31.95,"lng":115.86}'
```

Expected: `"status":"ok"` with `"mode":"service_area"` for Perth and Brisbane (the first Brisbane request fetches 31 pages and takes about 5 s), `"mode":"global"` for London, and `403` for the foreign origin. Also open the page in a phone browser and allow location.

If something fails, check:
- `aws amplifygen3 logs get --filter "ERROR" -e preview` for runtime errors. `missing configuration ED_FINDER_...` means a variable is not set or the environment was not redeployed after setting it.
- `/ed-finder/decisions` in CloudWatch Logs: one record per search, with the tool calls, waits and ranking.
- `/aws/lambda/ed-wait-times` for government source fetch or parse failures.

## 9. Production and the custom domain

```bash
aws amplifygen3 deploy -e production
aws amplifygen3 domain add <your-domain> -e production
aws amplifygen3 domain verify <your-domain> --watch --timeout 1800
aws amplifygen3 domain get <your-domain>
```

With a Route 53 hosted zone in the account, Amplify creates the DNS records and the certificate itself. Otherwise it prints the records to add at your DNS provider. Repeat the step 8 tests against `https://<your-domain>`, with that domain as the `Origin`.

## 10. Updating

What to redeploy depends on what changed:

| Change | Redeploy |
|---|---|
| `app/`, `proxy.ts` | Amplify (`aws amplifygen3 deploy`, then `-e production`) |
| `functions/`, `infra/`, `config/registry/v1.json` | `cdk deploy ed-finder-backend` |
| `lib/` | **both**: the Lambdas and the web app share it. For example, the Queensland release added a wait measure to `lib/schemas.ts`. The old web app would have rejected Queensland results until it was redeployed |

Before each deploy: `npm test`, `npm run typecheck`, `(cd infra && npx tsc --noEmit)`, `npm run validate:registry` and `cdk diff`.

To add a region, see "Adding a region" in the [README](../README.md).

## 11. Operating it

- **Alarms** go to `alertEmail` through SNS `ed-finder-alerts`:
  - `ed-finder-maps-quota-80`: Maps calls at 80% of the daily quota.
  - `ed-finder-source-failure-wa-health-ed-live`: the WA Health page failed 3 or more times in 15 minutes.
  - `ed-finder-latency-p95`: search p95 latency above 5 seconds.

  There is **no failure alarm for the Queensland source yet**. Its failures are still logged and counted in the `WaitTimeSourceFailure` metric with `SourceId = qld-open-hospitals`, so an alarm is a copy of the WA one in `backend-stack.ts`.
- **Budget:** AWS Budgets emails a forecast alert at `monthlyBudgetUsd`.
- **Auditing a recommendation:** the results screen shows a Search_Reference. Find it in `/ed-finder/decisions` (1-year retention). Within 30 days, query `aws/spans` with the record's `traceId` for the full trace. The managed policy `ed-finder-auditor` (output `AuditorPolicyArn`) gives read and decrypt access to these. Attach it to an IAM Identity Center permission set with MFA, not to an IAM user.
- **Rotating the Maps key:** create a new key in Google Cloud and run step 4 again (it updates the provider in place). Then delete the old key.

## 12. Removing it

Deleting is hard to undo. Check with the owner before each step.

1. Remove the custom domain, then delete the Amplify app:
   ```bash
   aws amplifygen3 domain remove <your-domain> --yes
   aws amplifygen3 app delete --app ed-finder --yes
   ```
   `app delete` keeps the app's log groups (`/aws/amplifygen3/ed-finder/...`) and the environment roles set with `--role-arn` (the CDK roles, which go with the backend stack).
2. Turn off termination protection, then delete the backend stack:
   ```bash
   aws cloudformation update-termination-protection --no-enable-termination-protection --stack-name ed-finder-backend
   aws cloudformation delete-stack --stack-name ed-finder-backend
   ```
3. Only if you also want Transaction Search off for the whole account, do the same for `ed-finder-tracing`.
4. Delete the AgentCore Identity credential provider and the Google API key.
5. These resources are **retained** when the backend stack is deleted, so data is not lost by accident. Delete them by hand if you no longer need them:
   - DynamoDB table `ed-finder-state`
   - S3 buckets `ed-finder-config-<account-id>` and `ed-finder-access-logs-<account-id>` (empty them first)
   - Log group `/ed-finder/decisions`
   - KMS key `alias/ed-finder-traces`. Schedule its deletion last: once it is gone, nothing encrypted with it (decision records, `aws/spans`) can be read.
