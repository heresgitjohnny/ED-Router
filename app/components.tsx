import type { CandidateView } from "@lib/schemas";
import { distance, localTime, minutes, restrictionLabel, waitMeasure } from "@lib/format";

/** Default before a search returns a number (Requirement 10.4). */
export const FALLBACK_NUMBER = "112";

/** Emergency_Call_Button: a fixed bar on every screen, visible without scrolling (Requirement 10.1 to 10.4). */
export function EmergencyBar({ number, isFallback, primary = false }: { number: string; isFallback: boolean; primary?: boolean }) {
  return (
    <header className={primary ? "emergency emergency-primary" : "emergency"}>
      <a className="emergency-call" href={`tel:${number}`} aria-label={`Call emergency services on ${number}`}>
        Emergency? Call {number}
      </a>
      {isFallback ? <p className="emergency-note">Use your local emergency number if it is different.</p> : null}
    </header>
  );
}

/** Disclaimer (Requirement 10.5, 10.6). Same size as body text. */
export function Disclaimer({ number }: { number: string }) {
  return (
    <p className="disclaimer">
      ED Finder does not give medical advice. In a life-threatening emergency, call {number} now. Do not drive yourself.
    </p>
  );
}

/** Privacy statement link on every screen (Requirement 13.7). */
export function Footer() {
  return (
    <footer className="footer">
      <a href="/privacy">Privacy</a>
    </footer>
  );
}

/** "Google Maps" attribution text (Requirement 16.1, 16.3): unmodified, one line, untranslated, weight 400. */
export function GoogleMapsText() {
  return <span translate="no" className="gmp-attribution">Google Maps</span>;
}

/** Place links after global-mode EDs, from search_places results only (Requirement 16.2, 16.4). */
export function PlaceAttribution({ places }: { places: { title: string; url: string }[] }) {
  if (places.length === 0) return null;
  return (
    <section className="google-box" aria-label="Sources from Google Maps">
      <p className="small">
        Places from <GoogleMapsText />:
      </p>
      <ul className="plain">
        {places.map((p) => (
          <li key={p.url}>
            <a href={p.url} rel="noopener noreferrer" target="_blank">{p.title}</a>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Figures for one ED. Every time is in whole minutes (Requirement 11.5). */
export function Figures({ ed, unitSystem }: { ed: CandidateView; unitSystem: "metric" | "imperial" }) {
  const restricted = restrictionLabel(ed.restriction);
  return (
    <dl className="figures">
      {restricted ? (
        <div className="restricted"><dt className="sr-only">Serves</dt><dd>{restricted}</dd></div>
      ) : null}
      {ed.source === "government" ? (
        <div>
          <dt>Wait</dt>
          <dd>
            {ed.waitMinutes !== null ? `${minutes(ed.waitMinutes)} (${waitMeasure(ed.waitBasis)})` : "Wait time not available"}
            {ed.waitMinutes !== null && ed.waitPublishedAt ? <span className="small"> updated {localTime(ed.waitPublishedAt)}</span> : null}
          </dd>
        </div>
      ) : null}
      <div>
        <dt>Drive</dt>
        <dd>
          {ed.travelMinutes !== null ? minutes(ed.travelMinutes) : "Travel time not available"}
          {ed.distanceMeters !== null ? <span className="small"> ({distance(ed.distanceMeters, unitSystem)})</span> : null}
        </dd>
      </div>
      {ed.totalMinutes !== null ? (
        <div><dt>Total</dt><dd>about {minutes(ed.totalMinutes)}</dd></div>
      ) : null}
    </dl>
  );
}
