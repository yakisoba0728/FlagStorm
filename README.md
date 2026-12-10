# FlagStorm

차세대 올인원 CTF · 사이버 보안 경진대회 플랫폼.

Jeopardy, Attack & Defense, King of the Hill, 하이브리드, 사이버 레인지, 교육 훈련을
**하나의 코어 아키텍처에서 네이티브로** 지원한다. 외부 플러그인 의존 없이 채점·상태·
인프라 계층을 직접 소유하며, 단일 호스트 docker-compose 배포와 스케일아웃 경로를 모두
지원한다.

- 라이선스: Apache-2.0 (ADR-001)
- 헌장: [docs/01-charter.md](docs/01-charter.md)
- 제품 명세: [docs/02-spec.md](docs/02-spec.md)
- 아키텍처 의사결정: [docs/decisions.md](docs/decisions.md) (ADR)
- 데이터 모델: [docs/03-data-model.md](docs/03-data-model.md)
- 운영 가이드: [docs/operations.md](docs/operations.md) (설치·백업/복구·스케일아웃·관측성)
- 관리자/운영자 가이드: [docs/admin-guide.md](docs/admin-guide.md) (이벤트 개설·모드 설정·규칙·페이즈·운영 도구)
- 문제 제작자 가이드: [docs/challenge-creator-guide.md](docs/challenge-creator-guide.md) (문제 저작·플래그·힌트·모드별 예제·일괄 가져오기)

## 핵심 설계

| 영역 | 결정 |
|---|---|
| 채점 | 이벤트 소싱 원장(ScoringEvent) + 모드별 네이티브 엔진 + 선언적 JSON 규칙 오버레이 (ADR-004) |
| 실시간 | WebSocket + Redis pub/sub fan-out, 리더보드는 Redis sorted set 증분 + Postgres 스냅샷 |
| 격리 | 프로바이더 추상화(RunnerProvider) — 기본 Docker, 개발/CI용 local 프로바이더 |
| 인스턴스 | 팀별 지연 생성 + 아이들 TTL 회수 + 명시적 리셋(감사 이벤트) |
| 스택 | TypeScript 전 구간 — Fastify 5 / Drizzle / PostgreSQL / Redis / React 19 + Vite |

## 저장소 구조

```
flagstorm/
├── shared/          # 공유 도메인 계약 (타입 + zod 스키마) — server/web 공통
├── server/          # 백엔드 (Fastify + Drizzle + WebSocket)
│   └── src/
│       ├── api/         # REST 라우트
│       ├── engines/     # 모드별 채점 엔진 (jeopardy / attackdefense / koth / rules)
│       ├── ledger/      # 채점 원장 (append-only, 멱등 append, 폴드)
│       ├── realtime/    # WebSocket + 리더보드 집계 + Redis fan-out
│       ├── db/          # Drizzle 스키마 + 마이그레이션
│       └── providers/   # RunnerProvider (docker/local) — M2+
├── web/             # 프론트엔드 (React 19 + Vite, i18n ko/en)
├── deploy/          # docker-compose + Dockerfile + Caddyfile
├── docs/            # 헌장/스펙/ADR/데이터 모델
├── research/        # 시장·요구사항·아키텍처·브랜딩 조사
└── .omc/            # 작업 상태 (세션 재개 지점, 진행 상황)
```

## 빠른 시작 (개발)

요구사항: Node.js ≥ 22, Docker (테스트/로컬 인프라용)

```bash
npm install                  # 워크스페이스 전체 설치
npm run build -w shared      # 공유 계약 빌드
npm run dev:server           # 백엔드 (포트 3000)
npm run dev:web              # 프론트엔드 (포트 5173, /api /ws 프록시)
```

로컬 테스트 인프라 (Postgres 5433 / Redis 6380):

```bash
docker run -d --name flagstorm-dev-pg -p 5433:5432 \
  -e POSTGRES_PASSWORD=dev postgres:16-alpine
docker run -d --name flagstorm-dev-redis -p 6380:6379 redis:7-alpine
```

테스트:

```bash
npm test                     # shared + server + web 전체
npm run lint                 # tsc --noEmit 전체
```

## 배포 (단일 호스트)

```bash
cp deploy/.env.example deploy/.env   # 시크릿 교체 필수
FLAGSTORM_DOMAIN=ctf.example.com docker compose -f deploy/docker-compose.yml up -d
```

자세한 운영 가이드는 [docs/operations.md](docs/operations.md) 참조 (백업, 복구, 스케일아웃, 관측성).

## 마일스톤

| M | 내용 | 상태 |
|---|---|---|
| M0 | 헌장·스펙·아키텍처·ADR | ✅ 완료 |
| M1 | 코어: 인증/팀/이벤트/Jeopardy/실시간 리더보드 | ✅ 완료 |
| M2 | A&D 네이티브 모드 | ✅ 완료 |
| M3 | KoTH 네이티브 모드 | ✅ 완료 |
| M4 | 하이브리드 + 선언적 커스텀 채점 규칙 | ✅ 완료 |
| M5 | Cyber Range/교육 고도화, 배포 완성, 문서 | ✅ 완료 |

각 마일스톤의 완료 판정 기준(증거 요건)은 [docs/01-charter.md](docs/01-charter.md) §5 참조.