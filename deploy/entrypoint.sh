#!/bin/sh
# FlagStorm server 컨테이너 엔트리포인트 (NFR-8: docker compose up 한 번으로
# 풀스택 기동 — 신규 볼륨에서도 마이그레이션이 자동 적용되어야 한다).
#
# 순서: DB 마이그레이션 적용 → 서버 기동(exec로 PID 1 승계).
# drizzle migrate는 멱등(__drizzle_migrations 테이블로 적용 이력 추적)이며,
# entrypoint.mjs가 pg 어드바이저리 락으로 동시 레플리카 경합을 직렬화한다.
set -eu

echo "[entrypoint] applying database migrations..."
node /app/entrypoint.mjs

echo "[entrypoint] starting FlagStorm server"
exec node /app/server/dist/index.js