"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { CandidateView, PlaceMatch } from "@lib/schemas";
import type { NoEdFoundResponse, Notice, OkResponse } from "@lib/search/build-response";
import { buildDirectionsUrl, detectPlatform, type Platform } from "@lib/directions";
import { MAX_QUERY_LENGTH } from "@lib/limits";
import { Disclaimer, EmergencyBar, FALLBACK_NUMBER, Figures, Footer, GoogleMapsText, PlaceAttribution } from "./components";

/**
 * Web_Client (design section 1). One island for the whole flow. Holds the last User_Location in memory only:
 * no cookies, localStorage, sessionStorage or IndexedDB (Requirement 13.5).
 */

const GEO_TIMEOUT_MS = 10_000; // Requirement 2.4
const SEARCH_TIMEOUT_MS = 15_000; // Requirement 12.4

type Where = { kind: "coords"; lat: number; lng: number } | { kind: "text"; query: string };

type Screen =
  | { name: "start" }
  | { name: "locating" }
  | { name: "searching"; where: Where }
  | { name: "manual"; reason: "denied" | "unavailable" | "invalid" | "not_found" | "start" }
  | { name: "choose"; matches: PlaceMatch[] }
  | { name: "result"; result: OkResponse; where: Where }
  | { name: "no_ed"; result: NoEdFoundResponse; where: Where }
  | { name: "rate_limited" }
  | { name: "timeout"; where: Where }
  | { name: "error"; where: Where; searchReference?: string };

const NOTICE_TEXT: Record<Notice, string> = {
  wait_times_unavailable: "Official wait times are unavailable right now, so they weren't used.",
  travel_times_unavailable: "Live travel times are unavailable right now, so distance was used instead.",
  maps_quota_reached: "Live travel times are paused for today because of high demand.",
};

export default function SearchApp() {
  const [screen, setScreen] = useState<Screen>({ name: "start" });
  const [number, setNumber] = useState({ value: FALLBACK_NUMBER, isFallback: true });
  const [platform, setPlatform] = useState<Platform>("other");
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => setPlatform(detectPlatform(navigator as Navigator & { userAgentData?: { platform?: string } })), []);
  // Move focus to each new screen's heading for screen-reader users (Requirement 11.4).
  useEffect(() => heading.current?.focus(), [screen.name]);

  const search = useCallback(async (where: Where) => {
    setScreen({ name: "searching", where });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SEARCH_TIMEOUT_MS);
    try {
      const res = await fetch("/api/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(where),
        signal: ctrl.signal,
        cache: "no-store",
        credentials: "omit",
      });
      if (res.status === 429) return setScreen({ name: "rate_limited" });
      if (res.status === 400) return setScreen({ name: "manual", reason: "invalid" });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) return setScreen({ name: "error", where, searchReference: body.searchReference as string | undefined });
      switch (body.status) {
        case "choose":
          return setScreen({ name: "choose", matches: body.matches as PlaceMatch[] });
        case "not_found":
          return setScreen({ name: "manual", reason: "not_found" });
        case "no_ed_found": {
          const r = body as unknown as NoEdFoundResponse;
          setNumber({ value: r.emergencyNumber, isFallback: false });
          return setScreen({ name: "no_ed", result: r, where });
        }
        case "ok": {
          const r = body as unknown as OkResponse;
          setNumber({ value: r.emergencyNumber, isFallback: r.emergencyNumberIsFallback });
          return setScreen({ name: "result", result: r, where });
        }
        default:
          return setScreen({ name: "error", where });
      }
    } catch {
      setScreen(ctrl.signal.aborted ? { name: "timeout", where } : { name: "error", where });
    } finally {
      clearTimeout(timer);
    }
  }, []);

  /** Requirements 2.1 to 2.5. Any late position after the 10 s timeout is ignored. */
  const locate = useCallback(() => {
    if (!("geolocation" in navigator)) return setScreen({ name: "manual", reason: "unavailable" });
    setScreen({ name: "locating" });
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      setScreen({ name: "manual", reason: "unavailable" });
    }, GEO_TIMEOUT_MS);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        void search({ kind: "coords", lat: pos.coords.latitude, lng: pos.coords.longitude });
      },
      (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        setScreen({ name: "manual", reason: err.code === err.PERMISSION_DENIED ? "denied" : "unavailable" });
      },
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: GEO_TIMEOUT_MS },
    );
  }, [search]);

  const callIsPrimary = screen.name === "rate_limited" || screen.name === "no_ed";

  return (
    <>
      <EmergencyBar number={number.value} isFallback={number.isFallback} primary={callIsPrimary} />
      <main className="main">
        <Body screen={screen} heading={heading} platform={platform} number={number.value} onLocate={locate} onSearch={search}
          onManual={() => setScreen({ name: "manual", reason: "start" })} />
      </main>
      <Footer />
    </>
  );
}

