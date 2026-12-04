#!/usr/bin/env sh
set -eu

if [ ! -f .env.production ]; then
  echo ".env.production is missing. Run scripts/init-prod-env.sh first." >&2
  exit 1
fi

if ! grep -q '^APP_DOMAIN=' .env.production; then
  echo "APP_DOMAIN is missing in .env.production." >&2
  echo "Add APP_DOMAIN=your-domain.com before HTTPS deployment." >&2
  exit 1
fi

docker compose \
  -f docker-compose.prod.yml \
  -f docker-compose.https.yml \
  --env-file .env.production \
  up --build -d

# nginx resolves the api container's address when it loads its config. A
# deploy that recreates only the api gives it a new IP, and without this
# reload every /api request answers 502 from the old address until web
# restarts (this broke the 2026-12-04 backend-only deploy).
docker compose \
  -f docker-compose.prod.yml \
  -f docker-compose.https.yml \
  --env-file .env.production \
  exec -T web nginx -s reload

docker compose \
  -f docker-compose.prod.yml \
  -f docker-compose.https.yml \
  --env-file .env.production \
  ps
