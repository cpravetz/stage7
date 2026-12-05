# Stage7 Setup and Launch Script for Windows
# PowerShell equivalent of setup.sh

$ErrorActionPreference = "Stop" # Exit immediately if a command exits with a non-zero status

# Function to generate a random secret string
function Generate-Secret {
    $chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    $secret = -join ((1..32) | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] })
    return $secret
}

# Function to get env value from file
function Get-Env-Value {
    param (
        [string]$FilePath,
        [string]$Key
    )

    $content = Get-Content $FilePath -ErrorAction SilentlyContinue
    foreach ($line in $content) {
        if ($line -match "^$Key=(.*)$") {
            return $matches[1].Trim()
        }
    }
    return $null
}

# Function to set env value in file
function Set-Env-Value {
    param (
        [string]$FilePath,
        [string]$Key,
        [string]$Value
    )

    $content = Get-Content $FilePath -ErrorAction SilentlyContinue
    $found = $false
    $newContent = @()

    foreach ($line in $content) {
        if ($line -match "^$Key=") {
            $newContent += "$Key=$Value"
            $found = $true
        } else {
            $newContent += $line
        }
    }

    if (-not $found) {
        $newContent += "$Key=$Value"
    }

    $newContent | Set-Content $FilePath
}

# Function to pause script execution and wait for user input
function Press-Any-Key-To-Continue {
    Write-Host ""
    Write-Host "Press any key to continue..." -NoNewline
    $null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
    Write-Host ""
}

# Function to test whether an HTTP(S) URL is reachable (curl preferred, Invoke-WebRequest fallback)
function Test-Url {
    param (
        [string]$Url
    )

    $curl = Get-Command "curl.exe" -ErrorAction SilentlyContinue
    if ($curl) {
        $result = & curl.exe -fsS --max-time 3 "$Url" 2>$null
        return $LASTEXITCODE -eq 0
    }

    try {
        $response = Invoke-WebRequest -Uri $Url -TimeoutSec 3 -ErrorAction Stop
        return $response.StatusCode -lt 400
    } catch {
        return $false
    }
}

Write-Host "🚀 Stage7 Setup and Launch Script 🚀"
Write-Host ""
Write-Host "Profile Structure:"
Write-Host "  - Stage7 services are the default and always run"
Write-Host "  - All services are managed via Docker Compose"
Write-Host "  - Assistant selection: STAGE7_ASSISTANTS controls which assistants load"
Write-Host "  - Use -Assistants to select one, many, or custom assistants"
Write-Host ""

# --- Parse parameters ---
param(
    [string]$Assistants = ""
)
$SelectedAssistants = $Assistants

# --- 1. Check for Docker and Docker Compose prerequisites ---
Write-Host "Checking prerequisites: Docker and Docker Compose..."

$dockerInstalled = Get-Command docker -ErrorAction SilentlyContinue
if (-not $dockerInstalled) {
    Write-Host "Docker is not installed. Please install Docker Desktop:" -ForegroundColor Red
    Write-Host "  https://docs.docker.com/get-docker/"
    exit 1
}

$dockerComposeInstalled = docker compose version 2>$null
if ($LASTEXITCODE -ne 0) {
    Write-Host "Docker Compose (V2) is not installed. Please install or enable it:" -ForegroundColor Red
    Write-Host "  https://docs.docker.com/compose/install/"
    exit 1
}

Write-Host "Docker and Docker Compose are installed. ✅"
Press-Any-Key-To-Continue

# --- 2. Setup .env file ---
Write-Host ""
Write-Host "Setting up .env file..."
$ENV_FILE = ".env"
$ENV_EXAMPLE_FILE = ".env.example"

if (-not (Test-Path $ENV_FILE)) {
    Write-Host "'.env' file not found. Creating from '$ENV_EXAMPLE_FILE'."
    Copy-Item $ENV_EXAMPLE_FILE $ENV_FILE
    Write-Host "'.env' created."
} else {
    Write-Host "'.env' file already exists. Skipping creation."
}

Write-Host ""
Write-Host "============================================================================"
Write-Host "ACTION REQUIRED: Please review and edit your '.env' file."
Write-Host "----------------------------------------------------------------------------"
Write-Host "  - Open the '.env' file in your preferred text editor."
Write-Host "  - Fill in your API keys (e.g., GROQ_API_KEY) and any other custom settings."
Write-Host "  - Ensure 'SHARED_SECRET' and 'ADMIN_SECRET' are left blank for auto-generation,"
Write-Host "    unless you want to set them manually."
Write-Host "  - Set STAGE7_ASSISTANTS to select specific assistants (optional)."
Write-Host "    Format: comma-separated assistant IDs (e.g., cto,hr)"
Write-Host "    Leave empty to load all assistants."
Write-Host "============================================================================"
Press-Any-Key-To-Continue

