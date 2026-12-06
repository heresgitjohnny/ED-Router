import type { Registry } from "./schemas";
import { countryAt, pointInGeometry, type CountryFeature } from "./geo";

export type EmergencyTable = { numbers: Record<string, string>; imperialUnitCountries: string[] };

export type ServiceAreaResult = {
  serviceAreas: { id: string; name: string; emergencyNumber: string }[];
  countryCode: string | null;
  emergencyNumber: string;
  emergencyNumberIsFallback: boolean;
  unitSystem: "metric" | "imperial";
};

/** Requirements 4.1, 4.4, 10.2 to 10.4, 11.5. */
export function findServiceArea(
  lat: number,
  lng: number,
  registry: Registry,
  countries: readonly CountryFeature[],
  table: EmergencyTable,
): ServiceAreaResult {
  const serviceAreas = registry.serviceAreas
    .filter((a) => pointInGeometry(lat, lng, a.boundary))
    .map((a) => ({ id: a.id, name: a.name, emergencyNumber: a.emergencyNumber }));
  const countryCode = countryAt(lat, lng, countries) ?? (serviceAreas.length ? registry.serviceAreas.find((a) => a.id === serviceAreas[0]!.id)!.countryCode : null);
  const countryNumber = countryCode ? table.numbers[countryCode] : undefined;
  const emergencyNumber = serviceAreas[0]?.emergencyNumber ?? countryNumber ?? "112";
  return {
    serviceAreas,
    countryCode,
    emergencyNumber,
    emergencyNumberIsFallback: !serviceAreas.length && !countryNumber,
    unitSystem: countryCode && table.imperialUnitCountries.includes(countryCode) ? "imperial" : "metric",
  };
}
