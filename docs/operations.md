# FlagStorm 운영 가이드 (M5)

> 버전: 1.1.0 · 2026-12-10 · 대상: 셀프호스팅 운영자
> 근거: `docs/05-m5-plan.md` §3.3~§3.5 (FR-O1..O5, NFR-7/8), `docs/01-charter.md` §3~§4
> 변경: 1.1.0 — 문서-코드 드리픽 해소 (`/metrics`·백업/복구 엔드포인트·스케일아웃 오버라이드를
> 실제 제품 기능으로 기술). 관련: [관리자 가이드](admin-guide.md), [문제 제작자 가이드](challenge-creator-guide.md)

이 문서는 FlagStorm CTF 플랫폼의 설치, 백업/복구, 스케일아웃, 관측성,
에어갭(오프라인) 배포, 업그레이드/트러블슈팅을 다룬다.

---

## 1. 아키텍처 개요

단일 호스트 기본 토폴로지 (헌장 §3: `docker compose up` 한 번으로 풀스택 기동):

```
[Caddy :80/:443] ──/api,/ws,/healthz──▶ [server:3000] ──▶ [postgres:5432]
        │                                      │            [redis:6379]
        └──/ (SPA)────────────────────▶ [web:8080]          [docker.sock 마운트]
        │
        └──*.{domain}──▶ [web]  (팀 와일드카드 서브도메인)
```

- **server**: Fastify + Drizzle(node-postgres) + Redis. 상태 없음(HMAC 세션,
  Redis pub/sub WS fan-out) → LB 뒤 수평 확장 가능.
- **web**: 정적 SPA (Vite 빌드, nginx 서빙).
- **postgres/redis**: 데이터와 실시간 상태. Redis는 리더보드 sorted set +
  WS fan-out + 헬스체크 이력 공유에 사용된다.
- **Docker 데몬**: server 컨테이너가 `/var/run/docker.sock`로 마운트되어
  DockerProvider(레인지/서비스 인스턴스 프로비저닝)가 데몬에 도달한다.

## 2. 설치

### 2.1 전제 조건

- Docker Engine 24+ 및 Docker Compose v2 (`docker compose` 명령).
- 호스트에서 Docker 데몬이 실행 중이고, server 컨테이너가 소켓에 접근할
  수 있을 것 (기본: `/var/run/docker.sock`, GID 999 — §7 트러블슈팅 참조).
- 도메인 1개 + 와일드카드 DNS (팀 서브도메인 `{team}.{domain}` 사용 시).

### 2.2 환경 변수 (`.env`)

`deploy/docker-compose.yml`이 요구하는 필수 변수:

| 변수 | 필수 | 용도 |
|---|---|---|
| `FLAGSTORM_DOMAIN` | 권장 | Caddy 사이트 주소 + 팀 와일드카드 (`*.{domain}`) |
| `FLAGSTORM_DB_PASSWORD` | 예 | PostgreSQL 비밀번호 |
| `FLAGSTORM_SESSION_SECRET` | 예 | 세션 토큰 HMAC 서명 키 (32바이트 이상 랜덤 권장) |
| `FLAGSTORM_EVENT_FLAG_SECRET` | 예 | dynamic_hmac 플래그 검증용 이벤트 시크릿 |
| `FLAGSTORM_DB` / `FLAGSTORM_DB_USER` | 아니오 | DB 이름/사용자 (기본 `flagstorm`) |
| `FLAGSTORM_WEBHOOK_SECRET_KEY` | 아니오 | 웹훅 서명 키 |
| `DOCKER_GID` | 아니오 | 호스트 docker.sock 그룹 GID (기본 999) |
| `FLAGSTORM_DOCKER_HOST` | 아니오 | DockerProvider 연결 (기본 `unix:///var/run/docker.sock`) |
| `DB_POOL_MAX` | 아니오 | node-postgres 풀 최대 커넥션 (스케일아웃 시 20-50, 기본 10) |
| `METRICS_TOKEN` | 아니오 | 설정 시 `/metrics`가 Bearer 토큰 요구 |

시크릿 생성 예시:

```bash
openssl rand -hex 32   # SESSION_SECRET / EVENT_FLAG_SECRET 각각 1회
```

### 2.3 기동

```bash
FLAGSTORM_DOMAIN=ctf.example.com \
FLAGSTORM_DB_PASSWORD='...' \
FLAGSTORM_SESSION_SECRET='...' \
FLAGSTORM_EVENT_FLAG_SECRET='...' \
docker compose -f deploy/docker-compose.yml up -d
```

기동 확인:

```bash
curl -fsS http://localhost/healthz    # 서버 헬스
curl -fsS http://localhost/readyz     # 준비 상태 (DB/Redis + docker 데몬)
```

