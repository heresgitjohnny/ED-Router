import type { WaitTimeRecord } from "../../../lib/schemas";
import type { ParseContext, ParseResult, WaitTimeParser } from "./types";

/**
 * Queensland Health "Queensland Open Hospitals" live wait times.
 * https://openhospitals.health.qld.gov.au/facility/<slug>, one page per facility, updated every 15 to 30 minutes.
 * Publishes the median time from triage to the start of meaningful treatment for all recent patients, in minutes,
 * with a dataset timestamp in Brisbane time (UTC+10:00, no daylight saving).
 *
 * Each page embeds the facility as an object in the Next.js page data, for example
 * {"name":"Princess Alexandra Hospital (PAH)",...,"data_update_time":"Last Updated: 6 December 2026 4:45:10 PM",
 *  "wait_time_all_patients":"17 minutes","currently_closed":false,"live_data_availability":true,"mic":0,"slug":"..."}
 * `mic` 1 marks a minor injury and illness clinic, which is not an emergency department.
 *
 * The body is {"pages": {slug: html}} from the per-page fetcher in handler.ts.
 */
export const SOURCE_ID = "qld-open-hospitals";
const BRISBANE_OFFSET = "+10:00";

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

type Facility = {
  name?: unknown;
  data_update_time?: unknown;
  wait_time_all_patients?: unknown;
  currently_closed?: unknown;
  live_data_availability?: unknown;
  mic?: unknown;
  slug?: unknown;
};

/** "Last Updated: 6 December 2026 4:45:10 PM" -> "2026-12-06T16:45:10+10:00" */
export function parseQldTimestamp(text: string): string | null {
  const m = /(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)/i.exec(text);
  if (!m) return null;
  const [, dd, monthName, yyyy, hh, mi, ss, ampm] = m as unknown as [string, string, string, string, string, string, string | undefined, string];
  const month = MONTHS[monthName.toLowerCase()];
  let hour = Number(hh);
  const minute = Number(mi);
  const second = Number(ss ?? 0);
  const day = Number(dd);
  if (!month || hour < 1 || hour > 12 || minute > 59 || second > 59 || day < 1 || day > 31) return null;
  if (ampm.toUpperCase() === "PM" && hour !== 12) hour += 12;
  if (ampm.toUpperCase() === "AM" && hour === 12) hour = 0;
  const pad = (n: number) => String(n).padStart(2, "0");
  const iso = `${yyyy}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}${BRISBANE_OFFSET}`;
  const check = new Date(iso);
  const local = new Date(check.getTime() + 10 * 3600_000);
  if (Number.isNaN(check.getTime()) || local.getUTCDate() !== day || local.getUTCMonth() + 1 !== month) return null;
  return iso;
}

/** "17 minutes", "1 minutes", "1 hour 5 minutes", "2 hours" -> whole minutes. "-" or anything else -> null. */
export function parseQldWait(text: string): number | null {
  const t = text.trim().toLowerCase();
  const m = /^(?:(\d+)\s*(?:hours?|hrs?|h))?\s*(?:(\d+)\s*(?:minutes?|mins?|m))?$/.exec(t);
  if (!m || (!m[1] && !m[2])) return null;
  return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0);
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Finds the facility object for `slug` in a page. In the HTML it sits inside a JavaScript string, so its quotes are
 * escaped; decoding it as a JSON string first undoes that escaping, and the result is the object's JSON.
 */
export function extractFacility(html: string, slug: string): Facility | null {
  // One flat object: no braces between `{"name"` and this facility's slug, so an earlier object cannot be included.
  const re = new RegExp(`\\{\\\\"name\\\\":\\\\"[^{}]*?\\\\"slug\\\\":\\\\"${escapeRegex(slug)}\\\\"\\}`);
  const m = re.exec(html);
  if (!m) return null;
  try {
    const json = JSON.parse(`"${m[0]}"`) as string;
    const o = JSON.parse(json) as Facility;
    return o && typeof o === "object" && o.slug === slug ? o : null;
  } catch {
    return null;
  }
}

export const qldOpenHospitalsParser: WaitTimeParser = {
  sourceId: SOURCE_ID,
  parse(body: string, ctx: ParseContext): ParseResult {
    const fail = (message: string): ParseResult => ({ ok: false, error: { sourceId: ctx.sourceId, message } });
    let pages: Record<string, unknown>;
    try {
      const doc = JSON.parse(body) as { pages?: unknown };
      if (!doc.pages || typeof doc.pages !== "object") return fail("body has no pages");
      pages = doc.pages as Record<string, unknown>;
    } catch {
      return fail("body is not the per-page JSON document");
    }

    const records: WaitTimeRecord[] = [];
    let found = 0;
    for (const ed of ctx.eds) {
      const slug = ed.sourceKeys[ctx.sourceId];
      const html = slug ? pages[slug] : undefined;
      if (!slug || typeof html !== "string") continue;
      const f = extractFacility(html, slug);
      if (!f) {
        ctx.onUnknownRow?.(slug);
        continue;
      }
      found++;
      if (f.mic === 1 || f.mic === true) {
        // Minor injury and illness clinic, not an emergency department. The registry should not list it.
        ctx.onUnknownRow?.(slug);
        continue;
      }
      const publishedAt = typeof f.data_update_time === "string" ? parseQldTimestamp(f.data_update_time) : null;
      if (!publishedAt) {
        ctx.onUnknownRow?.(slug);
        continue;
      }
      const open = f.currently_closed !== true && f.live_data_availability !== false;
      records.push({
        edId: ed.edId,
        name: ed.name,
        address: ed.address,
        lat: ed.lat,
        lng: ed.lng,
        waitMinutes: open && typeof f.wait_time_all_patients === "string" ? parseQldWait(f.wait_time_all_patients) : null,
        waitBasis: "median_all_patients",
        restriction: ed.restriction,
        publishedAt,
        sourceId: ctx.sourceId,
      });
    }
    if (found === 0) return fail("no facility data found in any page");
    return { ok: true, records };
  },
};
