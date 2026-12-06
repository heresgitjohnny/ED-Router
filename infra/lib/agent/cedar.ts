/** Cedar policies for ed-finder-gateway (design section 5). Default deny: anything not permitted here is refused. */
export const TARGETS = {
  serviceArea: "service-area",
  ranking: "ranking",
  routesMatrix: "routes-matrix",
  googleMapsMcp: "google-maps-mcp",
} as const;

export interface CedarPolicy {
  name: string;
  statement: string;
  /**
   * True only for policies that are meant to allow every call to one tool. Policy analysis reports those as
   * "Overly Permissive", which is the intent. Conditional policies keep full validation, so a condition that
   * can never apply fails the deployment.
   */
  ignoreFindings?: boolean;
}

/**
 * Action ids and input field names were read from the deployed Gateway's tools/list on 2026-12-06.
 * The Maps MCP server uses camelCase inputs (includeExtendedDetails, pageSize).
 */
export function cedarPolicies(gatewayArn: string): CedarPolicy[] {
  const res = `resource == AgentCore::Gateway::"${gatewayArn}"`;
  const action = (target: string, tool: string) => `action == AgentCore::Action::"${target}___${tool}"`;
  return [
    { name: "allow_find_service_area", ignoreFindings: true, statement: `permit(principal, ${action(TARGETS.serviceArea, "find_service_area")}, ${res});` },
    { name: "allow_get_wait_times", ignoreFindings: true, statement: `permit(principal, ${action(TARGETS.serviceArea, "get_wait_times")}, ${res});` },
    { name: "allow_rank_candidates", ignoreFindings: true, statement: `permit(principal, ${action(TARGETS.ranking, "rank_candidates")}, ${res});` },
    // travelMode and routingPreference are single-value enums in ROUTES_MATRIX_OPENAPI. Policy types enum fields as
    // generated entity types (AgentCore::ID_<hash>_<gateway>..._Input_travelMode) that are only known after the
    // Gateway exists, so a string comparison is rejected. The enum itself limits the values. Task 8.1 must confirm
    // that a call with travelMode "WALK" is denied.
    {
      name: "allow_route_matrix_drive_traffic",
      ignoreFindings: true,
      statement: `permit(principal, ${action(TARGETS.routesMatrix, "compute_route_matrix")}, ${res});`,
    },
    {
      name: "allow_search_places_essentials",
      // The validator rejects `!(has f) || f <= 5`, so the page-size limit is an `unless` with a positive guard.
      // Validated as ACTIVE (FAIL_ON_ANY_FINDINGS) against a live engine on 2026-12-06.
      statement: `permit(principal, ${action(TARGETS.googleMapsMcp, "search_places")}, ${res})
when {
  !(context.input has includeExtendedDetails && context.input.includeExtendedDetails == true)
}
unless {
  context.input has pageSize && context.input.pageSize > 5
};`,
    },
  ];
}
