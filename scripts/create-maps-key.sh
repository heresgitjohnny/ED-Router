#!/usr/bin/env bash
# Stores the Google Maps Platform API key in AgentCore Identity (credential provider "google-maps-platform-key").
# The key is read from $GOOGLE_MAPS_API_KEY and is only ever passed on stdin, never as a command-line argument,
# so it does not appear in the process list, shell history, logs or the CDK template.
#
# Usage (in your own terminal):
#   read -s GOOGLE_MAPS_API_KEY && export GOOGLE_MAPS_API_KEY
#   AWS_PROFILE=ozedrouter ./scripts/create-maps-key.sh
set -euo pipefail

NAME="${MAPS_KEY_PROVIDER_NAME:-google-maps-platform-key}"
REGION="${AWS_REGION:-ap-southeast-2}"
: "${GOOGLE_MAPS_API_KEY:?Set GOOGLE_MAPS_API_KEY first: read -s GOOGLE_MAPS_API_KEY && export GOOGLE_MAPS_API_KEY}"

header() { printf 'X-Goog-Api-Key: %s\n' "$GOOGLE_MAPS_API_KEY"; }

echo "Checking the key against the Google Routes API (computeRouteMatrix)..."
routes_status=$(header | curl -sS -o /tmp/ed-finder-routes-check.json -w '%{http_code}' \
  -H @- -H 'Content-Type: application/json' \
  -H 'X-Goog-FieldMask: originIndex,destinationIndex,duration,distanceMeters,status,condition' \
  -d '{"origins":[{"waypoint":{"location":{"latLng":{"latitude":-31.9505,"longitude":115.8605}}}}],"destinations":[{"waypoint":{"location":{"latLng":{"latitude":-31.95363,"longitude":115.86688}}}}],"travelMode":"DRIVE","routingPreference":"TRAFFIC_AWARE"}' \
  https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix)
echo "  HTTP $routes_status"

echo "Checking the key against Maps Experience agent tools (searchText)..."
places_status=$(header | curl -sS -o /tmp/ed-finder-places-check.json -w '%{http_code}' \
  -H @- -H 'Content-Type: application/json' \
  -d '{"textQuery":"Royal Perth Hospital emergency department","pageSize":1}' \
  https://mapstools.googleapis.com/v1:searchText)
echo "  HTTP $places_status"

if [[ "$routes_status" != "200" || "$places_status" != "200" ]]; then
  echo "The key failed at least one check. Make sure the Routes API and the Maps Experience agent tools API" >&2
  echo "(mapstools.googleapis.com) are enabled on the project and on the key. Responses: /tmp/ed-finder-*-check.json" >&2
  exit 1
fi
rm -f /tmp/ed-finder-routes-check.json /tmp/ed-finder-places-check.json

payload() { python3 -c 'import json,os,sys; print(json.dumps({"name": sys.argv[1], "apiKey": os.environ["GOOGLE_MAPS_API_KEY"]}))' "$NAME"; }

# The AWS CLI cannot read file:///dev/stdin reliably (fails on macOS), so use a private temp file that is
# readable only by this user and always removed on exit. The key never appears on a command line.
umask 077
payload_file=$(mktemp)
trap 'rm -f "$payload_file"' EXIT
payload > "$payload_file"

if aws bedrock-agentcore-control get-api-key-credential-provider --name "$NAME" --region "$REGION" >/dev/null 2>&1; then
  echo "Updating AgentCore Identity credential provider $NAME..."
  aws bedrock-agentcore-control update-api-key-credential-provider --region "$REGION" \
    --cli-input-json "file://$payload_file" --query credentialProviderArn --output text
else
  echo "Creating AgentCore Identity credential provider $NAME..."
  aws bedrock-agentcore-control create-api-key-credential-provider --region "$REGION" \
    --cli-input-json "file://$payload_file" --query credentialProviderArn --output text
fi
echo "Done. The key is stored in AgentCore Identity (Secrets Manager); it is not written anywhere else."
