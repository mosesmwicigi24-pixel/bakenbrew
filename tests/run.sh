#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
fixture_id=$(node -p 'require("node:crypto").randomBytes(8).toString("hex")')
CAFE_TEST_PASSWORD=$(node -p 'require("node:crypto").randomBytes(16).toString("hex")')
export CAFE_TEST_PASSWORD

compose=(docker compose --file tests/compose.yaml --project-name "cafe-management-test-$fixture_id")
cleanup() {
  "${compose[@]}" down --volumes --remove-orphans
}
trap cleanup EXIT

"${compose[@]}" up --wait
database_host=$("${compose[@]}" port db 5432)
redis_host=$("${compose[@]}" port redis 6379)
DATABASE_URL="postgresql://cafe_test:$CAFE_TEST_PASSWORD@$database_host/cafe_test" \
  REDIS_URL="redis://:$CAFE_TEST_PASSWORD@$redis_host/0" \
  node --test tests/pilot.test.js
