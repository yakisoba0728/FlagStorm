# FlagStorm 운영 가이드 (M5)

> 버전: 1.2.0 · 2026-12-11 · 대상: 셀프호스팅 운영자
> 근거: `docs/05-m5-plan.md` §3.3~§3.5 (FR-O1..O5, NFR-7/8), `docs/01-charter.md` §3~§4
> 변경: 1.2.0 — 코드 정합 재검증: 실제 메트릭 목록(`metrics.ts`), readyz 검사 범위,
> 복구 엔드포인트 경로, `backup.sh`/`offline-*.sh` 헬퍼 참조, 스케일아웃 오버라이드
> 예시 (`scale` + 업스트림 열거). 1.1.0 — 문서-코드 드리픽 해소.
> 관련: [관리자 가이드](admin-guide.md), [문제 제작자 가이드](challenge-creator-guide.md)

이 문서는 FlagStorm CTF 플랫폼의 설치, 백업/복구, 스케일아웃, 관측성,
에어갭(오프라인) 배포, 업그레이드/트러블슈팅을 다룬다.

---

## 1. 아키텍처 개요

단일 호스트 기본 토폴로지 (헌장 §3: `docker compose up` 한 번으로 풀스택 기동):

```
[Caddy :80/:443] ──/api,/ws,/healthz,/readyz,/metrics──▶ [server:3000] ──▶ [postgres:5432]
        │                                                        [redis:6379]
        └──/ (SPA)────────────────────────────────▶ [web:8080]   [docker.sock 마운트]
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
| `FLAGSTORM_DOMAIN` | 권장 | Caddy 사이트 주소 + 팀 와일드카드 (`*.{domain}`) (기본 `localhost`) |
| `FLAGSTORM_DB_PASSWORD` | 예 | PostgreSQL 비밀번호 |
| `FLAGSTORM_SESSION_SECRET` | 예 | 세션 토큰 HMAC 서명 키 (32바이트 이상 랜덤 권장) |
| `FLAGSTORM_EVENT_FLAG_SECRET` | 예 | dynamic_hmac 플래그 검증용 이벤트 시크릿 |
| `FLAGSTORM_DB` / `FLAGSTORM_DB_USER` | 아니오 | DB 이름/사용자 (기본 `flagstorm`) |
| `FLAGSTORM_COOKIE_SECURE` | 아니오 | 세션 쿠키 Secure 플래그 (기본 `true` — HTTP 비-localhost 도메인은 `false` 권장) |
| `FLAGSTORM_CORS_ORIGINS` | 아니오 | CORS 허용 출처 쉼표 목록 (기본 `http://localhost:5173` — 프로덕션 도메인 설정) |
| `FLAGSTORM_RATE_LIMIT_MAX` / `FLAGSTORM_RATE_LIMIT_WINDOW_SEC` | 아니오 | 전역 IP 레이트 리밋 (기본 300/60s — 부하 측정 시 `RATE_LIMIT_MAX=30000` 오버라이드 사례, M1 근거) |
| `FLAGSTORM_TRUST_PROXY` | 아니오 | 신뢰할 프록시 hop — 쉼표 구분 이름 루프백/CIDR 또는 `true` (기본 `loopback,linklocal,uniquelocal`: 로컬/사설 프록시 뒤 XFF 신뢰, 직접 노출 시 XFF 위조로 per-IP 레이트 리밋 우회 차단) |
| `FLAGSTORM_WEBHOOK_SECRET_KEY` | 아니오 | 웹훅 서명 키 (전달 파이프라인 구현 시 사용 — 백로그) |
| `DOCKER_GID` | 아니오 | 호스트 docker.sock 그룹 GID (기본 999) |
| `FLAGSTORM_ALLOWED_REGISTRIES` | 아니오 | 이미지 레지스트리 allowlist (쉼표 구분, 예 `ghcr.io,registry.internal:5000`). 미지정 = 구문 검증만 + Docker Hub 암시적 허용 — SSRF 강화는 운영 정책 선택지 |
| `FLAGSTORM_DOCKER_HOST` | 아니오 | DockerProvider 연결 (기본 `unix:///var/run/docker.sock`) |
| `FLAGSTORM_AUTO_HTTPS` | 아니오 | Caddy 자동 HTTPS (기본 `off` — 프로덕션 HTTPS 시 `disable_redirects` 등) |
| `FLAGSTORM_SITE_SCHEME` | 아니오 | Caddy 사이트 스킴 (기본 `http://` — 자동 HTTPS 사용 시 빈 값) |
| `FLAGSTORM_SERVER_UPSTREAM` | 아니오 | Caddy 업스트림 (기본 `server:3000` — 스케일아웃 시 레플리카 열거, §5) |
| `FLAGSTORM_DB_POOL_MAX` | 아니오 | 레플리카당 DB 풀 (스케일아웃 오버라이드가 소비 — 기본 20, §5) |

