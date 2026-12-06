import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Stack, type StackProps, Validations, Duration, RemovalPolicy, CfnOutput,
  aws_bedrockagentcore as ac,
  aws_dynamodb as ddb,
  aws_iam as iam,
  aws_kms as kms,
  aws_lambda as lambda,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
  aws_s3 as s3,
  aws_s3_deployment as s3deploy,
  aws_sns as sns,
  aws_sns_subscriptions as subs,
  aws_cloudwatch as cw,
  aws_cloudwatch_actions as cwActions,
  aws_budgets as budgets,
} from "aws-cdk-lib";
import type { Construct } from "constructs";
import { SYSTEM_PROMPT, PROMPT_VERSION } from "./agent/system-prompt.js";
import { SERVICE_AREA_TOOLS, RANK_TOOLS, ROUTES_MATRIX_OPENAPI } from "./agent/tool-schemas.js";
import { cedarPolicies, TARGETS } from "./agent/cedar.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..", "..");

export const MODEL_PROFILE_ID = "au.anthropic.claude-haiku-4-5-20251001-v1:0";
const FOUNDATION_MODEL_ID = "anthropic.claude-haiku-4-5-20251001-v1:0";
const HARNESS_NAME = "ed_finder_agent";
const GATEWAY_TOOL_NAME = "edtools";
const METRIC_NS = "ED-Finder";

export class BackendStack extends Stack {
  /** Customer managed key for decision records and trace log groups. Also encrypts aws/spans (tracing stack). */
  public readonly tracesKey: kms.IKey;

  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    const ctx = <T>(k: string) => this.node.getContext(k) as T;
    const alertEmail = ctx<string>("alertEmail");
    const dailyMapsQuota = Number(ctx<number>("dailyMapsQuota"));
    const monthlyBudgetUsd = Number(ctx<number>("monthlyBudgetUsd"));
    const mapsKeyName = ctx<string>("mapsKeyProviderName");
    const amplifyApp = ctx<string>("amplifyAppName");
    const appDomain = ctx<string>("appDomain");
    const { account, region } = this;

