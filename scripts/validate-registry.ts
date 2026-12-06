import { readFileSync } from "node:fs";
import { validateRegistry } from "../lib/registry";

const file = process.argv[2] ?? "config/registry/v1.json";
const result = validateRegistry(JSON.parse(readFileSync(file, "utf8")));
if (!result.ok) {
  console.error(`Registry ${file} is invalid:\n- ${result.errors.join("\n- ")}`);
  process.exit(1);
}
const eds = result.registry.serviceAreas.reduce((n, a) => n + a.eds.length, 0);
console.log(`Registry ${file} is valid: ${result.registry.serviceAreas.length} service area(s), ${eds} ED(s).`);