서버 프로세스가 직접 읽는 변수(`deploy/.env.example` 참조)와 base compose의
매핑 — `.env`의 `FLAGSTORM_*` 변수가 서버 컨테이너로 도달한다:

| 서버 변수 | base compose 매핑 | 기본값 |
|---|---|---|
| `DATABASE_URL` / `REDIS_URL` | `FLAGSTORM_DB*`/`FLAGSTORM_DB_PASSWORD`에서 조립 | compose 내부 URL |
| `SESSION_SECRET` / `EVENT_FLAG_SECRET` | 동명 `FLAGSTORM_*`에서 매핑 | 필수(`:?`) |
| `COOKIE_SECURE` | `FLAGSTORM_COOKIE_SECURE` | `true` |
| `CORS_ORIGINS` | `FLAGSTORM_CORS_ORIGINS` | `http://localhost:5173` |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_SEC` | `FLAGSTORM_RATE_LIMIT_MAX` / `..._WINDOW_SEC` | 300 / 60 |
| `TRUST_PROXY` | `FLAGSTORM_TRUST_PROXY` | `loopback,linklocal,uniquelocal` |
| `WEBHOOK_SECRET_KEY` | `FLAGSTORM_WEBHOOK_SECRET_KEY` | 빈 값 |
| `DB_POOL_MAX` | 스케일아웃 오버라이드에서만 (`FLAGSTORM_DB_POOL_MAX`) | 서버 기본 10, 오버라이드 기본 20 |
| `NODE_ENV` / `PORT` / `HOST` | compose 고정 (`production`/3000) — `.env`로 변경 불필요 | — |

> `/metrics` 인증: 서버측 토큰 검증은 미구현(비인증, 내부 네트워크 가정).
> 외부 노출이 필요하면 Caddy 레이어에서 제한한다 — Caddyfile의 basicauth
> 블록(주석 처리됨) 또는 방화벽/사설망 바인딩 참조.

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
curl -fsS http://localhost/readyz     # 준비 상태 (DB/Redis 검사 — §6.1)
```

마이그레이션은 기동 시 자동 적용된다 (entrypoint가 drizzle-kit migrate 실행 —
§8 업그레이드 참조).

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

### 3.1 이미지 소스 정책 (SSRF)

DockerProvider는 이벤트 운영자(organizer)가 지정한 레지스트리에서
챌린지/레인지 이미지를 풀한다. 기본 정책과 잔여 노출:

- **구문 검증** (`IMAGE_REF_PATTERN`): 셸 메문자/공백/쿼트 등을 거부 —
  주입형 이미지 참조를 차단한다.
- **Docker Hub 암시적 허용**: 레지스트리 호스트 없는 참조(`nginx`,
  `alpine:3.20`)는 항상 허용 — 기본 레지스트리라 구문 검증면 충분.
