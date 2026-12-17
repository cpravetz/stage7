#!/bin/sh
# OD-39 D1: emit the SPA's runtime config from the deployment environment.
# The AUX address must resolve at container start, not at JS build time
# (research R8) — nginx's docker-entrypoint.d scripts run before the server
# starts, which is exactly the hook for it.
set -e

AUX_BASE_URL="${AUX_BASE_URL:-http://localhost:8787}"

cat > /usr/share/nginx/html/config.json <<EOF
{
  "auxBaseUrl": "${AUX_BASE_URL}"
}
EOF
