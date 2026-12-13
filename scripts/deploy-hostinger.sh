#!/usr/bin/env bash
# OrderFlow — Turnkey Hostinger VPS (Ubuntu 22.04/24.04) Deployment Script
# Usage: bash scripts/deploy-hostinger.sh
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$APP_DIR"

echo "=== OrderFlow Hostinger VPS + Supabase Deployment ==="

# 1. Install Docker & Docker Compose plugin if missing
if ! command -v docker >/dev/null 2>&1; then
  echo "[1/5] Installing Docker Engine..."
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker || true
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "[ERROR] docker compose plugin not found. Install docker-compose-plugin and re-run."
  exit 1
fi

# 2. Configure UFW Firewall safely (allow SSH 22, HTTP 80, HTTPS 443)
if command -v ufw >/dev/null 2>&1; then
  echo "[2/5] Ensuring firewall allows 22, 80, 443..."
  ufw allow 22/tcp >/dev/null 2>&1 || true
  ufw allow 80/tcp >/dev/null 2>&1 || true
  ufw allow 443/tcp >/dev/null 2>&1 || true
fi

# 3. Verify .env exists and required production variables are set
if [ ! -f ".env" ]; then
  cp .env.example .env
  echo "[ACTION REQUIRED] Created .env from .env.example."
  echo "Fill in DOMAIN, APP_URL, ALLOWED_ORIGINS, DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SESSION_SECRET, DATA_ENCRYPTION_KEY, OWNER_EMAIL, OWNER_PASSWORD then re-run this script."
  exit 1
fi

set -a
# shellcheck disable=SC1091
source .env
set +a

missing=()
for var in DOMAIN APP_URL ALLOWED_ORIGINS DATABASE_URL SUPABASE_URL SUPABASE_SERVICE_ROLE_KEY SESSION_SECRET DATA_ENCRYPTION_KEY OWNER_PASSWORD; do
  if [ -z "${!var:-}" ] || [ "${!var}" = "app.yourdomain.com" ] || [ "${!var}" = "https://app.yourdomain.com" ]; then
    missing+=("$var")
  fi
done

if [ "${#missing[@]}" -gt 0 ]; then
  echo "[ERROR] Missing or placeholder values in .env: ${missing[*]}"
  exit 1
fi

chmod 600 .env

# 4. Build and start containers (Caddy + Next.js Web + Node.js API)
echo "[3/5] Building and starting OrderFlow stack..."
docker compose up -d --build --remove-orphans

# 5. Verify health endpoint
echo "[4/5] Waiting for API health check..."
for i in $(seq 1 30); do
  if docker compose exec -T api wget -qO- http://127.0.0.1:3000/api/health 2>/dev/null | grep -q '"ok":true'; then
    echo "[5/5] OrderFlow is LIVE and healthy!"
    docker compose exec -T api wget -qO- http://127.0.0.1:3000/api/health
    echo ""
    echo "URL: ${APP_URL}"
    exit 0
  fi
  sleep 2
done

echo "[ERROR] Health check did not pass in time. Recent logs:"
docker compose logs --tail=60 api web caddy
exit 1