# Generate and set SHARED_SECRET if not already set or empty
$sharedSecret = Get-Env-Value -FilePath $ENV_FILE -Key "SHARED_SECRET"
if ((Get-Env-Value -FilePath $ENV_FILE -Key "SHARED_SECRET") -eq "") {
    Write-Host "Generating SHARED_SECRET..."
    $GENERATED_SHARED_SECRET = Generate-Secret
    Set-Env-Value -FilePath $ENV_FILE -Key "SHARED_SECRET" -Value $GENERATED_SHARED_SECRET
    Write-Host "SHARED_SECRET set in .env"
} else {
    Write-Host "SHARED_SECRET already set or has a value in .env. Skipping generation."
    $GENERATED_SHARED_SECRET = Get-Env-Value -FilePath $ENV_FILE -Key "SHARED_SECRET"
}

# Generate and set ADMIN_SECRET if not already set or empty
$adminSecret = Get-Env-Value -FilePath $ENV_FILE -Key "ADMIN_SECRET"
if ($adminSecret -eq "") {
    Write-Host "Generating ADMIN_SECRET..."
    $GENERATED_ADMIN_SECRET = Generate-Secret
    Set-Env-Value -FilePath $ENV_FILE -Key "ADMIN_SECRET" -Value $GENERATED_ADMIN_SECRET
    Write-Host "ADMIN_SECRET set in .env"
} else {
    Write-Host "ADMIN_SECRET already set or has a value in .env. Skipping generation."
}

# JWT_SECRET authenticates all user sessions. Generate it once and preserve it
# across rebuilds; changing it invalidates every existing browser session.
$jwtSecret = Get-Env-Value -FilePath $ENV_FILE -Key "JWT_SECRET"
if ($jwtSecret -eq "") {
    Write-Host "Generating JWT_SECRET..."
    $GENERATED_JWT_SECRET = Generate-Secret
    Set-Env-Value -FilePath $ENV_FILE -Key "JWT_SECRET" -Value $GENERATED_JWT_SECRET
    Write-Host "JWT_SECRET set in .env"
} else {
    Write-Host "JWT_SECRET already set or has a value in .env. Skipping generation."
}

Write-Host ".env file setup complete. ✅"
Press-Any-Key-To-Continue

# --- Interactive assistant selection if not provided via CLI ---
if ([string]::IsNullOrWhiteSpace($SelectedAssistants)) {
    Write-Host ""
    Write-Host "============================================================================"
    Write-Host "Assistant Selection"
    Write-Host "============================================================================"
    Write-Host "You can select which assistants to deploy:"
    Write-Host "  1) All assistants (default - leave empty)"
    Write-Host "  2) Specific assistants by ID (comma-separated)"
    Write-Host "     Example: cto,hr"
    Write-Host ""
    Write-Host "Available assistant IDs (from services/worker-pool/assistants/):"
    $ASSISTANT_DIR = "services/worker-pool/assistants"
    if (Test-Path $ASSISTANT_DIR) {
        foreach ($d in Get-ChildItem -Path $ASSISTANT_DIR -Directory) {
            $id = $d.Name
            $name = $id
            $assistantJson = Join-Path $d.FullName "assistant.json"
            if (Test-Path $assistantJson) {
                try {
                    $json = Get-Content $assistantJson -Raw | ConvertFrom-Json
                    if ($json.name) { $name = "$id ($($json.name))" }
                } catch {
                    # fall back to folder name
                }
            }
            Write-Host "    - $name"
        }
    } else {
        Write-Host "    (assistant folder not found at $ASSISTANT_DIR)"
    }
    Write-Host "    (Run with -Assistants=<id1,id2,...> or edit STAGE7_ASSISTANTS in .env)"
    Write-Host "============================================================================"
    $SelectedAssistants = Read-Host "Enter STAGE7_ASSISTANTS value (or press Enter for all)"
}

# Update .env with selected assistants
if (-not [string]::IsNullOrWhiteSpace($SelectedAssistants)) {
    Set-Env-Value -FilePath $ENV_FILE -Key "STAGE7_ASSISTANTS" -Value $SelectedAssistants
    Write-Host "STAGE7_ASSISTANTS set to: $SelectedAssistants"
} else {
    Set-Env-Value -FilePath $ENV_FILE -Key "STAGE7_ASSISTANTS" -Value ""
    Write-Host "STAGE7_ASSISTANTS cleared (all assistants will load)"
}