- **잔여 노출 (수용된 트레이드오프)**: 구문상 유효한 임의 레지스트리
  호스트(예 `evil.io/img`)가 허용된다. 이미지 소스는 organizer 입력이라
  비신뢰 사용자 입력이 아니며, 풀 실패는 인스턴스 생성을 실패시키지
  않는다(best-effort — 데몬이 명확히 보고).
- **강제 옵션**: `FLAGSTORM_ALLOWED_REGISTRIES`(쉼표 구분) 지정 시 목록
  내 레지스트리로 제한된다 (예 `ghcr.io,registry.internal:5000`). 엄격한
  소스 통제가 필요한 배포(에어갭, 사내 레지스트리 강제)에서 설정한다.

## 4. 백업 / 복구 (FR-O5)

### 4.1 원클릭 스냅샷 (이벤트 스코프)

이벤트 단위 복구 지점은 백업 API로 관리한다 (FR-O5). 관리 콘솔의
백업/복구 탭에서도 동일한 기능을 제공한다.

- `POST /api/events/:slug/backup` — 이벤트 데이터(FR-P3 export 확장:
  challenges/teams/scoring/submissions/services/hills + 레인지 템플릿
  참조)를 `backup_snapshots` 행으로 저장.
- `GET /api/events/:slug/backups` — 스냅샷 목록 (최신순).
- `POST /api/events/:slug/restore` — 본문 `{snapshotId}`. 멱등 재수입
  (자연 키 upsert: event slug, challenge slug, team slug — 중복 없음).

### 4.2 전체 DB DR (호스트 수준)

전체 DB 재해복구는 `deploy/backup.sh` 헬퍼 + 크론으로 운영한다. 스크립트가
만드는 산출물 (타임스탬프 디렉터리 1개 = 1 백업):

| 파일 | 내용 |
|---|---|
| `postgres.sql.gz` | `pg_dump --clean --if-exists` 평문 덤프 — DROP IF EXISTS 문 포함이라 기동 시 마이그레이션이 만든 스키마가 있는 라이브 DB에도 재수입 가능 ("already exists" 충돌 없음) |
| `redis-dump.rdb` | BGSAVE 대기 후 복사한 RDB 스냅샷 (시작 확인 → 완료 대기 → 복사, 미완료 시 실패 종료) |
| `MANIFEST` | 생성 시각/호스트/파일 크기 메타데이터 (복원 검증용) |

실패 정책: `pipefail`로 파이프 중단계(pg_dump 실패 등) 실패 감지, `gzip -t`
무결성 + 비어있지 않은 파일 검증 성공 전에 성공 보고 — fail-open(조용한
백업 손상) 방지. 보관: `FLAGSTORM_BACKUP_KEEP`개(기본 30) 초과분 삭제.

```bash
# /etc/cron.d/flagstorm-backup — 매일 03:17 KST
17 3 * * * root /opt/flagstorm/deploy/backup.sh >> /var/log/flagstorm-backup.log 2>&1
```

환경 변수: `FLAGSTORM_BACKUP_DIR`(기본 `/var/backups/flagstorm`),
`FLAGSTORM_BACKUP_KEEP`(기본 30 — 0이면 보관 제한 없음),
`FLAGSTORM_DB_USER`/`FLAGSTORM_DB`(compose와 동일 기본값).

복구 (PostgreSQL — `--clean --if-exists` 덤프이므로 라이브 DB에 직접 재수입
가능):

```bash
gunzip -c /var/backups/flagstorm/flagstorm-YYYY-MM-DD-HHMM/postgres.sql.gz | \
  docker compose -f deploy/docker-compose.yml exec -T postgres \
  psql -U flagstorm flagstorm
```

복구 (Redis — 선택): §4.3대로 Redis는 캐시성 상태라 원장 폴드로 재동기화
되는 것이 정석이다. RDB를 직접 복원하려면:

