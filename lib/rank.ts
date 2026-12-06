import type { CandidateView, Mode, RankBasis, Restriction, WaitBasis } from "./schemas";

/** Input to rank_candidates (design section 7). */
export type RankCandidate = {
  edId: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  waitMinutes: number | null;
  waitBasis: WaitBasis | null;
  waitPublishedAt: string | null;
  stale: boolean;
  travelSeconds: number | null;
  distanceMeters: number | null;
  straightLineMeters: number;
  restriction: Restriction;
  source: "government" | "google";
};

export type RankResult = {
  recommendedEdId: string | null;
  ordered: CandidateView[];
  basis: RankBasis;
  templateReason: string;
  notices: ("wait_times_unavailable" | "travel_times_unavailable")[];
};

const travelMinutes = (c: RankCandidate) => (c.travelSeconds === null ? null : Math.ceil(c.travelSeconds / 60));
const hasWait = (c: RankCandidate) => c.waitMinutes !== null && !c.stale;
const isEligible = (c: RankCandidate) => c.restriction === "none" && hasWait(c) && c.travelSeconds !== null;

/** Ascending, nulls last. */
const cmpNum = (a: number | null, b: number | null) =>
  a === b ? 0 : a === null ? 1 : b === null ? -1 : a - b;
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function toView(c: RankCandidate, eligible: boolean): CandidateView {
  const travel = travelMinutes(c);
  const wait = hasWait(c) ? c.waitMinutes : null;
  return {
    edId: c.edId,
    name: c.name,
    address: c.address,
    lat: c.lat,
    lng: c.lng,
    waitMinutes: wait,
    waitBasis: c.waitBasis,
    waitPublishedAt: c.waitPublishedAt,
    travelMinutes: travel,
    distanceMeters: c.distanceMeters,
    totalMinutes: eligible && wait !== null && travel !== null ? wait + travel : null,
    restriction: c.restriction,
    source: c.source,
  };
}

const byTravel = (a: RankCandidate, b: RankCandidate) =>
  cmpNum(travelMinutes(a), travelMinutes(b)) || cmpStr(a.edId, b.edId);
const byTotal = (a: RankCandidate, b: RankCandidate) =>
  (a.waitMinutes! + travelMinutes(a)!) - (b.waitMinutes! + travelMinutes(b)!) ||
  travelMinutes(a)! - travelMinutes(b)! ||
  cmpStr(a.edId, b.edId);
const byWaitThenDistance = (a: RankCandidate, b: RankCandidate) =>
  cmpNum(hasWait(a) ? a.waitMinutes : null, hasWait(b) ? b.waitMinutes : null) ||
  a.straightLineMeters - b.straightLineMeters ||
  cmpStr(a.edId, b.edId);
const byDistance = (a: RankCandidate, b: RankCandidate) => a.straightLineMeters - b.straightLineMeters || cmpStr(a.edId, b.edId);

export function rankCandidates(mode: Mode, candidates: readonly RankCandidate[]): RankResult {
  const unrestricted = candidates.filter((c) => c.restriction === "none");
  const restricted = candidates.filter((c) => c.restriction !== "none").sort(byTravel);
  const notices: RankResult["notices"] = [];
  let basis: RankBasis;
  let head: RankCandidate[];

  const anyTravel = unrestricted.some((c) => c.travelSeconds !== null);

  if (mode === "quota_limited" || !anyTravel) {
    basis = "wait_and_distance";
    notices.push("travel_times_unavailable");
    const withWait = unrestricted.filter(hasWait).sort(byWaitThenDistance);
    const rest = unrestricted.filter((c) => !hasWait(c)).sort(byDistance);
    head = mode === "global" ? [...unrestricted].sort(byDistance) : [...withWait, ...rest];
  } else if (mode === "global") {
    basis = "travel_time";
    head = [...unrestricted].sort(byTravel);
  } else {
    const eligible = unrestricted.filter(isEligible).sort(byTotal);
    if (eligible.length > 0) {
      basis = "total_time";
      head = [...eligible, ...unrestricted.filter((c) => !isEligible(c)).sort(byTravel)];
    } else {
      basis = "travel_time_no_waits";
      notices.push("wait_times_unavailable");
      head = [...unrestricted].sort(byTravel);
    }
  }

  const ordered = [...head, ...restricted].map((c) => toView(c, basis === "total_time" && isEligible(c)));
  const recommended = head[0] ?? null;
  const recView = recommended ? ordered[0]! : null;
  return {
    recommendedEdId: recommended?.edId ?? null,
    ordered,
    basis,
    templateReason: recView ? templateReason(basis, recView) : "",
    notices,
  };
}

/** Requirement 7.12: the reason names the measure the source publishes. */
function publishedWait(ed: CandidateView): string {
  return ed.waitBasis === "median_all_patients"
    ? `a published median wait of ${ed.waitMinutes} min to start treatment`
    : `a published average wait of ${ed.waitMinutes} min for less urgent (category 4) patients`;
}

export function templateReason(basis: RankBasis, ed: CandidateView): string {
  switch (basis) {
    case "total_time":
      return `${ed.name} is likely the quickest option: about ${ed.travelMinutes} min drive plus ${publishedWait(ed)}, about ${ed.totalMinutes} min in total.`;
    case "travel_time_no_waits":
      return `${ed.name} is the quickest drive at about ${ed.travelMinutes} min. Current wait times weren't available, so they weren't used.`;
    case "travel_time":
      return `${ed.name} is the quickest drive at about ${ed.travelMinutes} min. No official wait times are published for your area.`;
    case "wait_and_distance":
      return ed.waitMinutes !== null
        ? `${ed.name} has the shortest published wait nearby (${ed.waitBasis === "median_all_patients" ? `median ${ed.waitMinutes} min to start treatment` : `average ${ed.waitMinutes} min for less urgent patients`}). Live travel times are unavailable right now, so distance was used instead.`
        : `${ed.name} is the closest emergency department. Live travel times are unavailable right now.`;
  }
}

/** Requirement 7.8 / 8.4: the model's reason must name the ED and state the figures used. */
export function reasonIsValid(reason: string, basis: RankBasis, ed: CandidateView): boolean {
  if (!reason || reason.length > 400 || !reason.includes(ed.name)) return false;
  const nums = new Set((reason.match(/\d+/g) ?? []).map(Number));
  const need: (number | null)[] =
    basis === "total_time" ? [ed.waitMinutes, ed.travelMinutes, ed.totalMinutes]
    : basis === "wait_and_distance" ? [ed.waitMinutes]
    : [ed.travelMinutes];
  return need.every((n) => n === null || nums.has(n));
}
