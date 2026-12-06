import type { aws_bedrockagentcore as ac } from "aws-cdk-lib";

type Schema = ac.CfnGatewayTarget.SchemaDefinitionProperty;
type Tool = ac.CfnGatewayTarget.ToolDefinitionProperty;

const num = (description: string): Schema => ({ type: "number", description });
const int = (description: string): Schema => ({ type: "integer", description });
const str = (description: string): Schema => ({ type: "string", description });

const coords = { lat: num("Latitude, -90 to 90"), lng: num("Longitude, -180 to 180") };

export const SERVICE_AREA_TOOLS: Tool[] = [
  {
    name: "find_service_area",
    description:
      "Finds the published-wait-time service areas that contain a location, plus its country, local emergency number and unit system. Call first.",
    inputSchema: { type: "object", properties: coords, required: ["lat", "lng"] },
  },
  {
    name: "get_wait_times",
    description:
      "Returns emergency departments within the candidate radius of a location, with government-published wait times, nearest first. Use the serviceAreaIds from find_service_area.",
    inputSchema: {
      type: "object",
      properties: {
        ...coords,
        serviceAreaIds: { type: "array", items: { type: "string" }, description: "Service area ids from find_service_area" },
      },
      required: ["lat", "lng", "serviceAreaIds"],
    },
  },
];

export const RANK_TOOLS: Tool[] = [
  {
    name: "rank_candidates",
    description:
      "Ranks candidate emergency departments with fixed rules and returns the recommended ED, the display order and a template reason. Always call this; never rank yourself.",
    inputSchema: {
      type: "object",
      properties: {
        mode: str("service_area, global, or quota_limited"),
        candidates: {
          type: "array",
          items: {
            type: "object",
            properties: {
              edId: str("Registry edId, or Google place id"),
              name: str("ED name"),
              address: str("Address"),
              ...coords,
              waitMinutes: int("Published wait in minutes; omit if unknown"),
              waitBasis: str("Wait basis from get_wait_times, e.g. triage4_average"),
              waitPublishedAt: str("ISO 8601 time the wait was published"),
              stale: { type: "boolean", description: "true if the wait is stale" },
              travelSeconds: num("Driving time in seconds from the route matrix; omit if unknown"),
              distanceMeters: num("Driving distance in metres; omit if unknown"),
              straightLineMeters: num("Straight-line distance in metres"),
              restriction: str("none, children, or women"),
              source: str("government or google"),
            },
            required: ["edId", "name", "lat", "lng", "straightLineMeters", "source"],
          },
        },
      },
      required: ["mode", "candidates"],
    },
  },
];

export const FIELD_MASK = "originIndex,destinationIndex,duration,distanceMeters,status,condition";

const waypoint = {
  type: "object",
  required: ["waypoint"],
  properties: {
    waypoint: {
      type: "object",
      required: ["location"],
      properties: {
        location: {
          type: "object",
          required: ["latLng"],
          properties: {
            latLng: {
              type: "object",
              required: ["latitude", "longitude"],
              properties: { latitude: { type: "number" }, longitude: { type: "number" } },
            },
          },
        },
      },
    },
  },
};

/** OpenAPI for the Routes API route matrix, constrained to one origin, up to 10 destinations, driving with traffic. */
export const ROUTES_MATRIX_OPENAPI = JSON.stringify({
  openapi: "3.0.3",
  info: { title: "Google Routes API - route matrix (ED Finder subset)", version: "2" },
  servers: [{ url: "https://routes.googleapis.com" }],
  paths: {
    "/distanceMatrix/v2:computeRouteMatrix": {
      post: {
        operationId: "compute_route_matrix",
        description:
          "Returns driving time with current traffic and distance from one origin to up to 10 destinations. One element per destination, identified by destinationIndex.",
        parameters: [
          {
            name: "X-Goog-FieldMask",
            in: "header",
            required: true,
            schema: { type: "string", enum: [FIELD_MASK] },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["origins", "destinations", "travelMode", "routingPreference"],
                properties: {
                  origins: { type: "array", minItems: 1, maxItems: 1, items: waypoint },
                  destinations: { type: "array", minItems: 1, maxItems: 10, items: waypoint },
                  travelMode: { type: "string", enum: ["DRIVE"] },
                  routingPreference: { type: "string", enum: ["TRAFFIC_AWARE"] },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Route matrix elements",
            content: {
              "application/json": {
                schema: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      originIndex: { type: "integer" },
                      destinationIndex: { type: "integer" },
                      duration: { type: "string", description: "Seconds with an s suffix, e.g. 754s" },
                      distanceMeters: { type: "integer" },
                      condition: { type: "string" },
                      status: { type: "object" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
});
