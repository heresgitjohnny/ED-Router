import booleanPointInPolygon from "@turf/boolean-point-in-polygon";
import { point } from "@turf/helpers";
import type { Feature, MultiPolygon, Polygon } from "geojson";

const EARTH_RADIUS_M = 6_371_008.8;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversineMeters(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const dLat = rad(bLat - aLat);
  const dLng = rad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function pointInGeometry(lat: number, lng: number, geometry: Polygon | MultiPolygon): boolean {
  return booleanPointInPolygon(point([lng, lat]), geometry);
}

export type CountryFeature = Feature<Polygon | MultiPolygon, { iso: string }>;

/** ISO code of the country containing the point, or null (for example, at sea). */
export function countryAt(lat: number, lng: number, countries: readonly CountryFeature[]): string | null {
  for (const f of countries) {
    if (pointInGeometry(lat, lng, f.geometry)) return f.properties.iso;
  }
  return null;
}

/** Requirement 7.1: EDs within the radius, nearest first, at most maxCandidates. */
export function selectCandidates<T extends { lat: number; lng: number; edId: string }>(
  lat: number,
  lng: number,
  eds: readonly T[],
  radiusMeters: number,
  maxCandidates: number,
): (T & { straightLineMeters: number })[] {
  return eds
    .map((ed) => ({ ...ed, straightLineMeters: haversineMeters(lat, lng, ed.lat, ed.lng) }))
    .filter((ed) => ed.straightLineMeters <= radiusMeters)
    .sort((a, b) => a.straightLineMeters - b.straightLineMeters || (a.edId < b.edId ? -1 : a.edId > b.edId ? 1 : 0))
    .slice(0, maxCandidates);
}
