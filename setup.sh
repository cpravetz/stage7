#!/bin/bash
set -e # Exit immediately if a command exits with a non-zero status

# Function to pause script execution and wait for user input
press_any_key_to_continue() {
  echo ""
  read -n 1 -s -r -p "Press any key to continue..."
  echo ""
}

# Function to generate a random secret string
generate_secret() {
  LC_ALL=C tr -dc 'a-zA-Z0-9' </dev/urandom | head -c 32
}

echo "🚀 Stage7 Setup and Launch Script 🚀"
echo ""
echo "Profile Structure:"
echo "  - Stage7 services are the default and always run"
echo "  - All services are managed via Docker Compose"
echo "  - Assistant selection: STAGE7_ASSISTANTS controls which assistants load"
echo "  - Use --assistants to select one, many, or custom assistants"
echo ""

# --- Parse arguments ---
SELECTED_ASSISTANTS=""
for arg in "$@"; do
  case "$arg" in
    --assistants=*)
      SELECTED_ASSISTANTS="${arg#--assistants=}"
      shift
      ;;
    --assistants)
      shift
      SELECTED_ASSISTANTS="$1"
      shift
      ;;
    *)
      echo "Unknown option: $arg"
      exit 1
      ;;
  esac
done

# --- 1. Check for Docker and Docker Compose prerequisites ---
echo "Checking prerequisites: Docker and Docker Compose..."
if ! command -v docker &> /dev/null
then
    echo "Docker is not installed. Please install Docker Desktop or Docker Engine:"
    echo "  https://docs.docker.com/get-docker/"
    exit 1
fi
if ! command -v docker compose &> /dev/null
then
    echo "Docker Compose (V2) is not installed. Please install or enable it:"
    echo "  https://docs.docker.com/compose/install/"
    exit 1
fi
echo "Docker and Docker Compose are installed. ✅"

# --- 2. Setup .env file ---
echo ""
echo "Setting up .env file..."
ENV_FILE=".env"
ENV_EXAMPLE_FILE=".env.example"

if [ ! -f "$ENV_FILE" ]; then
  echo "'.env' file not found. Creating from '$ENV_EXAMPLE_FILE'."
  cp "$ENV_EXAMPLE_FILE" "$ENV_FILE"
  echo "'.env' created."
else
  echo "'.env' file already exists. Skipping creation."
fi

echo ""
echo "============================================================================"
echo "ACTION REQUIRED: Please review and edit your '.env' file."
echo "----------------------------------------------------------------------------"
echo "  - Open the '.env' file in your preferred text editor."
echo "  - Fill in your API keys (e.g., GROQ_API_KEY) and any other custom settings."
echo "  - Ensure 'SHARED_SECRET' and 'ADMIN_SECRET' are left blank for auto-generation,"
echo "    unless you want to set them manually."
echo "  - Set STAGE7_ASSISTANTS to select specific assistants (optional)."
echo "    Format: comma-separated assistant IDs (e.g., cto,hr)"
echo "    Leave empty to load all assistants."
echo "============================================================================"

# Function to generate a random secret string

# Generate and set SHARED_SECRET if not already set or empty
if grep -q "^SHARED_SECRET=" "$ENV_FILE" && [ -z "$(grep '^SHARED_SECRET=' "$ENV_FILE" | cut -d '=' -f2-)" ]; then
  echo "Generating SHARED_SECRET..."
  GENERATED_SHARED_SECRET=$(generate_secret)
  # Use sed to replace the line, handling potential Windows line endings and ensuring only value is changed
  sed -i '' -e "s/^SHARED_SECRET=.*/SHARED_SECRET=${GENERATED_SHARED_SECRET}/" "$ENV_FILE" 2>/dev/null || \
  sed -i "s/^SHARED_SECRET=.*/SHARED_SECRET=${GENERATED_SHARED_SECRET}/" "$ENV_FILE"
  echo "SHARED_SECRET set in .env"
else
  echo "SHARED_SECRET already set or has a value in .env. Skipping generation."
  GENERATED_SHARED_SECRET=$(grep '^SHARED_SECRET=' "$ENV_FILE" | cut -d '=' -f2-)
