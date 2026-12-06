/** Directions_Launcher (Requirement 9; design section 1). Pure, so it is safe to use on the server and the client. */

export type Platform = "ios" | "android" | "other";

export type Destination = { lat: number; lng: number; name: string };

const coord = (n: number) => String(Math.round(n * 1e6) / 1e6);

/**
 * iOS: Apple Maps. Android: a geo intent, which opens the default mapping app. Other: Google Maps web directions.
 * The Google web URL takes only coordinates or a place id as the destination, so the page shows the ED's name
 * beside that link (Requirement 9.6).
 */
export function buildDirectionsUrl(platform: Platform, ed: Destination): string {
  const lat = coord(ed.lat);
  const lng = coord(ed.lng);
  const name = encodeURIComponent(ed.name);
  switch (platform) {
    case "ios":
      return `https://maps.apple.com/?daddr=${lat},${lng}&q=${name}`;
    case "android":
      return `geo:${lat},${lng}?q=${lat},${lng}(${name})`;
    default:
      return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`;
  }
}

/** Uses navigator.userAgentData.platform when present, otherwise the user agent. iPadOS reports as a Mac with touch. */
export function detectPlatform(nav: { userAgent?: string; maxTouchPoints?: number; userAgentData?: { platform?: string } }): Platform {
  const p = nav.userAgentData?.platform?.toLowerCase() ?? "";
  if (p === "android") return "android";
  if (p === "ios") return "ios";
  const ua = nav.userAgent ?? "";
  if (/android/i.test(ua)) return "android";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  if (/macintosh/i.test(ua) && (nav.maxTouchPoints ?? 0) > 1) return "ios";
  return "other";
}
