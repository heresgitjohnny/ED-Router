/**
 * Search API configuration from the Amplify Gen 3 environment (task 12.3).
 * ED_FINDER_RATE_LIMIT_SALT is an Amplify secret. Nothing here is sent to the client.
 */
export type SearchConfig = {
  region: string;
  /** ed-finder-backend output GatewayUrl. */
  gatewayUrl: string;
  stateTable: string;
  decisionLogGroup: string;
  allowedOrigins: string[];
  dailyMapsQuota: number;
  rateLimitSalt: string;
};

let cached: SearchConfig | null = null;

export function searchConfig(): SearchConfig {
  if (cached) return cached;
  const env = process.env;
  const required = (name: string) => {
    const v = env[name];
    if (!v) throw new Error(`missing configuration ${name}`);
    return v;
  };
  const gatewayUrl = required("ED_FINDER_GATEWAY_URL");
  if (!/^https:\/\/[a-z0-9-]+\.gateway\.bedrock-agentcore\.[a-z0-9-]+\.amazonaws\.com\/mcp$/.test(gatewayUrl)) {
    throw new Error("ED_FINDER_GATEWAY_URL is not an AgentCore Gateway MCP URL");
  }
  const quota = Number(env.ED_FINDER_DAILY_MAPS_QUOTA ?? "500");
  cached = {
    region: env.AWS_REGION ?? "ap-southeast-2",
    gatewayUrl,
    stateTable: env.ED_FINDER_STATE_TABLE ?? "ed-finder-state",
    decisionLogGroup: env.ED_FINDER_DECISION_LOG_GROUP ?? "/ed-finder/decisions",
    allowedOrigins: required("ED_FINDER_ALLOWED_ORIGINS").split(",").map((s) => s.trim()).filter(Boolean),
    dailyMapsQuota: Number.isFinite(quota) && quota >= 0 ? quota : 500,
    rateLimitSalt: required("ED_FINDER_RATE_LIMIT_SALT"),
  };
  return cached;
}
