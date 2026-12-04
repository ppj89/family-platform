#!/usr/bin/env bash
set -euo pipefail

PROJECT_NAME="${PROJECT_NAME:-family-platform-prod-smoke}"
WEB_PORT="${WEB_PORT:-18080}"
WEB_BASE_URL="${WEB_BASE_URL:-http://127.0.0.1:${WEB_PORT}}"
ENV_FILE="${ENV_FILE:-}"
KEEP_STACK="${KEEP_STACK:-false}"
PYTHON_BIN="${PYTHON_BIN:-python3}"

created_env=""

for required_bin in curl docker openssl "$PYTHON_BIN"; do
  if ! command -v "$required_bin" >/dev/null 2>&1; then
    echo "$required_bin is required for the production stack smoke test." >&2
    exit 1
  fi
done

cleanup() {
  status=$?
  docker rm -f "${PROJECT_NAME}-ip-filler" >/dev/null 2>&1 || true
  if [ "$KEEP_STACK" != "true" ]; then
    docker compose -p "$PROJECT_NAME" -f docker-compose.prod.yml --env-file "$ENV_FILE" down -v >/dev/null 2>&1 || true
  fi
  if [ -n "$created_env" ]; then
    rm -f "$created_env"
  fi
  exit "$status"
}

secret() {
  openssl rand -base64 "$1" | tr '+/' '-_' | tr -d '=' | tr -d '\n'
}

if [ -z "$ENV_FILE" ]; then
  created_env="$(mktemp)"
  ENV_FILE="$created_env"
  cat > "$ENV_FILE" <<EOF
POSTGRES_DB=family_platform
POSTGRES_USER=family_app
POSTGRES_PASSWORD=$(secret 36)
APP_CORS_ALLOWED_ORIGINS=$WEB_BASE_URL
APP_SECURITY_TOKEN_SECRET=$(secret 72)
APP_SECURITY_TOKEN_VALIDITY_SECONDS=86400
APP_MEDIA_MAX_FILE_SIZE=30MB
APP_MEDIA_MAX_REQUEST_SIZE=40MB
APP_MEDIA_MAX_FILES_PER_POST=6
APP_MEDIA_MAX_REFERENCE_LENGTH=2048
APP_MEDIA_SIZE_LIMITS_ENABLED=false
# APP_MEDIA_MAX_IMAGE_SIZE=8MB
# APP_MEDIA_MAX_VIDEO_SIZE=30MB
APP_MEDIA_STORAGE_PATH=/app/uploads
APP_MEDIA_PUBLIC_URL_PREFIX=/api/media/files
VITE_API_BASE_URL=/api
WEB_PORT=$WEB_PORT
APP_DOMAIN=localhost
DB_VOLUME_NAME=${PROJECT_NAME}_db
UPLOADS_VOLUME_NAME=${PROJECT_NAME}_uploads
DB_CONTAINER_NAME=${PROJECT_NAME}-db
API_CONTAINER_NAME=${PROJECT_NAME}-api
WEB_CONTAINER_NAME=${PROJECT_NAME}-web
CADDY_CONTAINER_NAME=${PROJECT_NAME}-caddy
EOF
fi

trap cleanup EXIT

docker compose -p "$PROJECT_NAME" -f docker-compose.prod.yml --env-file "$ENV_FILE" up --build -d

for _ in $(seq 1 60); do
  if curl -fsS "$WEB_BASE_URL/health" >/dev/null 2>&1 && curl -fsS "$WEB_BASE_URL/api/health" >/dev/null 2>&1; then
    # Regression: a backend-only deploy recreates just the api container,
    # which gets a new IP. The web proxy has to follow it; nginx used to
    # resolve "api" once at start and kept answering 502 from the old IP.
    api_ip() {
      docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}'         "$(docker compose -p "$PROJECT_NAME" -f docker-compose.prod.yml --env-file "$ENV_FILE" ps -q api)"
    }
    old_ip="$(api_ip)"
    # Take the api's address while it is down so the recreated container is
    # guaranteed a different one (a plain recreate can be handed the same IP
    # back, which would hide the problem).
    docker compose -p "$PROJECT_NAME" -f docker-compose.prod.yml --env-file "$ENV_FILE" stop api
    docker run -d --rm --name "${PROJECT_NAME}-ip-filler" --network "${PROJECT_NAME}_default" alpine:3.24 sleep 300 >/dev/null
    docker compose -p "$PROJECT_NAME" -f docker-compose.prod.yml --env-file "$ENV_FILE" up -d --force-recreate --no-deps api
    new_ip="$(api_ip)"
    echo "api container address: $old_ip -> $new_ip"
    docker rm -f "${PROJECT_NAME}-ip-filler" >/dev/null 2>&1 || true
    # Same step scripts/deploy-prod-https.sh runs after "up".
    docker compose -p "$PROJECT_NAME" -f docker-compose.prod.yml --env-file "$ENV_FILE" exec -T web nginx -s reload
    proxy_recovered=0
    for _ in $(seq 1 60); do
      if curl -fsS "$WEB_BASE_URL/api/health" >/dev/null 2>&1; then
        proxy_recovered=1
        break
      fi
      sleep 2
    done
    if [ "$proxy_recovered" != 1 ]; then
      echo "Production stack smoke test failed: web proxy did not reach the recreated api container." >&2
      exit 1
    fi
    if ! API_BASE_URL="$WEB_BASE_URL/api" PYTHON_BIN="$PYTHON_BIN" DB_CONTAINER_NAME="${PROJECT_NAME}-db" sh scripts/test-go-api.sh; then
      docker compose -p "$PROJECT_NAME" -f docker-compose.prod.yml --env-file "$ENV_FILE" logs --tail 60 web api >&2 || true
      exit 1
    fi
    echo "Production stack smoke test passed at $WEB_BASE_URL"
    exit 0
  fi
  sleep 2
done

docker compose -p "$PROJECT_NAME" -f docker-compose.prod.yml --env-file "$ENV_FILE" ps
docker compose -p "$PROJECT_NAME" -f docker-compose.prod.yml --env-file "$ENV_FILE" logs
echo "Production stack smoke test failed: $WEB_BASE_URL did not become healthy." >&2
exit 1
