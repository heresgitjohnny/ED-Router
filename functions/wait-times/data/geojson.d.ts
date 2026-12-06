/** Country boundaries are loaded as plain data; declaring them avoids TypeScript inferring a type for 1.6 MB of JSON. */
declare module "*.geojson" {
  const value: unknown;
  export default value;
}
