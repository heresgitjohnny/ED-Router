import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import "./globals.css";

export const metadata: Metadata = {
  title: "ED Finder - find the emergency department you can be seen at soonest",
  description: "Free and anonymous. Combines published emergency department wait times with current driving times.",
  referrer: "no-referrer",
  robots: { index: true, follow: true },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#b00020" };

/**
 * Every page renders per request so proxy.ts can give it a fresh CSP nonce, which Next.js applies to its own
 * scripts. Reading the request headers here opts the whole tree into dynamic rendering.
 */
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  await headers();
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
