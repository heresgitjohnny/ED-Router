import { describe, it, expect } from "vitest";
import { handler } from "./handler";

const base = {
  edId: "a", name: "A Hospital", lat: -31.9, lng: 115.8, straightLineMeters: 1000, source: "government",
};

describe("ed-rank handler", () => {
  it("ranks valid input", async () => {
    const r = (await handler({
      mode: "service_area",
      candidates: [
        { ...base, edId: "a", name: "A", waitMinutes: 60, travelSeconds: 600 },
        { ...base, edId: "b", name: "B", waitMinutes: 10, travelSeconds: 1200 },
      ],
    })) as { recommendedEdId: string; basis: string };
    expect(r.recommendedEdId).toBe("b");
    expect(r.basis).toBe("total_time");
  });

  it("rejects malformed input without throwing", async () => {
    const r = (await handler({ mode: "service_area", candidates: [{ edId: 1 }] })) as { error: string };
    expect(r.error).toBe("invalid input");
  });

  it("rejects calls for another tool", async () => {
    const ctx = { clientContext: { custom: { bedrockAgentCoreToolName: "ranking___something_else" } } } as never;
    const r = (await handler({ mode: "global", candidates: [] }, ctx)) as { error: string };
    expect(r.error).toMatch(/unknown tool/);
  });
});