마이그레이션은 기동 시 자동 적용된다 (drizzle-kit — §6 업그레이드 참조).

## 3. Docker 소켓 마운트 — 보안 트레이드오프

서버 컨테이너에 `/var/run/docker.sock`를 마운트하면 **루트 상당 호스트
접근권한**을 얻는다 (컨테이너 생성/삭제 = 임의 코드 실행 가능). 두 옵션:

### 옵션 A: 직접 소켓 마운트 (기본 — 이 compose의 현재 설정)

- 간단, 추가 서비스 없음.
- 트레이드오프: 위와 동일. 신뢰된 싱글 조직(self-hosted) 배포에 적합.

### 옵션 B: 소켓 프록시 (강화 배포 권장)

`tecnativa/docker-socket-proxy`를 추가하고 서버는 프록시만 참조한다:

```yaml
  docker-socket-proxy:
    image: tecnativa/docker-socket-proxy
    environment:
      CONTAINERS: 1   # 레인지/서비스 인스턴스에 필요한 API만 허용
      IMAGES: 1       # snapshotInstance(commit)에 필요
      NETWORKS: 1
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    restart: unless-stopped

  server:
    environment:
      DOCKER_HOST: tcp://docker-socket-proxy:2375
    # Volumes: 소켓 직접 마운트 제거 (프록시가 대체)
```

프록시로 노출할 API는 최소화된 상태로 유지한다 (예: `CONTAINERS,IMAGES,
NETWORKS,VOLUMES` 정도면 충분).

## 4. 백업 / 복구 (FR-O5)

### 4.1 원클릭 스냅샷 (이벤트 스코프)

이벤트 단위 복구 지점은 백업 API로 관리한다 (FR-O5). 관리 콘솔의
백업/복구 탭에서도 동일한 기능을 제공한다.

- `POST /api/events/:slug/backup` — 이벤트 데이터(FR-P3 export 확장:
  challenges/teams/scoring/submissions/services/hills + 레인지 템플릿
  참조)를 `backup_snapshots` 행으로 저장.
- `GET /api/events/:slug/backups` — 스냅샷 목록.
- `POST /api/events/:slug/backups/:id/restore` — 멱등 재수입
  (자연 키 upsert: event slug, challenge slug, team slug — 중복 없음).

### 4.2 전체 DB DR (호스트 수준)

전체 DB 재해복구는 `pg_dump` 크론으로 운영한다:

```bash
# /etc/cron.d/flagstorm-backup — 매일 03:17 KST
17 3 * * * root docker compose -f /opt/flagstorm/deploy/docker-compose.yml \
  exec -T postgres pg_dump -U flagstorm flagstorm | gzip > \
  /var/backups/flagstorm/flagstorm-$(date +\%F-\%H\%M).sql.gz
```

복구:

```bash
gunzip -c /var/backups/flagstorm/flagstorm-YYYY-MM-DD-HHMM.sql.gz | \
  docker compose -f deploy/docker-compose.yml exec -T postgres \
  psql -U flagstorm flagstorm
```

권장 정책: 일 1회 + 이벤트 시작/종료 시점 수동 스냅샷, 30일 보관,
백업 파일은 DB와 별볼 저장소(NFS/_object storage)에.

### 4.3 Redis

리더보드/헬스 이력은 원장(scoring_events)에서 재구성 가능하다 — Redis는
캐시성 상태로 보고, DR 시 복원 후 원장 폴드로 재동기화한다 (서버 기동 시
리더보드 복원 훅이 수행).

## 5. 스케일아웃 (NFR-8)

M1 부하 테스트 근거(`.omc/reviews/m1-loadtest-evidence.md` §7) 기반 경로:

1. **상태 없는 API**: 이미 충족 (HMAC 세션, Redis pub/sub WS fan-out).
   LB 뒤 N개 서버 레플리카 추가 — 인스턴스 추가에 코드 변경 불필요.
2. **DB 풀**: `DB_POOL_MAX` 환경변수 (기본 10 → 스케일아웃 시 20-50).
   레플리카 수 × 풀max가 PostgreSQL `max_connections` 이내인지 확인.
3. **리더보드 핫패스**: `hgetall` 배치/파이프라인 또는 점수 델타 퍼블리시
   (스케일아웃 전 최적화 권장 — M1 근거 §5).
4. **teamTotal**: Redis sorted set 러닝 토탈 또는 복합 인덱스.
5. **검증 런**: k6 분산, 1000팀 ≥1시간 (`loadtest/k6-scaleout.js`).

스케일아웃 오버라이드는 `deploy/docker-compose.scaleout.yml`이 제공하며
기본 compose 위에 중복 지정(`-f`)으로 중첩한다:

