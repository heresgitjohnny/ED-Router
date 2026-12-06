import { z } from "zod";

import { MAX_QUERY_LENGTH } from "./limits";

/** Requirement 3.4, 14.6: request validation. */
export { MAX_QUERY_LENGTH };

export const SearchRequestSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("coords"),
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  }).strict(),
  z.object({
    kind: z.literal("text"),
    query: z
      .string()
      .transform((s) => s.trim())
      .pipe(z.string().min(1).max(MAX_QUERY_LENGTH)),
  }).strict(),
]);
export type SearchRequest = z.infer<typeof SearchRequestSchema>;

export const ACCEPTED_INPUT_HINT =
  'Send {"kind":"coords","lat":-90..90,"lng":-180..180} or {"kind":"text","query":"1 to 100 characters"}.';

export const RestrictionSchema = z.enum(["none", "children", "women"]);
export type Restriction = z.infer<typeof RestrictionSchema>;

/**
 * The measure a Wait_Time_Source publishes (Requirement 7.12).
 * triage4_average: WA Health, average wait of triage category 4 patients.
 * median_all_patients: Queensland Health, median time from triage to treatment for all recent patients.
 */
export const WaitBasisSchema = z.enum(["triage4_average", "median_all_patients"]);
export type WaitBasis = z.infer<typeof WaitBasisSchema>;

/** ISO 8601 with an explicit offset (Z or +hh:mm). Requirement 5.8. */
export const IsoWithOffset = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/)
  .refine((s) => !Number.isNaN(Date.parse(s)), "invalid date");

export const WaitTimeRecordSchema = z.object({
  edId: z.string().min(1),
  name: z.string().min(1),
  address: z.string(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  waitMinutes: z.number().int().nonnegative().nullable(),
  waitBasis: WaitBasisSchema,
  restriction: RestrictionSchema,
  publishedAt: IsoWithOffset,
  sourceId: z.string().min(1),
}).strict();
export type WaitTimeRecord = z.infer<typeof WaitTimeRecordSchema>;

const Polygon = z.array(z.array(z.tuple([z.number(), z.number()])).min(4));
export const MultiPolygonSchema = z.object({
  type: z.literal("MultiPolygon"),
  coordinates: z.array(Polygon).min(1),
});

export const RegistrySourceSchema = z.object({
  sourceId: z.string().regex(/^[a-z0-9-]+$/),
  agency: z.string().min(1),
  url: z.string().url().startsWith("https://"),
  parser: z.string().min(1),
  cacheTtlSeconds: z.number().int().positive().optional(),
  staleThresholdSeconds: z.number().int().positive().optional(),
  timeZone: z.string().min(1),
});

export const RegistryEdSchema = z.object({
  edId: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  address: z.string().min(1),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  restriction: RestrictionSchema,
  sourceKeys: z.record(z.string(), z.string()),
});

export const ServiceAreaSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  countryCode: z.string().length(2),
  emergencyNumber: z.string().regex(/^\d{2,4}$/),
  boundary: MultiPolygonSchema,
  candidateRadiusMeters: z.number().positive().optional(),
  sources: z.array(RegistrySourceSchema).min(1),
  eds: z.array(RegistryEdSchema).min(1),
});

export const RegistrySchema = z.object({
  v: z.literal(1),
  defaults: z.object({
    cacheTtlSeconds: z.number().int().positive(),
    staleThresholdSeconds: z.number().int().positive(),
    candidateRadiusMeters: z.number().positive(),
    maxCandidates: z.number().int().positive(),
  }),
  serviceAreas: z.array(ServiceAreaSchema),
});
export type Registry = z.infer<typeof RegistrySchema>;
export type ServiceArea = z.infer<typeof ServiceAreaSchema>;
export type RegistryEd = z.infer<typeof RegistryEdSchema>;
export type RegistrySource = z.infer<typeof RegistrySourceSchema>;

/** One geocoder match for Manual_Location_Entry (Requirement 3.2). */
export type PlaceMatch = { label: string; lat: number; lng: number };

export type Mode = "service_area" | "global" | "quota_limited";
export type RankBasis = "total_time" | "travel_time_no_waits" | "travel_time" | "wait_and_distance";

export type CandidateView = {
  edId: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  waitMinutes: number | null;
  waitBasis: WaitBasis | null;
  waitPublishedAt: string | null;
  travelMinutes: number | null;
  distanceMeters: number | null;
  totalMinutes: number | null;
  restriction: Restriction;
  source: "government" | "google";
};
