import { CloudWatchClient, PutMetricDataCommand, type MetricDatum } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient, CreateLogStreamCommand, PutLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { ConditionalCheckFailedException, DynamoDBClient, GetItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { GeocodeCommand, GeoPlacesClient } from "@aws-sdk/client-geo-places";
import { PutTraceSegmentsCommand, XRayClient } from "@aws-sdk/client-xray";
import type { PlaceMatch } from "@lib/schemas";
import { RATE_LIMIT, type RateWindow } from "@lib/search/rate-limit";
import type { SearchConfig } from "./config";

/**
 * AWS calls of the Search API. Credentials come from the Amplify Gen 3 environment role (ed-finder-app-role-<env>),
 * whose policy limits each call to these resources. Clients are created once per process and reused.
 */

type Clients = {
  ddb: DynamoDBClient;
  geo: GeoPlacesClient;
  logs: CloudWatchLogsClient;
  cw: CloudWatchClient;
  xray: XRayClient;
};
let clients: Clients | null = null;

function aws(region: string): Clients {
  if (clients) return clients;
  const base = { region, maxAttempts: 2 };
  clients = {
    ddb: new DynamoDBClient(base),
    geo: new GeoPlacesClient(base),
    logs: new CloudWatchLogsClient(base),
    cw: new CloudWatchClient(base),
    xray: new XRayClient(base),
  };
  return clients;
}

/** Requirement 14.3. Returns false when the client has used its 10 requests in this window. */
export async function takeRateLimitToken(cfg: SearchConfig, w: RateWindow): Promise<boolean> {
  try {
    await aws(cfg.region).ddb.send(new UpdateItemCommand({
      TableName: cfg.stateTable,
      Key: { pk: { S: w.pk } },
      UpdateExpression: "SET #ttl = :ttl ADD n :one",
      ConditionExpression: "attribute_not_exists(n) OR n < :limit",
      ExpressionAttributeNames: { "#ttl": "ttl" },
      ExpressionAttributeValues: { ":one": { N: "1" }, ":limit": { N: String(RATE_LIMIT) }, ":ttl": { N: String(w.ttl) } },
    }));
    return true;
  } catch (e) {
    if (e instanceof ConditionalCheckFailedException) return false;
    throw e;
  }
}

export async function mapsCallsToday(cfg: SearchConfig, pk: string): Promise<number> {
  const out = await aws(cfg.region).ddb.send(new GetItemCommand({
    TableName: cfg.stateTable,
    Key: { pk: { S: pk } },
    ProjectionExpression: "#c",
    ExpressionAttributeNames: { "#c": "count" },
  }));
  const n = Number(out.Item?.count?.N ?? "0");
  return Number.isFinite(n) ? n : 0;
}

export async function addMapsCalls(cfg: SearchConfig, q: { pk: string; ttl: number }, calls: number): Promise<void> {
  if (calls <= 0) return;
  await aws(cfg.region).ddb.send(new UpdateItemCommand({
    TableName: cfg.stateTable,
    Key: { pk: { S: q.pk } },
    UpdateExpression: "SET #ttl = :ttl ADD #c :n",
    ExpressionAttributeNames: { "#ttl": "ttl", "#c": "count" },
    ExpressionAttributeValues: { ":n": { N: String(calls) }, ":ttl": { N: String(q.ttl) } },
  }));
}

/** Requirement 3.1 to 3.3. The query text is sent only to Amazon Location and is never logged. */
export async function geocode(cfg: SearchConfig, query: string, signal: AbortSignal): Promise<PlaceMatch[]> {
  const out = await aws(cfg.region).geo.send(
    new GeocodeCommand({ QueryText: query, MaxResults: 5, IntendedUse: "SingleUse" }),
    { abortSignal: signal },
  );
  const matches: PlaceMatch[] = [];
  for (const item of out.ResultItems ?? []) {
    const [lng, lat] = item.Position ?? [];
    if (typeof lat !== "number" || typeof lng !== "number") continue;
    matches.push({ label: item.Address?.Label ?? item.Title ?? "", lat, lng });
  }
  return matches.slice(0, 5);
}

const streamName = () => `search-api/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}`;
let decisionStream: string | null = null;

/** Writes one decision-record line. One log stream per process. */
export async function writeDecisionRecord(cfg: SearchConfig, record: object): Promise<void> {
  const logs = aws(cfg.region).logs;
  if (!decisionStream) {
    const name = streamName();
    await logs.send(new CreateLogStreamCommand({ logGroupName: cfg.decisionLogGroup, logStreamName: name }));
    decisionStream = name;
  }
  await logs.send(new PutLogEventsCommand({
    logGroupName: cfg.decisionLogGroup,
    logStreamName: decisionStream,
    logEvents: [{ timestamp: Date.now(), message: JSON.stringify(record) }],
  }));
}

/** Sends the route segment (lib/search/trace.ts). The app role allows xray:PutTraceSegments. */
export async function putTraceSegment(cfg: SearchConfig, document: string): Promise<void> {
  const out = await aws(cfg.region).xray.send(new PutTraceSegmentsCommand({ TraceSegmentDocuments: [document] }));
  const failed = out.UnprocessedTraceSegments?.[0];
  if (failed) throw new Error(`trace segment rejected: ${failed.ErrorCode ?? "unknown"}`);
}

/**
 * ED-Finder metrics (design section 8). PutMetricData instead of EMF: the app role allows it for this namespace only,
 * and EMF extraction from Amplify runtime logs is not confirmed.
 */
export async function putMetrics(cfg: SearchConfig, data: MetricDatum[]): Promise<void> {
  if (!data.length) return;
  await aws(cfg.region).cw.send(new PutMetricDataCommand({ Namespace: "ED-Finder", MetricData: data }));
}