```yaml
# deploy/docker-compose.scaleout.yml
services:
  server:
    deploy:
      replicas: 3
    environment:
      DB_POOL_MAX: "30"
```

검증 런은 `loadtest/k6-scaleout.js` (k6 분산, 1000팀 ≥1시간)로 수행한다.

Caddy는 `server:3000`을 라운드로빈으로 프록시한다 (compose 서비스 이름
해상 — 레플리카 간 자동 분산).

## 6. 관측성 (NFR-7)

### 6.1 엔드포인트

- `GET /healthz` — 프로세스 생존.
- `GET /readyz` — 준비 상태: DB/Redis 도달 + **provider=docker일 때 Docker
  데몬 도달성**.
- `GET /metrics` — Prometheus 메트릭 (prom-client):
  - `http_requests_total{route,method,status}`
  - `http_request_duration_seconds` (histogram)
  - `submissions_total{result}`
  - `ws_connections_active` (gauge)
  - `range_environments_by_status` (gauge — FR-O3 대시보드 입력)
  - `scoring_events_appended_total` (counter)
  - `instance_ttl_transitions_total` (counter)
  - training 진행률 gauge
- 인증: 기본 비인증(내부 네트워크 가정) 또는 `METRICS_TOKEN` 설정 시
  Bearer 토큰 요구.

### 6.2 스크레이프 설정 예시

```yaml
# prometheus.yml
scrape_configs:
  - job_name: flagstorm
    metrics_path: /metrics
    static_configs:
      - targets: ['server:3000']
```

Grafana 대시보드(선택)는 compose 프로파일 `monitoring`으로 추가 가능:

```bash
docker compose -f deploy/docker-compose.yml --profile monitoring up -d
```

### 6.3 로그

pino JSON 구조화 로그. 로그 마스킹 — 플래그/비밀이 로그에 노출되지 않도록
redaction 설정 적용 (`request.id`, `team.slug` 등 안전한 필드만).

## 7. 에어갭 / 오프라인 배포 (NFR-8)

인터넷이 차단된 환경 배포 경로:

### 7.1 이미지 번들

```bash
# 온라인 호스트에서 — 이미지 tar 번들
docker compose -f deploy/docker-compose.yml build
docker save flagstorm-server flagstorm-web postgres:16-alpine redis:7-alpine caddy:2-alpine \
  | gzip > flagstorm-images.tar.gz

# 오프라인 호스트에서 — 적재
gunzip -c flagstorm-images.tar.gz | docker load
docker compose -f deploy/docker-compose.yml up -d --no-build
```

### 7.2 npm 오프라인

빌드 단계 의존성:

- `npm ci --offline` (로컬 npm 캐시 존재 시) 또는
- 레지스트리 미러: `npm config set registry https://mirror.internal/` 후
  `npm ci`.
- 모노레포 workspaces이므로 루트에서 1회 설치면 충분.

### 7.3 데이터

`pg_dump` 백업 파일(§4.2)을 오프라인 환경으로 이관 후 §4.2의 복구 절차대로
복원.

## 8. 업그레이드 / 마이그레이션

- 스키마 변경은 drizzle-kit 마이그레이션으로 관리 (`server/drizzle.config.ts`).
- 기동 시 자동 마이그레이션 적용 — 업그레이드 전 §4.2 백업 권장.
- 롤백: 이전 이미지 태그로 compose 이미지만 되돌리고, 스키마는 마이그레이
  히스토리 역순 적용(수동 SQL) 또는 백업 복원.

## 9. 트러블슈팅

| 증상 | 원인 | 조치 |
|---|---|---|
| 레인지 환경 생성은 되나 컨테이너가 안 뜸 | server 컨테이너가 docker.sock 접근 불가 (GID 불일치) | 호스트 `stat -c %g /var/run/docker.sock`로 GID 확인 → `DOCKER_GID=<gid>` 재기동 |
| `/readyz` 503 | DB/Redis 미준비 또는 docker 데몬 unreachable | `docker compose ps`, `docker info` 확인 |
| WS 연결 끊김 다수 | 레플리카 간 pub/sub 불일치 | Redis 단일 인스턴스 공유 확인, `REDIS_URL` 검증 |
| 리더보드 점수 음수/이상 | 원장 폴드 불일치 | `scoring_events` 재폴드 (리더보드 복원 훅) — 점수 원장은 불변이므로 안전 |
| 템플릿 업데이트 후 실행 중 환경이 예전 스펙 | 버저닝 설계 (FR-C1) — 의도된 동작 | `reset_latest` 액션으로 현재 템플릿 재해결 |
| 디스크 쿼터 미적용 | docker storage-opt 드라이버 의존 | `diskMb`는 advisory로 수용 — 문서화된 한계 (plan §7-2) |