```bash
docker compose -f deploy/docker-compose.yml cp \
  /var/backups/flagstorm/flagstorm-YYYY-MM-DD-HHMM/redis-dump.rdb redis:/data/dump.rdb
docker compose -f deploy/docker-compose.yml restart redis
```

수동 pg_dump가 필요한 경우 (헬퍼 없이):

```bash
docker compose -f deploy/docker-compose.yml exec -T postgres \
  pg_dump --clean --if-exists -U flagstorm flagstorm | gzip > flagstorm-$(date +\%F-\%H\%M).sql.gz
```

권장 정책: 일 1회 + 이벤트 시작/종료 시점 수동 스냅샷(§4.1), 30일 보관,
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

```bash
docker compose -f deploy/docker-compose.yml \
  -f deploy/docker-compose.scaleout.yml up -d --scale server=3
```

```yaml
# deploy/docker-compose.scaleout.yml (현재 내용 요약)
services:
  server:
    scale: 3                                    # --scale server=N으로 오버라이드
    environment:
      DB_POOL_MAX: ${FLAGSTORM_DB_POOL_MAX:-20} # 레플리카당 풀 (기본 20×3=60 ≤ pg 기본 100)
    deploy:
      resources:
        limits: { memory: 2G, cpus: "1.5" }     # 기본(1G/1.0)보다 상향
  caddy:
    environment:
      FLAGSTORM_SERVER_UPSTREAM: "flagstorm-server-1:3000 flagstorm-server-2:3000 flagstorm-server-3:3000"
```

주목할 점:

- **Caddy 업스트림은 열거 방식**이다 — Caddy는 단일 호스트네임의 DNS 다중
  레코드를 요청별로 라운드신분하지 않으므로, 레플리카 컨테이너명
  (`<프로젝트>-server-<인덱스>`)을 `FLAGSTORM_SERVER_UPSTREAM`에 명시한다.
  레플리카 수를 바꾸면 별칭 목록과 `scale`을 함께 갱신할 것.
- 마이그레이션은 각 레플리카 entrypoint가 멱등 migrate를 실행하며 pg
  어드바이저리 락으로 직렬화된다 (동시 기동 경합 없음).

검증 런은 `loadtest/k6-scaleout.js` (k6 분산, 1000팀 ≥1시간)로 수행한다.

## 6. 관측성 (NFR-7)

### 6.1 엔드포인트

- `GET /healthz` — 프로세스 생존.
- `GET /readyz` — 준비 상태: **DB(`SELECT 1`) + Redis(`PING`) 도달** 검사.
  실패 시 503 + `{status, checks:{db,redis}}`. (Docker 데몬 도달성은
  readyz 검사에 포함되지 않는다 — §9 트러블슈팅의 `docker info` 확인 참조.)
- `GET /metrics` — Prometheus 메트릭 (prom-client, 앱 전용 레지스트리):
  - `http_requests_total{method,route,status_code}` (counter) — route 라벨은
    Fastify 등록 경로 패턴(원시 URL 아님, 고카디널리티 방지)
  - `http_request_duration_seconds{method,route,status_code}` (histogram)
  - `submissions_total{event}` (counter) — 이벤트별 플래그 제출
  - `scoring_events_total{type}` (counter) — 원장 append 타입별
  - `active_teams` (gauge) — 스크레이프 시 DB에서 갱신 (제출 이력이 있는 팀 수)
  - 프로세스 기본 메트릭 (`collectDefaultMetrics` — cpu/memory/eventloop 등)
- 인증: 비인증(내부 네트워크 가정 — 문서화된 결정). 외부 노출이 필요하면
  Caddy 레이어에서 제한한다 (Caddyfile basicauth 블록 또는 방화벽 — §2.2).

### 6.2 스크레이프 설정 예시

```yaml
# prometheus.yml
scrape_configs:
  - job_name: flagstorm
    metrics_path: /metrics
    static_configs:
      - targets: ['server:3000']
```

