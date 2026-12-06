import { z } from "zod";
import type { Context } from "aws-lambda";
import { rankCandidates } from "../../lib/rank";
import { RestrictionSchema, WaitBasisSchema } from "../../lib/schemas";

/** Tool input from the agent, through AgentCore Gateway. Treated as untrusted. */
const CandidateSchema = z.object({
  edId: z.string().min(1).max(100),
  name: z.string().min(1).max(200),
  address: z.string().max(300).default(""),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  waitMinutes: z.number().int().min(0).max(10000).nullable().default(null),
  waitBasis: WaitBasisSchema.nullable().default(null),
  waitPublishedAt: z.string().max(40).nullable().default(null),
  stale: z.boolean().default(false),
  travelSeconds: z.number().min(0).max(86400).nullable().default(null),
  distanceMeters: z.number().min(0).nullable().default(null),
  straightLineMeters: z.number().min(0),
  restriction: RestrictionSchema.default("none"),
  source: z.enum(["government", "google"]),
});

export const RankInputSchema = z.object({
  mode: z.enum(["service_area", "global", "quota_limited"]),
  candidates: z.array(CandidateSchema).max(20),
});

export async function handler(event: unknown, context?: Context) {
  const toolName = (context?.clientContext as { custom?: Record<string, string> } | undefined)?.custom?.bedrockAgentCoreToolName;
  if (toolName && !toolName.endsWith("___rank_candidates")) {
    return { error: `unknown tool ${toolName}` };
  }
  const parsed = RankInputSchema.safeParse(event);
  if (!parsed.success) {
    return { error: "invalid input", issues: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`) };
  }
  const { mode, candidates } = parsed.data;
  return rankCandidates(mode, candidates);
}
