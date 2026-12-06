import * as cheerio from "cheerio";
import type { WaitTimeRecord } from "../../../lib/schemas";
import type { ParseContext, ParseResult, WaitTimeParser } from "./types";

/**
 * WA Health "Emergency department live activity".
 * https://www.health.wa.gov.au/reports-and-publications/emergency-department-activity/data?report=ed_activity_now
 * Publishes the triage category 4 average waiting time (minutes) per Perth metropolitan public ED,
 * with one page timestamp in Perth time (UTC+08:00, no daylight saving).
 */
export const SOURCE_ID = "wa-health-ed-live";
const PERTH_OFFSET = "+08:00";

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

/** "Saturday, 05 December 2026 09:05 PM" -> "2026-12-05T21:05:00+08:00" */
export function parseWaTimestamp(text: string): string | null {
  const m = /figures at\s+\w+,\s+(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*([AP]M)/i.exec(text);
  if (!m) return null;
  const [, dd, monthName, yyyy, hh, mi, ampm] = m as unknown as [string, string, string, string, string, string, string];
  const month = MONTHS[monthName.toLowerCase()];
  let hour = Number(hh);
  const minute = Number(mi);
  const day = Number(dd);
  if (!month || hour < 1 || hour > 12 || minute > 59 || day < 1 || day > 31) return null;
  if (ampm.toUpperCase() === "PM" && hour !== 12) hour += 12;
  if (ampm.toUpperCase() === "AM" && hour === 12) hour = 0;
  const pad = (n: number) => String(n).padStart(2, "0");
  const iso = `${yyyy}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00${PERTH_OFFSET}`;
  const check = new Date(iso);
  // Reject impossible dates such as 31 February.
  const perth = new Date(check.getTime() + 8 * 3600_000);
  if (Number.isNaN(check.getTime()) || perth.getUTCDate() !== day || perth.getUTCMonth() + 1 !== month) return null;
  return iso;
}

/** Whole minutes from a cell. Accepts "77", "1 hr 25 min", "1h 5m". Rounds partial minutes up. */
export function parseMinutes(text: string): number | null {
  const t = text.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(t)) return Math.ceil(Number(t));
  const hm = /^(?:(\d+)\s*(?:h|hr|hrs|hour|hours))?\s*(?:(\d+)\s*(?:m|min|mins|minute|minutes))?$/.exec(t);
  if (hm && (hm[1] || hm[2])) return Number(hm[1] ?? 0) * 60 + Number(hm[2] ?? 0);
  return null;
}

const normalizeKey = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

export const waHealthEdLiveParser: WaitTimeParser = {
  sourceId: SOURCE_ID,
  parse(body: string, ctx: ParseContext): ParseResult {
    const fail = (message: string): ParseResult => ({ ok: false, error: { sourceId: ctx.sourceId, message } });
    let $: cheerio.CheerioAPI;
    try {
      $ = cheerio.load(body);
    } catch {
      return fail("content is not HTML");
    }

    const header = $(".ph-head3").first().text();
    const publishedAt = parseWaTimestamp(header);
    if (!publishedAt) return fail("page timestamp not found in .ph-head3");

    const rows = $("table.rg-table tbody tr");
    if (rows.length === 0) return fail("table.rg-table has no rows");

    const byKey = new Map(
      ctx.eds.flatMap((ed) => {
        const key = ed.sourceKeys[ctx.sourceId];
        return key ? [[normalizeKey(key), ed] as const] : [];
      }),
    );

    const records: WaitTimeRecord[] = [];
    let parsedRows = 0;
    rows.each((_, tr) => {
      const cells = $(tr).find("td");
      const name = cells.first().text().replace(/\s+/g, " ").trim();
      const waitCell = $(tr).find('td[data-title="T4 ave wait mins"]');
      if (!name || waitCell.length === 0) return;
      parsedRows++;
      const ed = byKey.get(normalizeKey(name));
      if (!ed) {
        ctx.onUnknownRow?.(name);
        return;
      }
      records.push({
        edId: ed.edId,
        name: ed.name,
        address: ed.address,
        lat: ed.lat,
        lng: ed.lng,
        waitMinutes: parseMinutes(waitCell.text()),
        waitBasis: "triage4_average",
        restriction: ed.restriction,
        publishedAt,
        sourceId: ctx.sourceId,
      });
    });

    if (parsedRows === 0) return fail("no rows with a hospital name and a T4 ave wait mins cell");
    return { ok: true, records };
  },
};