fi

# Generate and set ADMIN_SECRET if not already set or empty
if grep -q "^ADMIN_SECRET=" "$ENV_FILE" && [ -z "$(grep '^ADMIN_SECRET=' "$ENV_FILE" | cut -d '=' -f2-)" ]; then
  echo "Generating ADMIN_SECRET..."
  GENERATED_ADMIN_SECRET=$(generate_secret)
  sed -i '' -e "s/^ADMIN_SECRET=.*/ADMIN_SECRET=${GENERATED_ADMIN_SECRET}/" "$ENV_FILE" 2>/dev/null || \
  sed -i "s/^ADMIN_SECRET=.*/ADMIN_SECRET=${GENERATED_ADMIN_SECRET}/" "$ENV_FILE"
  echo "ADMIN_SECRET set in .env"
else
  echo "ADMIN_SECRET already set or has a value in .env. Skipping generation."
fi

# JWT_SECRET authenticates all user sessions. Generate it once and preserve it
# across rebuilds; changing it invalidates every existing browser session.
if grep -q "^JWT_SECRET=" "$ENV_FILE" && [ -z "$(grep '^JWT_SECRET=' "$ENV_FILE" | cut -d '=' -f2-)" ]; then
  echo "Generating JWT_SECRET..."
  GENERATED_JWT_SECRET=$(generate_secret)
  sed -i '' -e "s/^JWT_SECRET=.*/JWT_SECRET=${GENERATED_JWT_SECRET}/" "$ENV_FILE" 2>/dev/null || \
  sed -i "s/^JWT_SECRET=.*/JWT_SECRET=${GENERATED_JWT_SECRET}/" "$ENV_FILE"
  echo "JWT_SECRET set in .env"
else
  echo "JWT_SECRET already set or has a value in .env. Skipping generation."
fi

echo ".env file setup complete. ✅"

# --- Interactive assistant selection if not provided via CLI ---
if [ -z "$SELECTED_ASSISTANTS" ]; then
  echo ""
  echo "============================================================================"
  echo "Assistant Selection"
  echo "============================================================================"
  echo "You can select which assistants to deploy:"
  echo "  1) All assistants (default - leave empty)"
  echo "  2) Specific assistants by ID (comma-separated)"
  echo "     Example: cto,hr"
  echo ""
  echo "Available assistant IDs (from services/worker-pool/assistants/):"
  ASSISTANT_DIR="services/worker-pool/assistants"
  if [ -d "$ASSISTANT_DIR" ]; then
    for d in "$ASSISTANT_DIR"/*/; do
      id=$(basename "$d")
      # Prefer the name in assistant.json; fall back to the folder name.
      if [ -f "$d/assistant.json" ]; then
        nm=$(sed -n 's/^[[:space:]]*"name":[[:space:]]*"\(.*\)",\{0,1\}$/\1/p' "$d/assistant.json" | head -1)
        [ -n "$nm" ] && echo "    - $id ($nm)" && continue
      fi
      echo "    - $id"
    done
  else
    echo "    (assistant folder not found at $ASSISTANT_DIR)"
  fi
  echo "    (Run with --assistants=<id1,id2,...> or edit STAGE7_ASSISTANTS in .env)"
  echo "============================================================================"
  read -p "Enter STAGE7_ASSISTANTS value (or press Enter for all): " SELECTED_ASSISTANTS
fi

# Update .env with selected assistants
if [ -n "$SELECTED_ASSISTANTS" ]; then
  if grep -q "^STAGE7_ASSISTANTS=" "$ENV_FILE"; then
    sed -i '' -e "s/^STAGE7_ASSISTANTS=.*/STAGE7_ASSISTANTS=${SELECTED_ASSISTANTS}/" "$ENV_FILE" 2>/dev/null || \
    sed -i "s/^STAGE7_ASSISTANTS=.*/STAGE7_ASSISTANTS=${SELECTED_ASSISTANTS}/" "$ENV_FILE"
  else
    echo "STAGE7_ASSISTANTS=${SELECTED_ASSISTANTS}" >> "$ENV_FILE"
  fi
  echo "STAGE7_ASSISTANTS set to: $SELECTED_ASSISTANTS"
