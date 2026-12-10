#!/usr/bin/env bash
# FlagStorm 전체 백업 헬퍼 (FR-O5 / operations.md §4.2).
#
# PostgreSQL pg_dump + Redis RDB 스냅샷을 타임스탬프 디렉터리에 저장한다.
# 크론 예 (매일 03:17 KST — operations.md §4.2):
#   17 3 * * * root /opt/flagstorm/deploy/backup.sh >> /var/log/flagstorm-backup.log 2>&1
#
# 환경 변수:
#   FLAGSTORM_BACKUP_DIR (기본 /var/backups/flagstorm)
#   FLAGSTORM_BACKUP_KEEP (기본 30 — 이 개수만큼 오래된 백업 삭제, 0이면 보관 안 함)
#   FLAGSTORM_DB_USER / FLAGSTORM_DB (기본: flagstorm/flagstorm — compose와 동일)
#
# 실패 정책 (보안 리뷰 dcb7225 MEDIUM 대응): pipefail로 파이프 중단계
# (pg_dump 실패 등) 실패를 감지하고, BGSAVE 대기가 소진되면 조용히 통과하지
# 않고 실패로 종료하며, 성공 보고 전에 gzip 무결성을 검증한다 — fail-open
# (조용한 백업 손상) 방지.
# (bash — pipefail 사용; /bin/sh(dash)에는 pipefail가 없다)
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
BACKUP_DIR=${FLAGSTORM_BACKUP_DIR:-/var/backups/flagstorm}
KEEP=${FLAGSTORM_BACKUP_KEEP:-30}
STAMP=$(date +%F-%H%M)
OUT="$BACKUP_DIR/flagstorm-$STAMP"

mkdir -p "$OUT"
cd "$SCRIPT_DIR"
COMPOSE="docker compose -f docker-compose.yml"

# 1) PostgreSQL 덤프 (operations.md §4.2와 동일한 파이프라인).
#    --clean --if-exists: 기동 시 마이그레이션이 이미 스키마를 만들고 있으므로,
#    DROP 문 없는 평문 덤프를 라이브 DB에 재수입하면 "already exists" 충돌이
#    난다. DROP IF EXISTS문을 포함해 복구 경로(§4.2)를 신뢰 가능하게 만든다.
$COMPOSE exec -T postgres pg_dump --clean --if-exists \
  -U "${FLAGSTORM_DB_USER:-flagstorm}" \
  "${FLAGSTORM_DB:-flagstorm}" | gzip > "$OUT/postgres.sql.gz"

# 2) Redis 스냅샷 — BGSAVE 후 완료까지 대기, RDB를 컨테이너에서 복사.
#    대기가 소진되면 실패로 종료 (조용한 미완료 스냅샷 방지).
$COMPOSE exec -T redis redis-cli BGSAVE > /dev/null
# BGSAVE는 비동기다 — 시작(in_progress:1)을 확인한 뒤 완료(:0)까지 대기한다.
# 시작 확인 없이는 첫 INFO 체크가 BGSAVE 시작 전에 in_progress:0을 읽어
# "완료"로 오인하고 (구) RDB를 복사할 수 있다.
started=0
i=0
while [ "$i" -lt 15 ]; do
  if $COMPOSE exec -T redis redis-cli INFO persistence \
    | grep -q "rdb_bgsave_in_progress:1"; then
    started=1
    break
  fi
  sleep 1
  i=$((i + 1))
done
if [ "$started" -ne 1 ]; then
  echo "ERROR: BGSAVE가 15초 안에 시작되지 않았다 — 백업 중단: $OUT" >&2
  exit 1
fi
i=0
bgsave_done=0
while [ "$i" -lt 30 ]; do
  if $COMPOSE exec -T redis redis-cli INFO persistence \
    | grep -q "rdb_bgsave_in_progress:0"; then
    bgsave_done=1
    break
  fi
  sleep 1
  i=$((i + 1))
done
if [ "$bgsave_done" -ne 1 ]; then
  echo "ERROR: BGSAVE가 30초 안에 완료되지 않았다 — 백업 중단: $OUT" >&2
  exit 1
fi
$COMPOSE cp redis:/data/dump.rdb "$OUT/redis-dump.rdb"

# 3) 덤프 무결성 검증 — 성공 보고 전 확인 (손상/빈 백업의 조용한 통과 방지)
gzip -t "$OUT/postgres.sql.gz"
[ -s "$OUT/postgres.sql.gz" ] || {
  echo "ERROR: postgres 덤프가 비어 있다 — 백업 중단: $OUT" >&2
  exit 1
}
[ -s "$OUT/redis-dump.rdb" ] || {
  echo "ERROR: redis RDB가 비어 있다 — 백업 중단: $OUT" >&2
  exit 1
}

# 4) 매니페스트 (복원 검증용 메타데이터)
{
  echo "created=$(date -Is)"
  echo "host=$(hostname)"
  echo "postgres_bytes=$(stat -c %s "$OUT/postgres.sql.gz")"
  echo "redis_bytes=$(stat -c %s "$OUT/redis-dump.rdb")"
} > "$OUT/MANIFEST"

# 5) 보관 정책 — KEEP개 초과분 삭제 (0이면 보관 제한 없음).
#    매칭 없음으로 ls가 실패해도 백업 자체는 성공이므로 pipefail과 함께 || true.
if [ "$KEEP" -gt 0 ]; then
  { ls -1dt "$BACKUP_DIR"/flagstorm-* 2>/dev/null || true; } \
    | tail -n +$((KEEP + 1)) | xargs -r rm -rf
fi

echo "backup complete: $OUT"