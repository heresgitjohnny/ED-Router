import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { validateRegistry } from "./registry";
import { waHealthEdLiveParser, SOURCE_ID } from "../functions/wait-times/parsers/wa-health-ed-live";

const registryDoc = JSON.parse(readFileSync(fileURLToPath(new URL("../config/registry/v1.json", import.meta.url)), "utf8"));
const fixture = readFileSync(
  fileURLToPath(new URL("../functions/wait-times/test/fixtures/wa-health-ed-live-2026-12-05.html", import.meta.url)),
  "utf8",
);

describe("WA registry", () => {
  it("is valid", () => {
    const r = validateRegistry(registryDoc);
    expect(r).toMatchObject({ ok: true });
  });

  it("maps every ED on the real WA Health page (Requirement 4.6)", () => {
    const r = validateRegistry(registryDoc);
    if (!r.ok) throw new Error(r.errors.join(", "));
    const wa = r.registry.serviceAreas.find((a) => a.id === "au-wa")!;
    const unknown: string[] = [];
    const res = waHealthEdLiveParser.parse(fixture, { sourceId: SOURCE_ID, eds: wa.eds, onUnknownRow: (n) => unknown.push(n) });
    expect(unknown).toEqual([]);
    expect(res.ok && res.records.length).toBe(10);
  });

  it("marks the specialist EDs (Requirement 4.7)", () => {
    const r = validateRegistry(registryDoc);
    if (!r.ok) throw new Error();
    const byId = Object.fromEntries(r.registry.serviceAreas[0]!.eds.map((e) => [e.edId, e.restriction]));
    expect(byId["wa-pch"]).toBe("children");
    expect(byId["wa-kemh"]).toBe("women");
    expect(Object.values(byId).filter((x) => x === "none")).toHaveLength(8);
  });
});
