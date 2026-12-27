#!/usr/bin/env bash
# Starts a throwaway PostgreSQL for database tests (bound to localhost only).
# Then run the tests with: TEST_DATABASE_URL=postgres://test:test@127.0.0.1:5433/postgres pnpm test
# Stop and remove it with: scripts/test-db.sh stop
set -euo pipefail
NAME=supportmain-test-db
if [ "${1:-start}" = "stop" ]; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  echo "Test database removed."
  exit 0
fi
if ! docker ps --format '{{.Names}}' | grep -qx "$NAME"; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test \
    -p 127.0.0.1:5433:5432 --tmpfs /var/lib/postgresql/data postgres:17-alpine >/dev/null
fi
until docker exec "$NAME" pg_isready -U test >/dev/null 2>&1; do sleep 1; done
echo "Test database ready: postgres://test:test@127.0.0.1:5433/postgres"