    // ---------- Encryption key for logs, traces and alerts ----------
    const key = new kms.Key(this, "TracesKey", {
      alias: "alias/ed-finder-traces",
      description: "ED Finder - encrypts decision records, trace log groups and the alert topic",
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    this.tracesKey = key;
    // ed-finder-tracing encrypts aws/spans with this key through a strong (Export/Import) reference, set by the
    // @aws-cdk/core:defaultCrossStackReferences flag in cdk.json, so this stack cannot drop the key while it is used.
    key.addToResourcePolicy(new iam.PolicyStatement({
      sid: "AllowCloudWatchLogs",
      principals: [new iam.ServicePrincipal(`logs.${region}.amazonaws.com`)],
      actions: ["kms:Encrypt*", "kms:Decrypt*", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:Describe*"],
      resources: ["*"],
      conditions: { ArnLike: { "kms:EncryptionContext:aws:logs:arn": `arn:aws:logs:${region}:${account}:log-group:*` } },
    }));
    key.addToResourcePolicy(new iam.PolicyStatement({
      sid: "AllowAlarmAndBudgetPublish",
      principals: [new iam.ServicePrincipal("cloudwatch.amazonaws.com"), new iam.ServicePrincipal("budgets.amazonaws.com")],
      actions: ["kms:Decrypt", "kms:GenerateDataKey*"],
      resources: ["*"],
      conditions: { StringEquals: { "aws:SourceAccount": account } },
    }));

    // ---------- State and configuration ----------
    const table = new ddb.TableV2(this, "StateTable", {
      tableName: "ed-finder-state",
      partitionKey: { name: "pk", type: ddb.AttributeType.STRING },
      billing: ddb.Billing.onDemand(),
      timeToLiveAttribute: "ttl",
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const accessLogs = new s3.Bucket(this, "ConfigAccessLogs", {
      bucketName: `ed-finder-access-logs-${account}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [{ expiration: Duration.days(90) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const configBucket = new s3.Bucket(this, "ConfigBucket", {
      bucketName: `ed-finder-config-${account}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      serverAccessLogsBucket: accessLogs,
      serverAccessLogsPrefix: "config/",
      removalPolicy: RemovalPolicy.RETAIN,
    });
    new s3deploy.BucketDeployment(this, "RegistryUpload", {
      sources: [s3deploy.Source.asset(path.join(ROOT, "config", "registry"))],
      destinationBucket: configBucket,
      destinationKeyPrefix: "registry/",
      prune: false,
    });

    // ---------- Lambda tools ----------
    /** Each Lambda gets its own role with log permissions for its own log group only (no AWS managed policy). */
    const fnDefaults = (name: string): Partial<nodejs.NodejsFunctionProps> => {
      const logGroup = new logs.LogGroup(this, `${name}Logs`, {
        logGroupName: `/aws/lambda/${name}`,
        retention: logs.RetentionDays.ONE_MONTH,
        encryptionKey: key,
        removalPolicy: RemovalPolicy.DESTROY,
      });
      const role = new iam.Role(this, `${name}Role`, {
        roleName: `${name}-role`,
        description: `ED Finder - execution role for ${name}`,
        assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com", { conditions: { StringEquals: { "aws:SourceAccount": account } } }),
      });
      role.addToPolicy(new iam.PolicyStatement({
        sid: "OwnLogGroupOnly",
        actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
        resources: [logGroup.logGroupArn, `${logGroup.logGroupArn}:log-stream:*`],
      }));
      return {
        runtime: lambda.Runtime.NODEJS_26_X,
        architecture: lambda.Architecture.ARM_64,
        tracing: lambda.Tracing.ACTIVE,
        role,
        logGroup,
        projectRoot: ROOT,
        depsLockFilePath: path.join(ROOT, "package-lock.json"),
        bundling: {
          format: nodejs.OutputFormat.CJS,
          target: "node24",
          minify: true,
          sourceMap: true,
          externalModules: ["@aws-sdk/*"],
          loader: { ".geojson": "json" },
        },
      };
    };

    const waitTimesFn = new nodejs.NodejsFunction(this, "WaitTimesFn", {
      ...fnDefaults("ed-wait-times"),
      functionName: "ed-wait-times",
      description: "ED Finder tools find_service_area and get_wait_times",
      entry: path.join(ROOT, "functions", "wait-times", "handler.ts"),
      memorySize: 512,
      timeout: Duration.seconds(10),
      environment: {
        STATE_TABLE: table.tableName,
        CONFIG_BUCKET: configBucket.bucketName,
        REGISTRY_KEY: "registry/v1.json",
        FETCH_USER_AGENT: `ED-Finder/1.0 (+https://${appDomain}/about)`,
        NODE_OPTIONS: "--enable-source-maps",
      },
    });
    waitTimesFn.addToRolePolicy(new iam.PolicyStatement({
      sid: "ReadRegistryOnly",
      actions: ["s3:GetObject"],
      resources: [configBucket.arnForObjects("registry/*")],
    }));
    waitTimesFn.addToRolePolicy(new iam.PolicyStatement({
      sid: "WaitTimeCacheOnly",
      actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"],
      resources: [table.tableArn],
      conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["cache#*"] } },
    }));

    const rankFn = new nodejs.NodejsFunction(this, "RankFn", {
      ...fnDefaults("ed-rank"),
      functionName: "ed-rank",
      description: "ED Finder tool rank_candidates (deterministic Recommendation_Engine)",
      entry: path.join(ROOT, "functions", "rank", "handler.ts"),
      memorySize: 256,
      timeout: Duration.seconds(3),
      environment: { NODE_OPTIONS: "--enable-source-maps" },
    });

    // ---------- AgentCore Identity: Google Maps key (created by scripts/create-maps-key.sh, never in this template) ----------
    const mapsKeyProviderArn = `arn:aws:bedrock-agentcore:${region}:${account}:token-vault/default/apikeycredentialprovider/${mapsKeyName}`;
    const mapsKeySecretArn = `arn:aws:secretsmanager:${region}:${account}:secret:bedrock-agentcore-identity!default/apikey/${mapsKeyName}-*`;

    // ---------- AgentCore Gateway role ----------
    const gatewayRole = new iam.Role(this, "GatewayRole", {
      roleName: "ed-finder-gateway-role",
      description: "ED Finder - AgentCore Gateway service role",
      assumedBy: new iam.ServicePrincipal("bedrock-agentcore.amazonaws.com", {
        conditions: {
          StringEquals: { "aws:SourceAccount": account },
          ArnLike: { "aws:SourceArn": `arn:aws:bedrock-agentcore:${region}:${account}:gateway/*` },
        },
      }),
    });
    waitTimesFn.grantInvoke(gatewayRole);
    rankFn.grantInvoke(gatewayRole);
    gatewayRole.addToPolicy(new iam.PolicyStatement({
      sid: "WorkloadIdentityToken",
      actions: ["bedrock-agentcore:GetWorkloadAccessToken"],
      resources: [
        `arn:aws:bedrock-agentcore:${region}:${account}:workload-identity-directory/default`,
        `arn:aws:bedrock-agentcore:${region}:${account}:workload-identity-directory/default/workload-identity/*`,
      ],
    }));
    gatewayRole.addToPolicy(new iam.PolicyStatement({
      sid: "MapsApiKeyOnly",
      actions: ["bedrock-agentcore:GetResourceApiKey"],
      resources: [
        `arn:aws:bedrock-agentcore:${region}:${account}:token-vault/default`,
        mapsKeyProviderArn,
        `arn:aws:bedrock-agentcore:${region}:${account}:workload-identity-directory/default`,
        `arn:aws:bedrock-agentcore:${region}:${account}:workload-identity-directory/default/workload-identity/*`,
      ],
    }));
    gatewayRole.addToPolicy(new iam.PolicyStatement({
      sid: "MapsApiKeySecret",
      actions: ["secretsmanager:GetSecretValue"],
      resources: [mapsKeySecretArn],
    }));

    // ---------- AgentCore Policy engine + Gateway ----------
    const policyEngine = new ac.CfnPolicyEngine(this, "PolicyEngine", {
      name: "ed_finder_policy_engine",
      description: "ED Finder - Cedar policies for ed-finder-gateway tool calls",
    });

    gatewayRole.addToPolicy(new iam.PolicyStatement({
      sid: "PolicyEngineConfiguration",
      actions: ["bedrock-agentcore:GetPolicyEngine"],
      resources: [policyEngine.attrPolicyEngineArn],
    }));
    gatewayRole.addToPolicy(new iam.PolicyStatement({
      sid: "PolicyEngineAuthorization",
      actions: ["bedrock-agentcore:AuthorizeAction", "bedrock-agentcore:PartiallyAuthorizeActions"],
      resources: [
        policyEngine.attrPolicyEngineArn,
        // The gateway id is not known until the gateway exists, and the gateway needs this role first.
        `arn:aws:bedrock-agentcore:${region}:${account}:gateway/*`,
      ],
    }));

    const gateway = new ac.CfnGateway(this, "Gateway", {
      name: "ed-finder-gateway",
      description: "ED Finder - single MCP endpoint for the agent's tools",
      authorizerType: "AWS_IAM",
      protocolType: "MCP",
      roleArn: gatewayRole.roleArn,
      policyEngineConfiguration: { arn: policyEngine.attrPolicyEngineArn, mode: "ENFORCE" },
    });
    gateway.node.addDependency(gatewayRole);

    const traceHeaders = { allowedRequestHeaders: ["traceparent"] };
    const lambdaTarget = (id: string, name: string, fn: lambda.IFunction, tools: ac.CfnGatewayTarget.ToolDefinitionProperty[]) =>
      new ac.CfnGatewayTarget(this, id, {
        gatewayIdentifier: gateway.attrGatewayIdentifier,
        name,
        targetConfiguration: { mcp: { lambda: { lambdaArn: fn.functionArn, toolSchema: { inlinePayload: tools } } } },
        credentialProviderConfigurations: [{ credentialProviderType: "GATEWAY_IAM_ROLE" }],
        metadataConfiguration: traceHeaders,
      });

    const serviceAreaTarget = lambdaTarget("ServiceAreaTarget", TARGETS.serviceArea, waitTimesFn, SERVICE_AREA_TOOLS);
    const rankingTarget = lambdaTarget("RankingTarget", TARGETS.ranking, rankFn, RANK_TOOLS);

    const mapsKeyCredential = (parameterName: string): ac.CfnGatewayTarget.CredentialProviderConfigurationProperty => ({
      credentialProviderType: "API_KEY",
      credentialProvider: {
        apiKeyCredentialProvider: { providerArn: mapsKeyProviderArn, credentialLocation: "HEADER", credentialParameterName: parameterName },
      },
    });

    const routesTarget = new ac.CfnGatewayTarget(this, "RoutesMatrixTarget", {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      name: TARGETS.routesMatrix,
      description: "Google Routes API computeRouteMatrix - driving with traffic, 1 origin, up to 10 destinations",
      targetConfiguration: { mcp: { openApiSchema: { inlinePayload: ROUTES_MATRIX_OPENAPI } } },
      credentialProviderConfigurations: [mapsKeyCredential("X-Goog-Api-Key")],
    });

    const mapsMcpTarget = new ac.CfnGatewayTarget(this, "GoogleMapsMcpTarget", {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      name: TARGETS.googleMapsMcp,
      description: "Google Maps Experience agent tools MCP server - only search_places is permitted by Policy",
      targetConfiguration: { mcp: { mcpServer: { endpoint: "https://mapstools.googleapis.com/mcp" } } },
      credentialProviderConfigurations: [mapsKeyCredential("X-Goog-Api-Key")],
    });
    for (const t of [serviceAreaTarget, rankingTarget, routesTarget, mapsMcpTarget]) t.node.addDependency(gatewayRole);

    const policies = cedarPolicies(gateway.attrGatewayArn).map((p, i) => {
      const pol = new ac.CfnPolicy(this, `Policy${i}`, {
        name: p.name,
        policyEngineId: policyEngine.attrPolicyEngineId,
        definition: { cedar: { statement: p.statement } },
        description: `ED Finder - ${p.name.replace(/_/g, " ")}`,
        ...(p.ignoreFindings ? { validationMode: "IGNORE_ALL_FINDINGS" } : {}),
      });
      // A policy is validated against the actions the Gateway knows. The tools of the MCP-server and OpenAPI
      // targets are only known once those targets are ready, so the policies wait for every target.
      pol.node.addDependency(gateway);
      for (const t of [serviceAreaTarget, rankingTarget, routesTarget, mapsMcpTarget]) pol.node.addDependency(t);
      return pol;
    });

    // ---------- Gateway trace delivery (Requirement 17.2, 17.3) ----------
    // Gateway and Policy spans go to aws/spans (Transaction Search, stack ed-finder-tracing). Traces only:
    // the Gateway's APPLICATION_LOGS carry request and response bodies, which include the User_Location.
    const gatewayTraces = new logs.CfnDeliverySource(this, "GatewayTracesSource", {
      name: "ed-finder-gateway-traces",
      logType: "TRACES",
      resourceArn: gateway.attrGatewayArn,
    });
    const xrayDestination = new logs.CfnDeliveryDestination(this, "GatewayTracesDestination", {
      name: "ed-finder-gateway-traces-xray",
      deliveryDestinationType: "XRAY",
    });
    const gatewayTraceDelivery = new logs.CfnDelivery(this, "GatewayTracesDelivery", {
      deliverySourceName: gatewayTraces.name,
      deliveryDestinationArn: xrayDestination.attrArn,
    });
    gatewayTraceDelivery.node.addDependency(gatewayTraces, xrayDestination);

    // ---------- Harness execution role ----------
    const harnessRole = new iam.Role(this, "HarnessRole", {
      roleName: "ed-finder-harness-role",
      description: "ED Finder - AgentCore harness execution role",
      assumedBy: new iam.ServicePrincipal("bedrock-agentcore.amazonaws.com", {
        conditions: {
          StringEquals: { "aws:SourceAccount": account },
          // Documented pattern. The harness is validated and run through AgentCore Runtime, so `harness/*` fails role validation.
          ArnLike: { "aws:SourceArn": `arn:aws:bedrock-agentcore:${region}:${account}:*` },
        },
      }),
    });
    harnessRole.addToPolicy(new iam.PolicyStatement({
      sid: "AuHaikuOnly",
      actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      resources: [
        `arn:aws:bedrock:${region}:${account}:inference-profile/${MODEL_PROFILE_ID}`,
        `arn:aws:bedrock:ap-southeast-*::foundation-model/${FOUNDATION_MODEL_ID}`,
      ],
    }));
    harnessRole.addToPolicy(new iam.PolicyStatement({
      sid: "InvokeThisGateway",
      actions: ["bedrock-agentcore:InvokeGateway"],
      resources: [gateway.attrGatewayArn],
    }));
    harnessRole.addToPolicy(new iam.PolicyStatement({
      sid: "ManagedImagePull",
      actions: ["ecr-public:GetAuthorizationToken", "sts:GetServiceBearerToken"],
      resources: ["*"],
    }));
    harnessRole.addToPolicy(new iam.PolicyStatement({
      sid: "Tracing",
      actions: ["xray:PutTraceSegments", "xray:PutTelemetryRecords", "xray:GetSamplingRules", "xray:GetSamplingTargets"],
      resources: ["*"],
    }));
    harnessRole.addToPolicy(new iam.PolicyStatement({
      sid: "RuntimeLogs",
      actions: ["logs:CreateLogGroup", "logs:DescribeLogStreams", "logs:CreateLogStream", "logs:PutLogEvents"],
      resources: [
        `arn:aws:logs:${region}:${account}:log-group:/aws/bedrock-agentcore/runtimes/*`,
        `arn:aws:logs:${region}:${account}:log-group:/aws/bedrock-agentcore/runtimes/*:log-stream:*`,
      ],
    }));
    harnessRole.addToPolicy(new iam.PolicyStatement({
      sid: "DescribeLogGroups",
      actions: ["logs:DescribeLogGroups"],
      resources: [`arn:aws:logs:${region}:${account}:log-group:*`],
    }));
    harnessRole.addToPolicy(new iam.PolicyStatement({
      sid: "AgentCoreMetrics",
      actions: ["cloudwatch:PutMetricData"],
      resources: ["*"],
      conditions: { StringEquals: { "cloudwatch:namespace": "bedrock-agentcore" } },
    }));
    harnessRole.addToPolicy(new iam.PolicyStatement({
      sid: "WorkloadIdentity",
      actions: ["bedrock-agentcore:GetWorkloadAccessToken", "bedrock-agentcore:GetWorkloadAccessTokenForJWT"],
      resources: [
        `arn:aws:bedrock-agentcore:${region}:${account}:workload-identity-directory/default`,
        `arn:aws:bedrock-agentcore:${region}:${account}:workload-identity-directory/default/workload-identity/harness_${HARNESS_NAME}-*`,
      ],
    }));
    harnessRole.addToPolicy(new iam.PolicyStatement({
      sid: "NoRoleSwitching",
      effect: iam.Effect.DENY,
      actions: ["sts:AssumeRole"],
      resources: ["*"],
    }));

    // ---------- AgentCore harness ----------
    const harness = new ac.CfnHarness(this, "Harness", {
      harnessName: HARNESS_NAME,
      executionRoleArn: harnessRole.roleArn,
      // 1024 was too small: the rank_candidates call for 9 WA candidates hit max_tokens (live check 2026-12-06).
      model: { bedrockModelConfig: { modelId: MODEL_PROFILE_ID, maxTokens: 4096, temperature: 0, apiFormat: "converse_stream" } },
      systemPrompt: [{ text: SYSTEM_PROMPT }],
      tools: [{
        type: "agentcore_gateway",
        name: GATEWAY_TOOL_NAME,
        config: { agentCoreGateway: { gatewayArn: gateway.attrGatewayArn, outboundAuth: { awsIam: {} } } },
      }],
      allowedTools: [
        `@${GATEWAY_TOOL_NAME}/${TARGETS.serviceArea}___*`,
        `@${GATEWAY_TOOL_NAME}/${TARGETS.ranking}___*`,
        `@${GATEWAY_TOOL_NAME}/${TARGETS.routesMatrix}___*`,
        `@${GATEWAY_TOOL_NAME}/${TARGETS.googleMapsMcp}___search_places`,
      ],
      memory: { disabled: {} },
      maxIterations: 8,
      maxTokens: 4096,
      timeoutSeconds: 20,
      environmentVariables: { PROMPT_VERSION },
    });
    harness.node.addDependency(harnessRole);
    harness.node.addDependency(serviceAreaTarget, rankingTarget, routesTarget, mapsMcpTarget);
    // Policies fail fast at validation. Creating them first stops a policy failure from rolling back while the
    // harness is still CREATING, which leaves the stack in ROLLBACK_FAILED.
    harness.node.addDependency(...policies);

    const liveEndpoint = new ac.CfnHarnessEndpoint(this, "HarnessLive", {
      harnessId: harness.attrHarnessId,
      endpointName: "live",
      description: "ED Finder - endpoint the Search API invokes; repoint to roll back",
      targetVersion: harness.attrVersion,
    });

    // ---------- Decision records ----------
    const decisionLogs = new logs.LogGroup(this, "DecisionLogs", {
      logGroupName: "/ed-finder/decisions",
      retention: logs.RetentionDays.ONE_YEAR,
      encryptionKey: key,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ---------- Amplify Gen 3 environment roles (one per environment, full mode) ----------
    const appRoles: Record<string, iam.Role> = {};
    for (const env of ["preview", "production"] as const) {
      const envArn = `arn:aws:amplifygen3:${region}:${account}:app/${amplifyApp}/environment/${env}`;
      const role = new iam.Role(this, `AppRole-${env}`, {
        roleName: `ed-finder-app-role-${env}`,
        description: `ED Finder - Amplify Gen 3 ${env} environment role (least privilege)`,
        assumedBy: new iam.ServicePrincipal("amplifygen3.amazonaws.com", {
          conditions: { StringEquals: { "aws:SourceAccount": account, "aws:SourceArn": envArn } },
        }),
      });
      // The Search API calls the Gateway tools itself (design decision 2026-12-06); it no longer invokes the harness.
      role.addToPolicy(new iam.PolicyStatement({
        sid: "InvokeEdFinderGatewayOnly",
        actions: ["bedrock-agentcore:InvokeGateway"],
        resources: [gateway.attrGatewayArn],
      }));
      role.addToPolicy(new iam.PolicyStatement({
        sid: "RateLimitAndQuotaCountersOnly",
        actions: ["dynamodb:GetItem", "dynamodb:UpdateItem"],
        resources: [table.tableArn],
        conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["rate#*", "quota#*"] } },
      }));
      role.addToPolicy(new iam.PolicyStatement({
        sid: "GeocodeManualEntry",
        actions: ["geo-places:Geocode"],
        resources: [`arn:aws:geo-places:${region}::provider/default`],
      }));
      role.addToPolicy(new iam.PolicyStatement({
        sid: "WriteDecisionRecords",
        actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
        resources: [decisionLogs.logGroupArn, `${decisionLogs.logGroupArn}:log-stream:*`],
      }));
      role.addToPolicy(new iam.PolicyStatement({
        sid: "EdFinderMetricsOnly",
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: { StringEquals: { "cloudwatch:namespace": METRIC_NS } },
      }));
      role.addToPolicy(new iam.PolicyStatement({
        sid: "Tracing",
        actions: ["xray:PutTraceSegments", "xray:PutTelemetryRecords"],
        resources: ["*"],
      }));
      role.addToPolicy(new iam.PolicyStatement({
        sid: "AmplifyPushLogs",
        actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
        resources: [
          `arn:aws:logs:${region}:${account}:log-group:/aws/amplifygen3/${amplifyApp}/build:log-stream:*`,
          `arn:aws:logs:${region}:${account}:log-group:/aws/amplifygen3/${amplifyApp}/${env}/runtime-logs.local:log-stream:*`,
        ],
      }));
      role.addToPolicy(new iam.PolicyStatement({
        sid: "AmplifyCreateLogGroups",
        actions: ["logs:CreateLogGroup"],
        resources: [
          `arn:aws:logs:${region}:${account}:log-group:/aws/amplifygen3/${amplifyApp}/build:*`,
          `arn:aws:logs:${region}:${account}:log-group:/aws/amplifygen3/${amplifyApp}/${env}/runtime-logs.local:*`,
        ],
      }));
      role.addToPolicy(new iam.PolicyStatement({
        sid: "AmplifyCacheInvalidation",
        actions: ["amplifygen3:StartCacheRevalidation", "amplifygen3:ResetCache"],
        resources: [`${envArn}/deployment/*`],
      }));
      appRoles[env] = role;
    }

    // ---------- Auditor policy (attach to an IAM Identity Center permission set that requires MFA) ----------
    const auditorPolicy = new iam.ManagedPolicy(this, "AuditorPolicy", {
      managedPolicyName: "ed-finder-auditor",
      description: "ED Finder - read-only access to agent traces and decision records for explainability investigations",
      statements: [
        new iam.PolicyStatement({
          sid: "ReadTracesAndDecisions",
          actions: ["logs:StartQuery", "logs:GetQueryResults", "logs:StopQuery", "logs:FilterLogEvents", "logs:GetLogEvents", "logs:DescribeLogStreams"],
          resources: [
            `arn:aws:logs:${region}:${account}:log-group:aws/spans:*`,
            `arn:aws:logs:${region}:${account}:log-group:/aws/bedrock-agentcore/runtimes/*`,
            `${decisionLogs.logGroupArn}`,
            `${decisionLogs.logGroupArn}:*`,
          ],
        }),
        new iam.PolicyStatement({ sid: "ListLogGroups", actions: ["logs:DescribeLogGroups", "logs:DescribeQueries"], resources: ["*"] }),
        new iam.PolicyStatement({ sid: "DecryptTraces", actions: ["kms:Decrypt"], resources: [key.keyArn] }),
        new iam.PolicyStatement({
          sid: "ReadXRay",
          actions: ["xray:BatchGetTraces", "xray:GetTraceSummaries", "xray:GetTraceGraph", "xray:GetIndexingRules"],
          resources: ["*"],
        }),
      ],
    });

    // ---------- Alerts ----------
    const alerts = new sns.Topic(this, "Alerts", {
      topicName: "ed-finder-alerts",
      displayName: "ED Finder alerts",
      masterKey: key,
      enforceSSL: true,
    });
    alerts.addSubscription(new subs.EmailSubscription(alertEmail));
    alerts.addToResourcePolicy(new iam.PolicyStatement({
      sid: "AllowBudgets",
      principals: [new iam.ServicePrincipal("budgets.amazonaws.com")],
      actions: ["sns:Publish"],
      resources: [alerts.topicArn],
      conditions: { StringEquals: { "aws:SourceAccount": account } },
    }));
    const notify = new cwActions.SnsAction(alerts);

    const metric = (name: string, statistic: string, period: Duration, dimensionsMap?: Record<string, string>) =>
      new cw.Metric({ namespace: METRIC_NS, metricName: name, statistic, period, dimensionsMap });

    new cw.Alarm(this, "MapsQuota80", {
      alarmName: "ed-finder-maps-quota-80",
      alarmDescription: `Google Maps calls reached 80% of the daily quota (${dailyMapsQuota})`,
      metric: metric("MapsCalls", "Sum", Duration.days(1)),
      threshold: Math.ceil(dailyMapsQuota * 0.8),
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(notify);

    new cw.Alarm(this, "WaSourceFailure", {
      alarmName: "ed-finder-source-failure-wa-health-ed-live",
      alarmDescription: "WA Health ED live activity page failed to fetch or parse 3 or more times in 15 minutes",
      metric: metric("WaitTimeSourceFailure", "Sum", Duration.minutes(15), { SourceId: "wa-health-ed-live" }),
      threshold: 3,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(notify);

    new cw.Alarm(this, "LatencyP95", {
      alarmName: "ed-finder-latency-p95",
      alarmDescription: "Search API p95 latency above 5 seconds",
      metric: metric("SearchLatency", "p95", Duration.minutes(5)),
      threshold: 5000,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 5,
      datapointsToAlarm: 3,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(notify);

    new budgets.CfnBudget(this, "MonthlyBudget", {
      budget: {
        budgetName: "ed-finder-monthly",
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: monthlyBudgetUsd, unit: "USD" },
      },
      notificationsWithSubscribers: [{
        notification: { notificationType: "FORECASTED", comparisonOperator: "GREATER_THAN", threshold: 100, thresholdType: "PERCENTAGE" },
        subscribers: [{ subscriptionType: "SNS", address: alerts.topicArn }, { subscriptionType: "EMAIL", address: alertEmail }],
      }],
    });

    // ---------- Outputs ----------
    new CfnOutput(this, "HarnessArn", { value: harness.attrArn });
    new CfnOutput(this, "HarnessId", { value: harness.attrHarnessId });
    new CfnOutput(this, "HarnessLiveEndpointArn", { value: liveEndpoint.attrArn });
    new CfnOutput(this, "GatewayArn", { value: gateway.attrGatewayArn });
    new CfnOutput(this, "GatewayUrl", { value: gateway.attrGatewayUrl });
    new CfnOutput(this, "StateTableName", { value: table.tableName });
    new CfnOutput(this, "DecisionLogGroup", { value: decisionLogs.logGroupName });
    new CfnOutput(this, "TracesKeyArn", { value: key.keyArn });
    new CfnOutput(this, "AppRolePreviewArn", { value: appRoles.preview!.roleArn });
    new CfnOutput(this, "AppRoleProductionArn", { value: appRoles.production!.roleArn });
    new CfnOutput(this, "AuditorPolicyArn", { value: auditorPolicy.managedPolicyArn });
    new CfnOutput(this, "PromptVersion", { value: PROMPT_VERSION });


    // ---------- cdk-nag acknowledgements, scoped to the construct that needs each one ----------
    const ack = (c: Construct, id: string, reason: string) => Validations.of(c).acknowledge({ id, reason });
    for (const fn of [waitTimesFn, rankFn]) {
      ack(fn.role!, "AwsSolutions-IAM5", "Resource * only for X-Ray PutTraceSegments/PutTelemetryRecords (no resource-level permissions); log-stream ARNs are created at runtime.");
    }
    ack(waitTimesFn.role!, "AwsSolutions-IAM5[Resource::<ConfigBucket2112C5EC.Arn>/registry/*]", "Read-only s3:GetObject on the registry prefix; registry files are versioned under it.");
    ack(gatewayRole, "AwsSolutions-IAM5", "Lambda version qualifiers (:*) from grantInvoke; AgentCore workload identities are service-generated per gateway; the Secrets Manager suffix is service-generated for the Maps key.");
    ack(harnessRole, "AwsSolutions-IAM5", "Runtime log group, workload identity and runtime ids are generated by AgentCore; foundation-model ARN pattern covers the Australian regions the au. profile routes to; X-Ray, ECR Public token and namespace-conditioned PutMetricData have no resource-level scoping.");
    for (const r of Object.values(appRoles)) {
      ack(r, "AwsSolutions-IAM5", "Log-stream and deployment ids are generated by Amplify Gen 3 at runtime; X-Ray and namespace-conditioned PutMetricData have no resource-level scoping.");
    }
    ack(auditorPolicy, "AwsSolutions-IAM5", "Read-only access to service-named trace log groups (aws/spans, AgentCore runtimes) and the decision record streams; describe actions need *.");
    for (const child of this.node.children) {
      if (child.node.id.startsWith("Custom::CDKBucketDeployment")) {
        ack(child, "AwsSolutions-IAM4", "CDK-managed BucketDeployment helper uses AWSLambdaBasicExecutionRole.");
        ack(child, "AwsSolutions-IAM5", "CDK-managed BucketDeployment helper copies the registry asset from the CDK assets bucket.");
        ack(child, "AwsSolutions-L1", "CDK-managed BucketDeployment helper runtime is chosen by aws-cdk-lib.");
      }
    }
  }
}