# --- 3. Tear down any old / orphan containers before rebuilding ---
Write-Host ""
Write-Host "Tearing down previous deployment (if any) to free ports and remove orphans..."
docker compose down --remove-orphans
if ($LASTEXITCODE -ne 0) {
    Write-Host "Warning: docker compose down returned a non-zero exit code. Continuing." -ForegroundColor Yellow
}

# --- 4. Build Docker images ---
# Cap BuildKit's internal parallelism to avoid snapshot corruption and
# context deadline errors when running many builds concurrently under
# Docker Desktop. 4 is a safe default; lower it if you still see failures.
Write-Host ""
Write-Host "Building Docker images (parallel, BuildKit parallelism capped)..."
$env:DOCKER_BUILDKIT_MAX_PARALLEL = "4"
docker compose build --parallel
if ($LASTEXITCODE -ne 0) {
    Write-Host "Error: Docker compose build failed." -ForegroundColor Red
    exit 1
}
Write-Host "Docker images built. ✅"
Press-Any-Key-To-Continue

# --- 5. Start services ---
Write-Host ""
Write-Host "--- Starting Stage7 Services ---"
Write-Host "Initiating Docker Compose..."

# Start in dependency tiers. A single monolithic Compose start can leave
# downstream containers in "Created" when one branch (for example frontend)
# is slow to initialize.
function Start-Tier {
    param (
        [string[]]$Services
    )
    $tierName = $Services -join " "
    Write-Host "Starting: $tierName"
    if (-not (docker compose up -d --remove-orphans @Services)) {
        Write-Host "Error: Docker compose could not start tier: $tierName" -ForegroundColor Red
        Write-Host ""
        Write-Host "Container status:"
        docker compose ps -a
        Write-Host ""
        Write-Host "Recent container logs:"
        docker compose logs --no-color --tail=100 2>&1
        exit 1
    }
}

Start-Tier mongo redis
Start-Sleep -Seconds 5
Start-Tier gateway
Start-Sleep -Seconds 5
Start-Tier artifacts auth vault worker-pool tool-executor
Start-Sleep -Seconds 5
Start-Tier brain agent-runtime temporal frontend

# --- 6. Wait for core service health endpoints ---
Write-Host ""
Write-Host "Waiting for core service health endpoints..."
$WAIT_SECONDS = 300
$ELAPSED = 0
$HEALTH_URLS = @(
    "http://127.0.0.1:3900/api/gateway/health",
    "http://127.0.0.1:3100/api/brain/health",
    "http://127.0.0.1:3400/api/agent-runtime/health",
    "http://127.0.0.1:4100/api/temporal/health",
    "http://127.0.0.1:4200/api/artifacts/health",
    "http://127.0.0.1:3500/api/tool-executor/health",
    "http://127.0.0.1:8080/"
)

$ALL_READY = $false
while ($ELAPSED -lt $WAIT_SECONDS) {
    $ALL_READY = $true
    foreach ($URL in $HEALTH_URLS) {
        if (-not (Test-Url -Url $URL)) {
            $ALL_READY = $false
            break
        }
    }
    if ($ALL_READY) {
        break
    }
    if ($ELAPSED -eq 60) {
        Write-Host "Core services are still warming; restarting the application tier once..."
        docker compose restart brain agent-runtime temporal tool-executor frontend >$null 2>&1
    }
    Start-Sleep -Seconds 5
    $ELAPSED += 5
}

if (-not $ALL_READY) {
    Write-Host "Error: Stage7 services did not become ready within ${WAIT_SECONDS} seconds." -ForegroundColor Red
    Write-Host ""
    Write-Host "Container status:"
    docker compose ps -a
    Write-Host ""
    Write-Host "Recent container logs:"
    docker compose logs --no-color --tail=100 2>&1
    exit 1
}

Write-Host ""
Write-Host "Stage7 setup and launch complete! 🎉"
Write-Host "Access the frontend at http://localhost"
Write-Host ""
Write-Host "--- Debugging Information ---"
Write-Host "To check the status of core services:"
Write-Host "  docker compose ps"
Write-Host ""
Write-Host "To view logs for a specific service (e.g., gateway):"
Write-Host "  docker compose logs -f gateway"
Write-Host "To stop services: docker compose down"
