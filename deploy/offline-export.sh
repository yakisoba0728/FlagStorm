#!/bin/sh
# 에어갭/오프라인 배포 — 이미지 번들 export (NFR-8, operations.md §7.1).
# 온라인 호스트에서 실행: 빌드 후 전체 이미지를 tar.gz 번들로 저장한다.
#
# 사용: deploy/offline-export.sh [출력파일]
#   기본 출력: flagstorm-images-YYYY-MM-DD.tar.gz (현재 디렉터리)
set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
STAMP=$(date +%F)
OUT=${1:-"flagstorm-images-$STAMP.tar.gz"}

echo "[offline-export] building images..."
docker compose -f "$SCRIPT_DIR/docker-compose.yml" build

echo "[offline-export] saving images to $OUT ..."
docker save flagstorm-server flagstorm-web \
  postgres:16-alpine redis:7-alpine caddy:2-alpine | gzip > "$OUT"

echo "[offline-export] done: $OUT ($(du -h "$OUT" | cut -f1))"
echo "오프라인 호스트: gunzip -c $OUT | docker load && docker compose up -d --no-build"