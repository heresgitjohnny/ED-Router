import { z } from "zod";
import { WaitTimeRecordSchema, type WaitTimeRecord } from "./schemas";

/** Wait_Time_Formatter (Requirement 5.6). Versioned JSON with fields in a fixed order. */
const FIELD_ORDER = [
  "edId", "name", "address", "lat", "lng", "waitMinutes", "waitBasis", "restriction", "publishedAt", "sourceId",
] as const satisfies readonly (keyof WaitTimeRecord)[];

const EnvelopeSchema = z.object({ v: z.literal(1), records: z.array(WaitTimeRecordSchema) }).strict();

export function serialize(records: readonly WaitTimeRecord[]): string {
  const ordered = records.map((r) => Object.fromEntries(FIELD_ORDER.map((k) => [k, r[k]])));
  return JSON.stringify({ v: 1, records: ordered });
}

export function deserialize(text: string): WaitTimeRecord[] {
  const parsed = EnvelopeSchema.parse(JSON.parse(text));
  return parsed.records;
}
