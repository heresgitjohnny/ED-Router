import { createHmac } from "node:crypto";

/** Requirement 14.3: 10 requests per client per 10-minute window. */
export const RATE_LIMIT = 10;
export const WINDOW_SECONDS = 600;

/** HMAC of the client IP, so neither the IP nor a reversible form of it is stored (Requirement 13.3). */
export function clientKey(salt: string, clientIp: string): string {
  return createHmac("sha256", salt).update(clientIp).digest("hex");
}

/**
 * Client address for the rate limiter.
 *
 * On Amplify Gen 3, CloudFront sets `cloudfront-viewer-address` to "<ip>:<port>" and replaces any value the client
 * sends (checked on the preview environment, 2026-12-06). The first X-Forwarded-For entry is whatever the client
 * sent, with the real address appended after it, so it must not be trusted there.
 * X-Forwarded-For is used only when the CloudFront header is absent, which happens only off Amplify (local runs).
 */
export function clientIpFrom(headers: { get(name: string): string | null }): string {
  const viewer = headers.get("cloudfront-viewer-address")?.trim();
  if (viewer) {
    const cut = viewer.lastIndexOf(":");
    const ip = (cut > 0 ? viewer.slice(0, cut) : viewer).replace(/^\[|\]$/g, "");
    if (ip && ip.length <= 64) return ip;
  }
  const first = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return first && first.length <= 64 ? first : "unknown";
}

export type RateWindow = { pk: string; windowEnd: number; ttl: number; retryAfterSeconds: number };

/** Window for a request at `nowMs`. `ttl` is window end + 10 minutes, in epoch seconds. */
export function rateWindow(key: string, nowMs: number): RateWindow {
  const nowSec = Math.floor(nowMs / 1000);
  const index = Math.floor(nowSec / WINDOW_SECONDS);
  const windowEnd = (index + 1) * WINDOW_SECONDS;
  return { pk: `rate#${key}#${index}`, windowEnd, ttl: windowEnd + 600, retryAfterSeconds: Math.max(1, windowEnd - nowSec) };
}

/** UTC day key for the daily Maps counter, and its TTL (day end + 2 days). */
export function quotaDay(nowMs: number): { pk: string; ttl: number } {
  const d = new Date(nowMs);
  const day = d.toISOString().slice(0, 10);
  const dayEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) / 1000;
  return { pk: `quota#${day}`, ttl: dayEnd + 2 * 86400 };
}

/** A search can make at most 2 Google calls (search_places + compute_route_matrix). */
export const GOOGLE_CALLS_PER_SEARCH = 2;

export function mapsAvailable(countToday: number, dailyQuota: number): boolean {
  return countToday + GOOGLE_CALLS_PER_SEARCH <= dailyQuota;
}
