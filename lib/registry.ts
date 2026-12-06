import { RegistrySchema, type Registry } from "./schemas";

/** Validates a registry document and the cross-field rules the schema can't express. */
export function validateRegistry(doc: unknown): { ok: true; registry: Registry } | { ok: false; errors: string[] } {
  const parsed = RegistrySchema.safeParse(doc);
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
  const errors: string[] = [];
  const reg = parsed.data;
  const areaIds = new Set<string>();
  for (const area of reg.serviceAreas) {
    if (areaIds.has(area.id)) errors.push(`duplicate service area id ${area.id}`);
    areaIds.add(area.id);
    const edIds = new Set<string>();
    const sourceIds = new Set(area.sources.map((s) => s.sourceId));
    for (const ed of area.eds) {
      if (edIds.has(ed.edId)) errors.push(`${area.id}: duplicate edId ${ed.edId}`);
      edIds.add(ed.edId);
      for (const sid of Object.keys(ed.sourceKeys)) {
        if (!sourceIds.has(sid)) errors.push(`${area.id}/${ed.edId}: sourceKeys refers to unknown source ${sid}`);
      }
    }
    for (const poly of area.boundary.coordinates) {
      for (const ring of poly) {
        const first = ring[0]!;
        const last = ring[ring.length - 1]!;
        if (first[0] !== last[0] || first[1] !== last[1]) errors.push(`${area.id}: boundary ring is not closed`);
      }
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, registry: reg };
}
