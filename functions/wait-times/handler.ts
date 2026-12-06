import { z } from "zod";
import type { Context } from "aws-lambda";
import { DynamoDBClient, ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { validateRegistry } from "../../lib/registry";
import type { Registry, RegistrySource } from "../../lib/schemas";
import { findServiceArea, type EmergencyTable } from "../../lib/service-area";
import type { CountryFeature } from "../../lib/geo";
import { getWaitTimes, type CacheStore, type Deps } from "./wait-times";
import { waHealthEdLiveParser } from "./parsers/wa-health-ed-live";
import { qldOpenHospitalsParser } from "./parsers/qld-open-hospitals";
import countriesDoc from "./data/countries-50m.geojson";
import emergencyDoc from "./data/emergency-numbers.json";

const TABLE = process.env.STATE_TABLE!;
const CONFIG_BUCKET = process.env.CONFIG_BUCKET!;
const REGISTRY_KEY = process.env.REGISTRY_KEY ?? "registry/v1.json";
const USER_AGENT = process.env.FETCH_USER_AGENT ?? "ED-Finder/1.0 (+https://edrouter.johntechnologist.com/about)";
const REGISTRY_CACHE_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 4_000;

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});
const countries = (countriesDoc as unknown as { features: CountryFeature[] }).features;
const table = emergencyDoc as unknown as EmergencyTable;
const parsers = { "wa-health-ed-live": waHealthEdLiveParser, "qld-open-hospitals": qldOpenHospitalsParser };

let registryCache: { registry: Registry; loadedAt: number } | null = null;
async function loadRegistry(): Promise<Registry> {
  if (registryCache && Date.now() - registryCache.loadedAt < REGISTRY_CACHE_MS) return registryCache.registry;
  const obj = await s3.send(new GetObjectCommand({ Bucket: CONFIG_BUCKET, Key: REGISTRY_KEY }));
  const result = validateRegistry(JSON.parse(await obj.Body!.transformToString()));
  if (!result.ok) throw new Error(`registry invalid: ${result.errors.slice(0, 3).join("; ")}`);
  registryCache = { registry: result.registry, loadedAt: Date.now() };
  return result.registry;
}

const key = (sourceId: string) => `cache#${sourceId}`;
const store: CacheStore = {
  async get(sourceId) {
    const r = await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: key(sourceId) }, ConsistentRead: true }));
    const it = r.Item;
    if (!it?.payload) return null;
    return { payload: it.payload as string, fetchedAt: it.fetchedAt as number, refreshingUntil: it.refreshing_until as number | undefined };
  },
  async tryLease(sourceId, now, leaseMs) {
    try {
      await ddb.send(new UpdateCommand({
        TableName: TABLE,
        Key: { pk: key(sourceId) },
        UpdateExpression: "SET refreshing_until = :until",
        ConditionExpression: "attribute_not_exists(refreshing_until) OR refreshing_until < :now",
        ExpressionAttributeValues: { ":until": now + leaseMs, ":now": now },
      }));
      return true;
    } catch (e) {
      if (e instanceof ConditionalCheckFailedException) return false;
      throw e;
    }
  },
  async put(sourceId, payload, fetchedAt) {
    await ddb.send(new PutCommand({ TableName: TABLE, Item: { pk: key(sourceId), payload, fetchedAt } }));
  },
};

async function fetchText(url: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<string> {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/json" },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "follow",
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`HTTP ${res.status}`);
  }
  return res.text();
}

const PAGE_CONCURRENCY = 8;
/** Total time for all pages of one per-page source, well inside the 10 s Lambda timeout. */
const PAGE_BUDGET_MS = 6_000;
const MIN_PAGE_MS = 500;

/**
 * One URL per source, or, when the URL has a `{key}` placeholder (Queensland Open Hospitals), one page per ED key.
 * Per-page sources return {"pages": {key: body}}. Pages not fetched within PAGE_BUDGET_MS are skipped. If fewer
 * than half of the pages arrive, the refresh fails and the caller falls back to the cache.
 */
async function fetchSource(source: RegistrySource, keys: readonly string[]): Promise<string> {
  if (!source.url.includes("{key}")) return fetchText(source.url);
  const pages: Record<string, string> = {};
  const queue = [...new Set(keys)];
  const deadline = Date.now() + PAGE_BUDGET_MS;
  const workers = Array.from({ length: Math.min(PAGE_CONCURRENCY, queue.length) }, async () => {
    for (let k = queue.shift(); k !== undefined; k = queue.shift()) {
      const left = deadline - Date.now();
      if (left < MIN_PAGE_MS) break;
      try {
        pages[k] = await fetchText(source.url.replace("{key}", encodeURIComponent(k)), Math.min(FETCH_TIMEOUT_MS, left));
      } catch {
        /* counted below */
      }
    }
  });
  await Promise.all(workers);
  const got = Object.keys(pages).length;
  if (got === 0 || got < keys.length / 2) throw new Error(`only ${got} of ${keys.length} pages fetched`);
  return JSON.stringify({ pages });
}

/** CloudWatch Embedded Metric Format. Never includes coordinates. */
function metric(name: string, dims: Record<string, string>) {
  console.log(JSON.stringify({
    _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: "ED-Finder", Dimensions: [Object.keys(dims)], Metrics: [{ Name: name, Unit: "Count" }] }] },
    ...dims,
    [name]: 1,
  }));
}
const log = (entry: Record<string, unknown>) => console.log(JSON.stringify(entry));

const Coords = { lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) };
const FindInput = z.object(Coords);
const WaitInput = z.object({ ...Coords, serviceAreaIds: z.array(z.string().max(50)).min(1).max(5) });

export async function handler(event: unknown, context?: Context) {
  const toolName = (context?.clientContext as { custom?: Record<string, string> } | undefined)?.custom?.bedrockAgentCoreToolName ?? "";
  const tool = toolName.split("___").pop();
  const registry = await loadRegistry();

  if (tool === "find_service_area") {
    const p = FindInput.safeParse(event);
    if (!p.success) return { error: "invalid input" };
    return findServiceArea(p.data.lat, p.data.lng, registry, countries, table);
  }
  if (tool === "get_wait_times") {
    const p = WaitInput.safeParse(event);
    if (!p.success) return { error: "invalid input" };
    const deps: Deps = { store, fetchSource, parsers, now: () => Date.now(), log, metric };
    return getWaitTimes(p.data, registry, deps);
  }
  return { error: `unknown tool ${toolName || "(none)"}` };
}
