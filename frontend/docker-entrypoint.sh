#!/bin/sh
# OD-46 Part 2: emit the SPA's runtime config from the deployment environment.
# Surface base URLs and connection bindings must resolve at container start,
# not at JS build time (research R8) — nginx's docker-entrypoint.d scripts run
# before the server starts, which is exactly the hook for it.
#
# Two deployment-level maps:
#   surfaces.<baseUrlEnv>.baseUrl      — browser-reachable origin, keyed by
#                                        the surface's baseUrlEnv variable
#   connections.<binding>.connectionId — resolves {connectionId} in deep links
set -e

HAUX_REVIEW_BASE_URL="${HAUX_REVIEW_BASE_URL:-http://localhost:5173}"
HAUX_CONNECTION_ID="${HAUX_CONNECTION_ID:-}"

cat > /usr/share/nginx/html/config.json <<EOF
{
  "surfaces": {
    "HAUX_REVIEW_BASE_URL": { "baseUrl": "${HAUX_REVIEW_BASE_URL}" }
  },
  "connections": {
    "haux": { "connectionId": "${HAUX_CONNECTION_ID}" }
  }
}
EOF