type BodyProps = {
  screen: Screen;
  heading: React.RefObject<HTMLHeadingElement | null>;
  platform: Platform;
  number: string;
  onLocate: () => void;
  onSearch: (where: Where) => void;
  onManual: () => void;
};

function Title({ heading, children }: { heading: BodyProps["heading"]; children: React.ReactNode }) {
  return <h1 ref={heading} tabIndex={-1}>{children}</h1>;
}

function Body({ screen, heading, platform, number, onLocate, onSearch, onManual }: BodyProps) {
  switch (screen.name) {
    case "start":
      return (
        <>
          <Title heading={heading}>Find an emergency department</Title>
          <p>We&apos;ll use your location to find the emergency department you can reach and be seen at soonest.</p>
          <button type="button" className="primary" onClick={onLocate}>Find the best emergency department</button>
          <button type="button" className="link-button" onClick={onManual}>Type a place instead</button>
          <Disclaimer number={number} />
        </>
      );
    case "locating":
    case "searching":
      return (
        <>
          <Title heading={heading}>{screen.name === "locating" ? "Finding your location…" : "Checking wait times and traffic…"}</Title>
          <div className="progress" role="status" aria-live="polite">
            <span className="spinner" aria-hidden="true" />
            <span>{screen.name === "locating" ? "Finding your location…" : "Checking wait times and traffic…"}</span>
          </div>
        </>
      );
    case "manual":
      return <ManualEntry heading={heading} reason={screen.reason} onSearch={onSearch} />;
    case "choose":
      return (
        <>
          <Title heading={heading}>Which place did you mean?</Title>
          <ul className="choices">
            {screen.matches.map((m) => (
              <li key={`${m.lat},${m.lng}`}>
                <button type="button" className="choice" onClick={() => onSearch({ kind: "coords", lat: m.lat, lng: m.lng })}>{m.label}</button>
              </li>
            ))}
          </ul>
        </>
      );
    case "result":
      return <Result heading={heading} result={screen.result} platform={platform} number={number} onAgain={() => onSearch(screen.where)} />;
    case "no_ed":
      return (
        <>
          <Title heading={heading}>No emergency department found nearby</Title>
          <p>Call {number} for help now.</p>
          {screen.result.others.length > 0 ? (
            <>
              <p>These emergency departments nearby serve specific groups only:</p>
              <ol className="eds">
                {screen.result.others.map((ed) => (
                  <li key={ed.edId} className="card"><h2>{ed.name}</h2><Figures ed={ed} unitSystem="metric" /></li>
                ))}
              </ol>
            </>
          ) : null}
          <p className="small">Search reference: <span className="ref">{screen.result.searchReference}</span></p>
        </>
      );
    case "rate_limited":
      return (
        <>
          <Title heading={heading}>Please wait a few minutes</Title>
          <p>You have searched many times in a short period. If this is an emergency, call {number} now.</p>
        </>
      );
    case "timeout":
      return (
        <>
          <Title heading={heading}>This is taking longer than expected</Title>
          <p>Check your connection and try again.</p>
          <button type="button" className="primary" onClick={() => onSearch(screen.where)}>Try again</button>
        </>
      );
    case "error":
      return (
        <>
          <Title heading={heading}>Something went wrong</Title>
          <p>Try again or call {number}.</p>
          <button type="button" className="primary" onClick={() => onSearch(screen.where)}>Try again</button>
          {screen.searchReference ? <p className="small">Search reference: <span className="ref">{screen.searchReference}</span></p> : null}
        </>
      );
  }
}