else
  if grep -q "^STAGE7_ASSISTANTS=" "$ENV_FILE"; then
    sed -i '' -e "s/^STAGE7_ASSISTANTS=.*/STAGE7_ASSISTANTS=/" "$ENV_FILE" 2>/dev/null || \
    sed -i "s/^STAGE7_ASSISTANTS=.*/STAGE7_ASSISTANTS=/" "$ENV_FILE"
  fi
  echo "STAGE7_ASSISTANTS cleared (all assistants will load)"
fi

# --- 3. Tear down any old containers before rebuilding ---
echo ""
echo "Tearing down previous deployment (if any)..."
docker compose down --remove-orphans

# --- 4. Build Docker images ---
# Cap BuildKit's internal parallelism to avoid snapshot corruption and
# context deadline errors when running many builds concurrently under
# Docker Desktop. 4 is a safe default; lower it if you still see failures.
echo ""
echo "Building Docker images (parallel, BuildKit parallelism capped)..."
export DOCKER_BUILDKIT_MAX_PARALLEL="${DOCKER_BUILDKIT_MAX_PARALLEL:-4}"
if ! docker compose build --parallel ; then
    echo "Error: Docker compose build failed."
    exit 1
fi
echo "Docker images built. ✅"

# --- 5. Start services ---
echo ""
echo "--- Starting Stage7 Services ---"
echo "Initiating Docker Compose..."

# Start in dependency tiers. A single monolithic Compose start can leave
# downstream containers in "Created" when one branch (for example frontend)
# is slow to initialize.
start_tier() {
  echo "Starting: $*"
  if ! docker compose up -d --remove-orphans "$@"; then
    echo "Error: Docker compose could not start tier: $*"
    echo ""
    echo "Container status:"
    docker compose ps -a
    echo ""
    echo "Recent container logs:"
    docker compose logs --no-color --tail=100 2>&1
    exit 1
  fi
}

start_tier mongo redis
sleep 5
start_tier gateway
sleep 5
start_tier artifacts auth vault worker-pool tool-executor
sleep 5
start_tier brain agent-runtime temporal frontend

echo "Waiting for core service health endpoints..."
WAIT_SECONDS=300
ELAPSED=0
HEALTH_URLS=(
  "http://127.0.0.1:3900/api/gateway/health"
  "http://127.0.0.1:3100/api/brain/health"
  "http://127.0.0.1:3400/api/agent-runtime/health"
  "http://127.0.0.1:4100/api/temporal/health"
  "http://127.0.0.1:4200/api/artifacts/health"
  "http://127.0.0.1:3500/api/tool-executor/health"
  "http://127.0.0.1:8080/"
)

while [ "$ELAPSED" -lt "$WAIT_SECONDS" ]; do
  ALL_READY=1
  for URL in "${HEALTH_URLS[@]}"; do
    if ! curl -fsS --max-time 3 "$URL" >/dev/null 2>&1; then
      ALL_READY=0
      break
    fi
  done
  if [ "$ALL_READY" -eq 1 ]; then
    break
  fi
  if [ "$ELAPSED" -eq 60 ]; then
    echo "Core services are still warming; restarting the application tier once..."
    docker compose restart brain agent-runtime temporal tool-executor frontend >/dev/null 2>&1 || true
  fi
  sleep 5
  ELAPSED=$((ELAPSED + 5))
done

if [ "$ALL_READY" -ne 1 ]; then
  echo "Error: Stage7 services did not become ready within ${WAIT_SECONDS} seconds."
  echo ""
  echo "Container status:"
  docker compose ps -a
  echo ""
  echo "Recent container logs:"
  docker compose logs --no-color --tail=100 2>&1
  exit 1
fi

echo ""
echo "Stage7 setup and launch complete! 🎉"
echo "Access the frontend at http://localhost"
echo ""
echo "--- Debugging Information ---"
echo "To check the status of core services:"
echo "  docker compose ps"
echo ""
echo "To view logs for a specific service (e.g., gateway):"
echo "  docker compose logs -f gateway"
echo "To stop services: docker compose down"
