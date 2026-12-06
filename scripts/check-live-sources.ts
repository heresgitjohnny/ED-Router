/** Fetches each registry source once and runs its parser. Used by the daily CI contract check. */
import { readFileSync } from "node:fs";
import { validateRegistry } from "../lib/registry";
import { waHealthEdLiveParser } from "../functions/wait-times/parsers/wa-health-ed-live";

const parsers = { "wa-health-ed-live": waHealthEdLiveParser } as const;
const reg = validateRegistry(JSON.parse(readFileSync("config/registry/v1.json", "utf8")));
if (!reg.ok) throw new Error(reg.errors.join("; "));

let failed = false;
for (const area of reg.registry.serviceAreas) {
  for (const src of area.sources) {
    const res = await fetch(src.url, { headers: { "User-Agent": "ED-Finder/1.0 contract-check" }, signal: AbortSignal.timeout(10_000) });
    const unknown: string[] = [];
    const parsed = parsers[src.parser as keyof typeof parsers].parse(await res.text(), { sourceId: src.sourceId, eds: area.eds, onUnknownRow: (n) => unknown.push(n) });
    if (!parsed.ok) { failed = true; console.error(`${src.sourceId}: ${parsed.error.message}`); continue; }
    console.log(`${src.sourceId}: HTTP ${res.status}, ${parsed.records.length} EDs, published ${parsed.records[0]?.publishedAt}, unknown rows: ${unknown.length ? unknown.join(", ") : "none"}`);
    for (const r of parsed.records) console.log(`  ${r.name}: ${r.waitMinutes ?? "n/a"} min`);
    if (unknown.length) failed = true;
  }
}
process.exit(failed ? 1 : 0);
