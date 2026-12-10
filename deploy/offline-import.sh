#!/bin/sh
# 에어갭/오프라인 배포 — 이미지 번들 import (NFR-8, operations.md §7.1).
# 오프라인 호스트에서 실행: tar.gz 번들을 docker 이미지로 적재한다.
#
# 사용: deploy/offline-import.sh <번들.tar.gz> [데이터백업.sql.gz]
#   데이터백업(backup.sh 산출물)이 주어지면 스택 기동 후 주입한다.
set -eu

BUNDLE=${1:?사용법: offline-import.sh <번들.tar.gz> [데이터백업.sql.gz]}
DATA=${2:-}
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)

echo "[offline-import] loading images from $BUNDLE ..."
gunzip -c "$BUNDLE" | docker load

echo "[offline-import] starting stack (no build)..."
docker compose -f "$SCRIPT_DIR/docker-compose.yml" up -d --no-build

if [ -n "$DATA" ]; then
  echo "[offline-import] restoring database from $DATA ..."
  gunzip -c "$DATA" | docker compose -f "$SCRIPT_DIR/docker-compose.yml" \
    exec -T postgres psql -U "${FLAGSTORM_DB_USER:-flagstorm}" \
    "${FLAGSTORM_DB:-flagstorm}"
fi

echo "[offline-import] done"