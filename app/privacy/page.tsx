import type { Metadata } from "next";
import Link from "next/link";
import { EmergencyBar, FALLBACK_NUMBER, Footer } from "../components";

export const metadata: Metadata = { title: "Privacy - ED Finder" };

/** Privacy statement (Requirement 13.7). Server-rendered, no client JavaScript. */
export default function PrivacyPage() {
  return (
    <>
      <EmergencyBar number={FALLBACK_NUMBER} isFallback />
      <main className="main">
        <h1>Privacy</h1>
        <p>ED Finder is free and anonymous. There are no accounts, and it sets no cookies.</p>
        <h2>Your location</h2>
        <ul>
          <li>Your location, or the place you type, is used only for the search you ask for.</li>
          <li>It is sent over HTTPS to our service on AWS in Australia, and is not stored with anything that identifies you.</li>
          <li>To find emergency departments and driving times, your location is sent to Google Maps Platform.</li>
          <li>A typed place is converted to a location by Amazon Location Service.</li>
          <li>Your browser keeps nothing: we use no cookies, local storage or tracking.</li>
        </ul>
        <h2>What we keep</h2>
        <ul>
          <li>A record of each recommendation, without your location, kept for 1 year so we can explain and fix results.</li>
          <li>Technical traces of each search, which can include the location, kept encrypted for 30 days and readable only by an auditor.</li>
          <li>A one-way code made from your internet address, kept for 20 minutes, to limit each device to 10 searches in 10 minutes.</li>
        </ul>
        <h2>No medical advice</h2>
        <p>ED Finder does not give medical advice. In a life-threatening emergency, call your local emergency number.</p>
        <p><Link href="/">Back to ED Finder</Link></p>
      </main>
      <Footer />
    </>
  );
}