/** Requirements 3.1 to 3.4. */
function ManualEntry({ heading, reason, onSearch }: { heading: BodyProps["heading"]; reason: Extract<Screen, { name: "manual" }>["reason"]; onSearch: (w: Where) => void }) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(
    reason === "not_found" ? "We couldn't find that place. Check the spelling or enter a postcode."
    : reason === "invalid" ? `Enter a suburb, town or postcode of 1 to ${MAX_QUERY_LENGTH} characters.` : null,
  );
  const intro =
    reason === "denied" ? "Location is turned off for this site. Type your suburb, town or postcode."
    : reason === "unavailable" ? "We couldn't get your location. Type your suburb, town or postcode."
    : "Type your suburb, town or postcode.";
  return (
    <>
      <Title heading={heading}>Where are you?</Title>
      <p>{intro}</p>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          const q = text.trim();
          if (q.length < 1 || q.length > MAX_QUERY_LENGTH) {
            setError(`Enter a suburb, town or postcode of 1 to ${MAX_QUERY_LENGTH} characters.`);
            return;
          }
          onSearch({ kind: "text", query: q });
        }}
      >
        <label htmlFor="place">Suburb, town or postcode</label>
        <input
          id="place"
          name="place"
          type="text"
          inputMode="search"
          autoComplete="off"
          maxLength={MAX_QUERY_LENGTH}
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "place-error" : undefined}
        />
        {error ? <p id="place-error" className="error" role="alert">{error}</p> : null}
        <button type="submit" className="primary">Search</button>
      </form>
    </>
  );
}

/** Recommendation screen (Requirements 6, 7.8 to 7.12, 8.4 to 8.7, 9, 11.6, 16, 17.7). */
function Result({ heading, result, platform, number, onAgain }: { heading: BodyProps["heading"]; result: OkResponse; platform: Platform; number: string; onAgain: () => void }) {
  const rec = result.recommended;
  const usesGoogle = result.attribution.routesApi || result.attribution.places.length > 0;
  return (
    <>
      <Title heading={heading}>Go to {rec.name}</Title>
      <article className={usesGoogle ? "card recommended google-box" : "card recommended"} aria-label="Recommended emergency department">
        {rec.address ? <p className="address">{rec.address}</p> : null}
        <Figures ed={rec} unitSystem={result.unitSystem} />
        {result.attribution.routesApi ? <p className="small">Travel times: <GoogleMapsText /></p> : null}
      </article>
      <p className="reason">{result.reason}</p>
      {result.notices.map((n) => <p key={n} className="notice">{NOTICE_TEXT[n]}</p>)}
      <h2 className="ask">Get directions?</h2>
      <a className="primary" href={buildDirectionsUrl(platform, rec)}>Get directions</a>
      {platform === "other" ? <p className="small">Directions to {rec.name}</p> : null}
      <button type="button" className="secondary" onClick={onAgain}>Search again</button>

      {result.others.length > 0 ? (
        <section aria-labelledby="others">
          <h2 id="others">Other emergency departments</h2>
          <ol className="eds">
            {result.others.map((ed) => <OtherEd key={ed.edId} ed={ed} platform={platform} unitSystem={result.unitSystem} />)}
          </ol>
        </section>
      ) : null}

      <PlaceAttribution places={result.attribution.places} />
      {result.waitTimeSources.length > 0 ? (
        <section className="gov-box" aria-label="Wait time source">
          {result.waitTimeSources.map((s) => (
            <p key={s.agency} className="small">Wait times: {s.agency}, updated {new Date(s.lastUpdated).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</p>
          ))}
        </section>
      ) : null}
      <p className="small">Search reference: <span className="ref">{result.searchReference}</span></p>
      <Disclaimer number={number} />
    </>
  );
}

/** Requirement 9.5: the same directions action for any other ED. */
function OtherEd({ ed, platform, unitSystem }: { ed: CandidateView; platform: Platform; unitSystem: "metric" | "imperial" }) {
  return (
    <li className="card">
      <h3>{ed.name}</h3>
      {ed.address ? <p className="address">{ed.address}</p> : null}
      <Figures ed={ed} unitSystem={unitSystem} />
      <a className="secondary" href={buildDirectionsUrl(platform, ed)} aria-label={`Get directions to ${ed.name}`}>Directions</a>
    </li>
  );
}
