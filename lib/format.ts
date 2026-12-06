/** Display formatting for the Web_Client (Requirements 6.1, 7.12, 11.5). */

export const minutes = (n: number) => `${Math.round(n)} min`;

/** Distance in the unit system of the User's country (Requirement 11.5). */
export function distance(meters: number, unitSystem: "metric" | "imperial"): string {
  if (unitSystem === "imperial") {
    const miles = meters / 1609.344;
    return `${miles < 10 ? miles.toFixed(1) : Math.round(miles)} mi`;
  }
  return meters < 1000 ? `${Math.round(meters / 10) * 10} m` : `${(meters / 1000).toFixed(meters < 10_000 ? 1 : 0)} km`;
}

/** The source's published last-updated time, in the User's local time (Requirement 6.1). */
export function localTime(iso: string, locale?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const sameDay = d.toDateString() === new Date().toDateString();
  return d.toLocaleString(locale, sameDay ? { hour: "numeric", minute: "2-digit" } : { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}

/** Requirement 7.12: name the measure the Wait_Time_Source publishes. */
export function waitMeasure(basis: string | null): string {
  switch (basis) {
    case "triage4_average":
      return "average wait for less urgent (category 4) patients";
    case "median_all_patients":
      return "median wait to start treatment, all patients";
    default:
      return "published wait";
  }
}

export function restrictionLabel(r: "none" | "children" | "women"): string | null {
  return r === "children" ? "Children only" : r === "women" ? "Women's and maternity emergencies only" : null;
}