Grafana 대시보드(선택)는 **번들되지 않는다** — compose에 `monitoring`
프로파일/그라파나 서비스가 없다. 필요 시 오버라이드 파일로 추가한다:

```yaml
# deploy/docker-compose.monitoring.yml (예시 — 수동 추가)
services:
  grafana:
    image: grafana/grafana:latest
    ports:
      - "3001:3000"
    environment:
      GF_SERVER_ROOT_URL: http://localhost:3001
    volumes:
      - grafanadata:/var/lib/grafana
    restart: unless-stopped

volumes:
  grafanadata:
```

```bash
docker compose -f deploy/docker-compose.yml \
  -f deploy/docker-compose.monitoring.yml up -d
```

Prometheus 데이터소스로 `http://server:3000` (또는 호스트 매핑 포트)를
등록하고, §6.1 메트릭(`http_requests_total`, `active_teams` 등)으로
대시보드를 구성한다.

### 6.3 로그

pino JSON 구조화 로그 (Fastify 기본 로거, 레벨은 `NODE_ENV` 기반 —
운영 `info`). 플래그/비밀 마스킹은 **별도 redaction 설정이 없다** —
요청 본문(플래그)은 기본 로그에 포함되지 않지만, 필요 시 pino `redact`
옵션으로 경로 기반 마스킹을 추가한다 (백로그 — decisions.md).

## 7. 에어갭 / 오프라인 배포 (NFR-8)

인터넷이 차단된 환경 배포 경로 — 헬퍼 스크립트 제공:
`deploy/offline-export.sh` (온라인 호스트) / `deploy/offline-import.sh`
(오프라인 호스트).

### 7.1 이미지 번들

```bash
# 온라인 호스트에서 — 빌드 + 이미지 tar 번들 (기본 출력: flagstorm-images-YYYY-MM-DD.tar.gz)
deploy/offline-export.sh [출력파일]

# 오프라인 호스트에서 — 적재 + 기동 (데이터백업 선택 인자로 동시 주입)
deploy/offline-import.sh flagstorm-images-2026-12-11.tar.gz [백업.sql.gz]
```

스크립트 내부 동작 (수동 실행 시 동일 절차):

```bash
docker compose -f deploy/docker-compose.yml build
docker save flagstorm-server flagstorm-web postgres:16-alpine redis:7-alpine caddy:2-alpine \
  | gzip > flagstorm-images.tar.gz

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
| 레인지 환경 생성은 되나 컨테이너가 안 뜸 (인스턴스 `error`) | server 컨테이너가 docker.sock 접근 불가 (GID 불일치) — 서버 로그에 `[docker] instance creation failed: connect EACCES /var/run/docker.sock`. readyz는 docker 데몬을 검사하지 않으므로 readyz가 정상이어도 발생 | 호스트 `stat -c %g /var/run/docker.sock`로 GID 확인 (배포판별 999/990 등 상이) → `DOCKER_GID=<gid>` 설정 후 재기동 |
| `/readyz` 503 | DB 또는 Redis 미준비 (응답 본문 `checks`로 어느 쪽인지 확인) | `docker compose ps`, `docker compose logs postgres redis` 확인 |
| WS 연결 끊김 다수 | 레플리카 간 pub/sub 불일치 | Redis 단일 인스턴스 공유 확인, `REDIS_URL` 검증 |
| 리더보드 점수 음수/이상 | 원장 폴드 불일치 | `scoring_events` 재폴드 (리더보드 복원 훅) — 점수 원장은 불변이므로 안전 |
| 템플릿 업데이트 후 실행 중 환경이 예전 스펙 | 버저닝 설계 (FR-C1) — 의도된 동작 | `reset_latest` 액션으로 현재 템플릿 재해결 |
| 디스크 쿼터 미적용 | docker storage-opt 드라이버 의존 | `diskMb`는 advisory로 수용 — 문서화된 한계 (plan §7-2) |