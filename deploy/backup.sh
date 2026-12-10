#!/bin/sh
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
set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
BACKUP_DIR=${FLAGSTORM_BACKUP_DIR:-/var/backups/flagstorm}
KEEP=${FLAGSTORM_BACKUP_KEEP:-30}
STAMP=$(date +%F-%H%M)
OUT="$BACKUP_DIR/flagstorm-$STAMP"

mkdir -p "$OUT"
cd "$SCRIPT_DIR"
COMPOSE="docker compose -f docker-compose.yml"

# 1) PostgreSQL 덤프 (operations.md §4.2와 동일한 파이프라인)
$COMPOSE exec -T postgres pg_dump -U "${FLAGSTORM_DB_USER:-flagstorm}" \
  "${FLAGSTORM_DB:-flagstorm}" | gzip > "$OUT/postgres.sql.gz"

# 2) Redis 스냅샷 — BGSAVE 후 완료까지 대기, RDB를 컨테이너에서 복사
$COMPOSE exec -T redis redis-cli BGSAVE > /dev/null
i=0
while [ "$i" -lt 30 ]; do
  if $COMPOSE exec -T redis redis-cli INFO persistence \
    | grep -q "rdb_bgsave_in_progress:0"; then
    break
  fi
  sleep 1
  i=$((i + 1))
done
$COMPOSE cp redis:/data/dump.rdb "$OUT/redis-dump.rdb"

# 3) 매니페스트 (복원 검증용 메타데이터)
{
  echo "created=$(date -Is)"
  echo "host=$(hostname)"
  echo "postgres_bytes=$(stat -c %s "$OUT/postgres.sql.gz")"
  echo "redis_bytes=$(stat -c %s "$OUT/redis-dump.rdb")"
} > "$OUT/MANIFEST"

# 4) 보관 정책 — KEEP개 초과분 삭제 (0이면 보관 제한 없음)
if [ "$KEEP" -gt 0 ]; then
  ls -1dt "$BACKUP_DIR"/flagstorm-* 2>/dev/null | tail -n +$((KEEP + 1)) \
    | xargs -r rm -rf
fi

echo "backup complete: $OUT"