# FlagStorm — M5 마일스톤 설계: Cyber Range · Training · 배포 완성 · 문서

> 버전: 1.0.0 · 2026-12-10 · 상태: 설계 (구현 전 리뷰 대상)
> 근거: `docs/01-charter.md` §5(M5 게이트)·§4(성공 기준), `docs/02-spec.md` §3.5(C1..C4)·§3.6(T1..T5)·§4.2(O1..O5)·NFR-7/8,
> `docs/03-data-model.md`(14 테이블), `docs/decisions.md`(ADR-003 스택·ADR-004 채점), `deploy/`, `server/src/providers/`,
> `.omc/reviews/m1-loadtest-evidence.md`(스케일아웃 경로)

> **구현 정합 노트 (2026-12-11)**: M5는 완료됨 (`docs/decisions.md` M2-M5 요약).
> 설계 대비 구현 편차: (1) 복구 엔드포인트는 `POST /api/events/:slug/restore`
> (본문 `{snapshotId}`) — 설계의 `POST .../backups/:id/restore`와 다름.
> (2) 실제 메트릭은 `http_requests_total{method,route,status_code}`,
> `http_request_duration_seconds`, `submissions_total{event}`,
> `scoring_events_total{type}`, `active_teams` + 프로세스 기본 메트릭 —
> 설계안의 `ws_connections_active`/`range_environments_by_status`/
> `instance_ttl_transitions_total`/training 게이지는 미구현. (3) `METRICS_TOKEN`
> bearer 인증 미구현 — 비인증 + 프록시 레이어 보호(`operations.md` §6.1).
> (4) 신규 테이블 5종 + `instances.spec_snapshot`은 계획대로 구현
> (`03-data-model.md` §1.17~§1.20).

## 0. 요약 (Executive Summary)

M5는 네 영역을 다룬다: **Cyber Range**(FR-C1..C4), **Training/Education**(FR-T1..T5),
**배포/운영 강화**(FR-O1..O5, NFR-7/8), **문서화**. 기존 코드베이스는 재사용 기반을 이미 제공한다:
`instances` 테이블이 `kind='range'`를 포함(`server/src/db/schema.ts:86`), RunnerProvider 추상화 +
InstanceManager의 지연 생성/TTL/리셋(`server/src/providers/index.ts:111-298`), K-of-N 헬스체크 워커,
이벤트 상태 머신(`server/src/api/events.ts:304-367`), FR-P3 export 엔드포인트(`server/src/api/events.ts:439`),
그리고 M1 부하 테스트로 검증된 스케일아웃 경로(`.omc/reviews/m1-loadtest-evidence.md` §7).

**핵심 설계 결정 7가지:**
1. 레인지 템플릿은 **버전 관리**된다(템플릿 업데이트는 리셋 전까지 실행 중 환경에 영향 없음).
2. 레인지는 기존 `instances` 테이블 + InstanceManager 라이프사이클을 **재사용**한다 — 새 라이프사이클 엔진 없음.
3. 레인지 채점은 **옵션 이벤트 설정**이며, 점수는 기존 ScoringEvent 원장에 기록된다(ADR-004) — 이벤트 타입 3종 추가.
4. Training은 **training 스코프 이벤트 내** challenge/submission 파이프라인을 재사용한다 — 진행률/XP/배지는 사용자 스코프 신규 테이블, XP는 감쇠 없음(FR-T5).
5. Backup = 기존 FR-P3 JSON export의 원클릭 래퍼(+ 신규 import 측) + 전체 DB DR용 호스트 수준 pg_dump.
6. 관측성: prom-client `/metrics` + 기존 pino JSON + 기존 `/healthz` `/readyz`.
7. 스케일아웃: 상태 없는 API(이미 충족) + `DB_POOL_MAX` 환경변수 + 리더보드 핫패스 배치화(M1 근거 §7) + 선택적 compose 프로파일.

**데이터 모델 변경: 최소 5개 신규 테이블(14→19)** + `instances.spec_snapshot` 컬럼 1개(ALTER). 나머지는 설정 확장으로 처리.

## 1. 목표와 비목표

### 1.1 목표 (M5 완료 게이트 — charter §5: "전체 E2E + 부하/보안 검증 + 문서 리뷰")
- **전체 E2E**: cyber range + training 모드의 실제 대회 시뮬레이션 시나리오.
- **부하/보안 검증**: 레인지 라이프사이클 부하 테스트, 쿼터 강제 검증, OWASP 매핑.
- **문서 리뷰**: 운영/문제 제작자/관리자 가이드 3종 + OpenAPI (charter §4 "문서" 기준).

### 1.2 범위 (In-Scope)
- FR-C1..C4 (Cyber Range): 템플릿, 라이프사이클, 쿼터, 접근/호스트 라우팅.
- FR-T1..T5 (Training): 자기 페이스, 5단 난이도, 배지+XP+레벨, 연습 격리, 진행 내보내기.
- FR-O1..O5 (운영): 상태 머신 검증, 공지, 대시보드, 감사 로그 쿼리, 백업/복구.
- NFR-7 (관측성): 구조화 로그(기존), `/healthz` `/readyz`(기존), Prometheus 메트릭(신규).
- NFR-8 (배포): `docker compose up` 단일 기동(기존), 강화 + 스케일아웃 + 오프라인 경로.
- 문서: `docs/operations.md`, `docs/challenge-author-guide.md`, `docs/admin-guide.md`, OpenAPI.

### 1.3 비목표 (charter §3에서 이월)
- K8s 오케스트레이션 구현 (프로바이더 계약만 정의).
- Firecracker/Kata microVM 기본 제공.
- 완전한 시각적 토폴로지 에디터 (템플릿 기반 레인지로 대체).
- SaaS 멀티테넌트 빌링 (단일 조직 셀프호스팅 모델).

## 2. 현재 상태 기반 (Grounding)

### 2.1 기존 (재사용 가능)
| 능력 | 위치 | M5 재사용 |
|---|---|---|
| `instances` 테이블 + `kind='range'` | `server/src/db/schema.ts:82-95`, `shared/src/types.ts:51` | 레인지 환경 저장 직접 사용 |
| RunnerProvider 추상화 | `server/src/providers/types.ts:81-96` | 레인지 컨테이너 동일 계약 |
| InstanceManager 지연 생성/TTL/리셋 | `server/src/providers/index.ts:111-298` | 레인지 라이프사이클 재사용 (`ensureInstance`/`reapIdle`/`resetInstance`) |
| HealthCheckWorker (K-of-N) | `server/src/workers/healthcheck.ts:47-57` | 레인지 업틱 보너스 판정 |
| TtlReclaimWorker | `server/src/workers/ttl-reclaim.ts:35-100` | 레인지 아이들 자동 정지 |
| Docker 리소스 쿼터 | `server/src/providers/docker.ts:384-404` (CpuShares/Memory/MemorySwap), `:103` (PIDs 제한) | FR-C3 쿼터 강제 기반 |
| 이벤트 상태 머신 + 감사 | `server/src/api/events.ts:304-367` | FR-O1 + 레인지 quiesce 훅 연결 지점 |
| FR-P3 export 엔드포인트 | `server/src/api/events.ts:439-494` | FR-O5 백업 기반 |
| `/healthz` `/readyz` | `server/src/app.ts:167-181` | NFR-7 |
| pino JSON 로깅 | `server/src/app.ts:136-139` | NFR-7 구조화 로그 |
| Caddy 와일드카드 팀 서브도메인 | `deploy/Caddyfile:24-28` | FR-C4 팀 호스트 라우팅 |
| 리더보드 Redis sorted set (이벤트별 격리) | `docs/03-data-model.md` §2 | FR-T5 연습 격리 |
| `CompetitionMode`에 `cyber_range`/`training` 포함 | `shared/src/types.ts:32`, `server/src/api/events.ts:40-41` | 모드 확장 불필요 — 이미 열려 있음 |

### 2.2 갭 (M5가 채움)
| 갭 | 근거 | M5 대응 |
|---|---|---|
| cyber range API/템플릿 없음 | `server/src/api/`에 `range.ts` 부재 | §3.1 신규 |
| training 테이블/페이지 없음 | `schema.ts`에 training 부재; `web/src/pages/`에 TrainingPage 부재 | §3.2 신규 |
| Prometheus 메트릭 없음 | `app.ts`에 metrics 부재 | §3.3 신규 `/metrics` |
| 감사 로그 쿼리 엔드포인트 없음 | 감사 쓰기는 존재(`events.ts:284`, `announcements.ts:54`, `challenges.ts:255`)하나 GET 없음 | §3.3 신규 |
| 백업/복구 없음 | FR-P3 export만 존재, import 미발견 | §3.3 신규 |
| compose에 docker 소켓 마운트 없음 | `deploy/docker-compose.yml` server 서비스에 volumes 없음 | §3.4 강화 |
| OpenAPI 없음 | server deps에 swagger 부재 | §3.5 신규 |
| 스케일아웃 1000팀 미검증 | `m1-loadtest-evidence.md` PARTIAL | §3.4 검증 런 |

## 3. 상세 설계

### 3.1 Cyber Range (FR-C1..C4)

#### 3.1.1 레인지 템플릿 (FR-C1)
`range_templates` 테이블(§4.1). 템플릿 = 팀 환경의 버전 관리된 기술:
- **topology**: 노드 스펙 배열 (image, command, ports, healthcheck, 노드별 resources).
- **quotas**: 노드별 + 집계 기본값 (CPU/RAM/디스크).
- **objectives**: 배열 `[{id, title, points, check}]` — check는 `flag`/`health`/`manual` 타입.

**버저닝 전략**: 템플릿은 `version` int를 보유, 업데이트 시 증가. 인스턴스는 생성 시 `template_id + version`을 고정
(`instances.spec_snapshot` jsonb 컬럼에 resolved `InstanceSpec` 저장 — §4.1). 템플릿 업데이트는 실행 중 환경에 영향 없음;
`reset_latest` 액션이 현재 템플릿에서 재해결. 이는 InstanceManager의 specCache(`providers/index.ts:116`)와 정합하며,
서버 재시작 후에도 리셋 가능하도록 스냅샷을 영속화한다.

#### 3.1.2 팀별 환경 + 라이프사이클 (FR-C2)
기존 `instances`(kind='range') + InstanceManager 재사용. 신규 API `server/src/api/range.ts`:
- `POST /api/events/:slug/range/environments` — 생성 (지연 또는 명시; 쿼터 체크: `maxConcurrentEnvironments`)
- `GET /api/events/:slug/range/environments` — 팀 환경 목록
- `GET /api/range/environments/:id` — 상태 + 엔드포인트 + 목표 진행
- `POST /api/range/environments/:id/actions` — `{action: start|stop|reset|reset_latest|snapshot|destroy}`
- 모든 액션 → `audit_log` (FR-C2): 액션명 `range.environment.start/stop/reset/snapshot/destroy`.

**Snapshot**: RunnerProvider에 선택 메서드 `snapshotInstance?(id): Promise<{ref, metadata}>` 추가
(선택 메서드 패턴 미러링 — `providers/types.ts:92-95`의 `stopInstance?`). Docker: `container.commit()` → 이미지
`flagstorm/snapshot:{instanceId}:{ts}`. Local: 메타데이터만(spec+env JSON). Snapshot으로 리셋: 스냅샷 이미지/스펙에서 재생성.

**아이들 자동 정지**: TtlReclaimWorker 재사용, `events.config.cyberRange.instanceTtl` 사용
(기본 60분/12시간 — A&D의 30/4보다 김, 레인지 환경이 작업공간 성격이므로).

#### 3.1.3 쿼터 강제 (FR-C3)
- **노드별**: docker.ts가 이미 CpuShares/Memory/MemorySwap/PIDs 적용(`docker.ts:384-404`, `:103`). diskMb: best-effort로
  storage-opt 사용(드라이버 의존) — 문서상 advisory로 명시.
- **팀별 동시 환경**: 생성 시 `maxConcurrentEnvironments` 강제(초과 시 409 + 감사).
- **이벤트별 집계**: 라이브 레인지 인스턴스의 쿼터 합계(gauge 메트릭 + 관리자 대시보드).
- **초과 정책**(FR-C3 "초과 시 강제 재시작 정책"): OOM-kill된 컨테이너 → 헬스체크 워커가 상태 변화 감지 →
  `cyberRange.overrunPolicy`: `'restart'`(기본, InstanceManager.resetInstance) | `'destroy'` | `'notify'`(감사 + WS 피드만).
  페널티 채점은 강제 재시작 시 (§3.1.4).

#### 3.1.4 옵션 채점
신규 ScoringEventType(`shared/src/types.ts:58-71`): `RANGE_OBJECTIVE_POINT`, `RANGE_UPTIME_BONUS`, `RANGE_QUOTA_PENALTY`.
- **목표 점수**: 멱등성 키 `range-obj:{teamId}:{templateId}:{version}:{objectiveId}`.
- **업틱 보너스**: 헬스체크 워커 틱 → 헬시 윈도우 누적; 시간당 플러시 → `range-up:{teamId}:{windowStartIso}`.
- **쿼터 페널티**: `range-pen:{instanceId}:{restartCount}`.
- 순수 함수는 `engines/cyberRange.ts`(computeObjectivePoint/computeUptimeBonus/computeQuotaPenalty → `ScoringEventDraft[]`),
  LedgerStore로 영속(ADR-004). ScoreBreakdown에 `range?: number` 추가(`shared/src/types.ts:397-404`).
- 레인지 리더보드: `createLeaderboardService`(`realtime/leaderboard.ts:93`) 재사용 — 레인지 점수는 같은 이벤트별
  Redis sorted set에, breakdown.range로.

#### 3.1.5 접근 + 이벤트 기간 외 동작 (FR-C4)
- 팀 호스트 라우팅: Caddyfile 와일드카드가 이미 `{team}.{domain}` → web 라우팅(`deploy/Caddyfile:26-28`);
  레인지 엔드포인트는 InstanceHandle.endpoint로 노출(`providers/types.ts:46-50`).
- 이벤트 기간 외 정지: 이벤트 상태 전이가 finished/archived로 가면 레인지 quiesce 훅이 모든 실행 중 레인지 인스턴스를
  정지(파괴 아님 — 재개 가능). `events.ts` 상태 전이(`events.ts:361-367`의 statusChanged 분기)에 훅으로 구현.
  live/published로 복귀 시 다음 접근에서 `wakeOrHeal`.

#### 3.1.6 설정 (events.config.cyberRange)
```ts
{
  cyberRange?: {
    instanceTtl: { idleStopMin: number, destroyHr: number },  // 기본 60/12
    maxConcurrentEnvironments: number,   // 팀당, 기본 1
    quotas: { cpu: string, memoryMb: number, diskMb: number },  // 노드별 기본값
    overrunPolicy: 'restart' | 'destroy' | 'notify',  // 기본 'restart'
    scoring: {
      enabled: boolean,            // 옵션 채점 — cyber_range 모드 포함 시 기본 true
      uptimeBonusPerHour: number,  // 기본 10
      quotaPenaltyPoints: number,  // 기본 5
    }
  }
}
```

### 3.2 Training / Education (FR-T1..T5)

#### 3.2.1 모드와 격리 (FR-T2, FR-T5)
- Training은 이벤트 모드(`CompetitionMode`에 이미 `'training'` 포함, `shared/src/types.ts:32`; `events.ts:41` MODES).
- 연습 시도 = training 이벤트 내 submissions. 경쟁 scoring_events는 기록되나(ADR-004 일관성):
  - training 이벤트는 자기 이벤트별 리더보드 키(`lb:{eventId}:*`, 데이터 모델 §2)를 가짐 → 경쟁 이벤트와 자연 격리.
  - Training UI는 순위 대신 진행률/XP/배지 표시(FR-T1 순위 압박 없음).
  - 크로스 이벤트/플랫폼 집계는 `modes=['training']` 이벤트 제외(문서화된 규칙; 집계 쿼리에서 구현).
- FR-T2 "대회 문제의 사본": 작성이 경쟁 challenges를 training 이벤트로 복제(문서화된 작업 워크플로);
  M5에 자동 복사 메커니즘 없음(미해결 질문 §7-8).

#### 3.2.2 학습 경로 (FR-T3)
경로는 `events.config.training.paths`(jsonb)에 저장 — 결정: FR-T3가 선택이고 경로는 이벤트 콘텐츠이므로
신규 테이블 없음(스키마 최소 유지). 경로 형태:
```ts
{
  slug, name, description,
  difficulty: 'beginner'|'intermediate'|'advanced'|'expert'|'master',  // FR-T5 5단
  challenges: [{ challengeId, order, solutionReveal: {type:'after_solve'|'after_attempts'|'time'|'manual', threshold?, at?} }],
  xpPolicy?: { solveXp: number, revealXp: number }  // 옵션 오버라이드
}
```
XP 기본값: solve = `challenge.points`(감쇠 없음, FR-T5), reveal = points의 50%. 경로별 `xpPolicy`로 튜닝 가능.

#### 3.2.3 진행률/XP/배지 (FR-T1, FR-T5)
신규 테이블: `training_progress`(§4.2), `badges`(§4.3), `user_badges`(§4.4).
- `training_progress`: (user, path, challenge)당 한 행: status enum(`not_started`/`in_progress`/`solved`/`revealed`),
  attempts int, xp_awarded int, revealed_at, updated_at. 복합 PK `(user_id, path_slug, challenge_id)` —
  path_slug는 text(경로가 config에 있어 FK 없음).
- **XP**: 사용자당 `xp_awarded` 합(전 이벤트.global — 사용자 스코프). 감쇠 없음(FR-T5): XP는 단조 증가;
  배분만, 차감 없음(training에서 힌트 비용이 XP를 감소시키지 않음).
- **레벨**: 총 XP에서 파생(저장 안 함) — 설정 가능한 커브(`events.config.training.xpCurve` 또는 shared 상수):
  5레벨 Beginner/Intermediate/Advanced/Expert/Master(FR-T5 티어와 정합; FR-T1의 입문/중급/고급을 커버).
- **배지**: 정의는 `badges` 테이블(criteria jsonb: `xp_milestone`/`path_completed`/`challenge_category`/`streak`/`manual`).
  순수 함수 `evaluateBadges(userTrainingState)` → `BadgeDraft[]`로 부여, `user_badges`의 unique(user_id, badge_id)로 멱등.
- **힌트/정답 공개 게이팅**: challenge config에 이미 hints 있음(`docs/03-data-model.md` §1.4.1). 정답 공개는
  경로 config의 solutionReveal 정책으로 게이팅; TrainingService가 게이트 통과 시 solution 노출;
  공개는 진행률 행 `'revealed'` 기록 + 부분 XP.

#### 3.2.4 진행 내보내기 (FR-T4)
- `GET /api/training/progress`(자기 것) 및 `GET /api/training/export?format=csv|json`(organizer, 범위 내 전체 사용자).
- CSV serializer는 손으로 작성(신규 의존성 없음): 컬럼 user, path, challenge, status, attempts, xp, revealed_at.
- JSON export = 원시 진행률 행 + 배지 부여 + 레벨.

#### 3.2.5 설정 (events.config.training)
```ts
{
  training?: {
    paths: TrainingPath[],            // §3.2.2
    hintPolicy: 'free' | 'cost_xp',  // 기본 'free'
    xpCurve?: { levelThresholds: number[] },  // 옵션 오버라이드
    excludeFromAggregate: boolean,    // 기본 true (FR-T5 격리)
  }
}
```

### 3.3 배포 & 운영 (FR-O1..O5, NFR-7/8)

#### 3.3.1 FR-O1..O4 현황
- **O1 상태 머신**: 존재(`events.ts:304-367`, EVENT_STATUS_TRANSITIONS). M5: 전이 검증 + 레인지 quiesce 훅 추가(§3.1.5).
- **O2 공지**: 존재(`announcements.ts` + WS).
- **O3 운영 대시보드**: 부분 존재(`AdminPage`). M5: 위젯 추가 — 레인지 환경 상태별 카운트, training 통계,
  쿼터 초과 이벤트, 제출 스파이크 이상 징후(feed 비율 임계).
- **O4 감사 로그**: 쓰기는 존재하나 쿼리 엔드포인트 없음. M5: `GET /api/events/:slug/audit` 추가
  (역할 게이팅, action/actor/기간 필터, 페이지네이션).

#### 3.3.2 FR-O5 백업/복구 (신규)
- `backup_snapshots` 테이블(§4.5): 원클릭 스냅샷 = 기존 FR-P3 export(`events.ts:439`)를 instances + 레인지
  템플릿 참조까지 확장하여 행으로 저장.
- `POST /api/events/:slug/backup` → 스냅샷 행; `GET .../backups` → 목록; `POST .../backups/:id/restore` → 멱등 재수입.
- **import 측이 신규**: FR-P3 export는 존재하나 import 엔드포인트 미발견 → M5가 importer 구현
  (자연 키 upsert: event slug, challenge slug, team slug, 멱등성 키).
- 전체 DB DR: 호스트 수준 `pg_dump` 크론을 `operations.md`에 문서화(`deploy/backup.sh` 헬퍼 제공).

#### 3.3.3 NFR-7 관측성 (신규 /metrics)
- `prom-client` 의존성 추가. `GET /metrics` (기본 비인증; 네트워크 제한 문서화 또는 `METRICS_TOKEN` bearer 옵션).
- 메트릭: `http_requests_total{route,method,status}`, `http_request_duration_seconds` histogram,
  `submissions_total{result}`, `ws_connections_active` gauge, `range_environments_by_status` gauge,
  `scoring_events_appended_total` counter, `instance_ttl_transitions_total` counter, training 진행률 gauge.
- `buildApp`(onSend 훅) + 워커(counter)에 배선.
- `/readyz` 확장: provider=docker일 때 docker 데몬 도달성 체크 추가.
- 구조화 로깅은 이미 pino JSON(`app.ts:138`); M5는 로그 마스킹 검증(플래그/비밀 비노출) — redaction 설정 추가.

#### 3.3.4 NFR-8 배포 강화 + 스케일아웃 + 오프라인
- **단일 호스트 compose 강화**(§3.4): 서버에 docker 소켓 마운트(DockerProvider가 데몬 접근 필요 — 현재 결여),
  healthcheck-gated `depends_on`, 리소스 제한, 비루트(이미 `USER node`/`USER nginx`).
- **스케일아웃 경로**(`m1-loadtest-evidence.md` §7 근거):
  1. 상태 없는 API: 이미 충족(HMAC 세션, Redis pub/sub WS fan-out) → LB 뒤 N개 서버 레플리카.
  2. DB 풀: `DB_POOL_MAX` 환경변수 추가(node-postgres pool max; 기본 10 → 스케일아웃 시 20-50) — `config.ts` + `client.ts` 변경.
  3. 리더보드 핫패스: `hgetall` 배치/파이프라인 또는 점수 델타 퍼블리시(M1 근거 §5 항목 2-3) — 스케일아웃 전 최적화.
  4. `teamTotal`: Redis sorted set에 러닝 토탈 또는 복합 인덱스(M1 근거 §5 항목 4).
  5. 검증 런: k6 분산, 1000팀 ≥1시간 → PARTIAL을 MET로 전환.
- 산출물: `deploy/docker-compose.scaleout.yml`(레플리카 + LB 오버라이드), `DB_POOL_MAX` 설정, `loadtest/k6-scaleout.js`.
- **에어갭/오프라인**(charter §3, NFR-8): `deploy/offline-export.sh`(`docker save` → tar 번들),
  `deploy/offline-import.sh`(`docker load`), npm 오프라인 노트(`npm ci --offline` / 레지스트리 미러),
  `operations.md`의 문서 섹션.

### 3.4 배포 토폴로지

#### 단일 호스트 (기본, 기존 + 강화)
```
[Caddy :80/:443] ──/api,/ws,/healthz──▶ [server:3000] ──▶ [postgres:5432]
        │                                      │            [redis:6379]
        └──/ (SPA)────────────────────▶ [web:8080]          [docker.sock 마운트]
        │
        └──*.{domain}──▶ [web]  (팀 와일드카드, Caddyfile:26)
```
M5 추가: 서버에 docker 소켓 볼륨; 선택적 prometheus+grafana compose 프로파일; 선택적 백업 사이드카(프로파일).

**보안 트레이드오프**: docker 소켓 마운트 = 루트 상당 호스트 접근. 강화 배포에는
`tecnativa/docker-socket-proxy` 권장(소켓 프록시로 제한된 API만 노출). 두 옵션 모두 문서화.

#### 스케일아웃 (프로파일)
```
[LB/Caddy 라운드로빈] ──▶ [server ×N (상태 없음)] ──▶ [postgres (풀 DB_POOL_MAX)]
        │                                          └──▶ [redis (pub/sub fan-out)]
        └──▶ [web ×N]
```
인스턴스 추가에 코드 변경 불필요(M1 근거 §7 항목 1); DB 풀 + 리더보드 배치가 튜닝 레버.

### 3.5 문서화 계획
- `docs/operations.md` — 설치(`.env`, `compose up`), 백업/복구(FR-O5 + pg_dump), 스케일아웃(M1 §7 경로),
  모니터링(Prometheus/Grafana), 에어갭 배포, 업그레이드/마이그레이션(drizzle-kit), 트러블슈팅.
- `docs/challenge-author-guide.md` — challenge CRUD, 플래그 타입(static/regex/dynamic_hmac), 힌트, 감쇠,
  언락 게이트, 번들, 레인지 템플릿 저작, training 경로 저작, 난이도 티어, XP/배지.
- `docs/admin-guide.md` — 이벤트 개설, 모드 설정, 레인지 템플릿, training 경로, 배지, 감사 뷰어, 백업, 운영 대시보드.
- **OpenAPI**(FR-P1): `@fastify/swagger` + `@fastify/swagger-ui` + `zod-to-json-schema` 추가;
  `/api/openapi.json` + `/api/docs`(swagger-ui) 서빙. 모든 라우트(기존 + 신규) 주석.

### 3.6 UI 스케치 (기술)

#### CyberRangePage.tsx (신규, `web/src/pages/`)
- 팀 환경 대시보드: 환경 카드(이름, 템플릿, 상태 배지, 엔드포인트 링크, 리소스 사용 바, 목표 체크리스트 + 점수).
- 템플릿 갤러리(organizer): 토폴로지 요약 + 쿼터가 있는 템플릿 카드; 생성/수정 폼.
- 액션 버튼: start/stop/reset/snapshot/destroy(키보드 접근 가능, aria-label).
- 목표 체크리스트: 완료된 목표 강조, 점수 표시.
- 레인지 리더보드 탭(채점 활성 시): 레인지 점수 기준 팀 순위.
- 환경 상태 변화를 위한 aria-live 영역(NFR-4).

#### TrainingPage.tsx (신규)
- 경로 카드: 이름, 난이도 티어 배지(5단, 색상 코딩), 진행 바(% 솔브), XP 합계.
- 문제별 상태: not_started/in_progress/solved/revealed 아이콘.
- 레벨 링/다음 레벨까지의 진행(XP 파생).
- 배지 선반: 획득 배지(아이콘 + 이름 + 획득일), 잠긴 배지는 회색.
- 게이팅 정책별 힌트/정답 공개 버튼(게이트 통과 전까지 비활성, 툴팁으로 게이트 설명).
- 배지 부여 + XP 획득을 위한 aria-live.

#### AdminPage 추가 (`web/src/pages/AdminPage.tsx`)
- 탭: 레인지 템플릿(CRUD), training 경로(에디터, events.config 내), 배지(정의 CRUD), 감사 로그 뷰어(FR-O4 필터/검색),
  백업/복구(FR-O5 버튼 + 스냅샷 목록), 운영 위젯(FR-O3: 인스턴스 상태 카운트, 쿼터 초과 이벤트, 제출 스파이크).
- 모든 신규 문자열 i18n ko/en(NFR-5).

### 3.7 테스트 전략

#### 단위 (vitest, server + shared)
- 레인지: 템플릿 zod 검증, 쿼터 계산, 채점 순수 함수(목표/업틱/페널티 멱등성 키), 스냅샷 메타데이터.
- Training: XP/레벨 커브, 배지 기준 평가(`evaluateBadges` 순수), 힌트/정답 게이트 로직, CSV/JSON serializer.
- 운영: 백업 스냅샷 serialize/restore 매핑, 감사 쿼리 필터 빌더, 메트릭 레지스트리 형태.

#### 통합 (vitest + 테스트 인프라 `server/test/`)
- 레인지 라이프사이클 API: create→start→stop→reset→snapshot→destroy, MemoryInstanceStore + fake provider
  (기존 `test/fakes.ts` 패턴); 감사 행 검증.
- Training 진행률 플로우: solve→XP→배지 부여; 공개 게이팅; export 형식.
- 백업/복구 왕복: export→snapshot→restore→멱등 재수입(중복 없음).
- 감사 쿼리 엔드포인트: 역할 게이트, 필터, 페이지네이션.
- `/metrics`: 기대 메트릭 이름 존재.
- 쿼터 강제: fake docker 클라이언트로 프로바이더 통합 테스트에서 docker inspect 단언(cpu/memory/pids).

#### 부하 (k6, `loadtest/`)
- `k6-range.js`: N팀 시드, 레인지 환경 생성/시작, 라이프사이클 API p95 + 프로바이더 오버헤드 측정;
  목표 1000팀 × 환경 생성/시작이 쿼터 내. `k6-load.js` 시드 패턴 재사용.
- 스케일아웃 검증: k6 분산, 1000팀 ≥1시간(M1 근거 §7 항목 5) → PARTIAL을 MET로 전환.
- Soak: 지속 부하 아래 레인지 TTL 회수(인스턴스 누수 없음 검증).

#### E2E (Playwright, `web/e2e/`)
- `range-flow.spec.ts`: 팀이 템플릿에서 환경 생성, 목표 완료, 점수 갱신 확인.
- `training-flow.spec.ts`: 경로 진행, 배지 획득, XP/레벨 표시, export 다운로드.
- **접근성**(NFR-4, WCAG 2.1 AA): 레인지 + training 페이지 키보드 전용 워크스루; 대비 체크(4.5:1);
  상태/포상 변화에 대한 aria-live 알림; 포커스 가시성. axe-core 또는 문서화된 수동 체크리스트 사용.

#### 보안
- 쿼터 강제 검증(리소스 제한 적용 — 통합에서 docker inspect).
- 격리: training vs competition(training 이벤트가 집계에서 제외).
- 감사 완전성: 모든 레인지 라이프사이클 액션 + training 마일스톤이 감사 행 생성.
- 메트릭 엔드포인트 인증(`METRICS_TOKEN` 시) + 메트릭/로그에 비밀 유출 없음.

## 4. 데이터 모델 변경 (신규 테이블 5개, 14→19)

원칙: 최소 변경. 신규 테이블 5개 + 기존 테이블 ALTER 1개(`instances.spec_snapshot`).
나머지는 설정 확장(JSONB)으로 처리 — 신규 테이블 증가를 피한다.

### 4.1 range_templates (FR-C1)
Drizzle 형태(기존 `schema.ts` 관례 미러):
```ts
export const rangeTemplates = pgTable('range_templates', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: uuid('event_id').references(() => events.id, { onDelete: 'cascade' }), // null = 플랫폼 라이브러리
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  version: integer('version').notNull().default(1),   // 버전 관리 템플릿 (FR-C1)
  topology: jsonb('topology').notNull(),   // [{name, image, command, ports, healthcheck, resources}]
  quotas: jsonb('quotas').notNull(),       // {cpu, memoryMb, diskMb} 노드별 + 집계
  objectives: jsonb('objectives').notNull(), // [{id, title, points, check:{type, ...}}]
  status: text('status').notNull().default('draft'), // draft|published|archived
  createdBy: uuid('created_by').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('range_templates_event_slug_uid').on(t.eventId, t.slug),
  index('range_templates_event_idx').on(t.eventId),
]);
```
**추가 ALTER**: `instances`에 `spec_snapshot jsonb`Nullable 컬럼 — 생성 시 resolved `InstanceSpec` 고정;
서버 재시작 후에도 리셋 가능(스펙 캐시 `providers/index.ts:116`는 인메모리라 내구성 없음).

### 4.2 training_progress (FR-T1, FR-T4, FR-T5)
```ts
export const trainingProgress = pgTable('training_progress', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  pathSlug: text('path_slug').notNull(),          // 경로는 events.config에 있어 FK 없음
  challengeId: uuid('challenge_id').notNull().references(() => challenges.id, { onDelete: 'cascade' }),
  status: text('status').notNull().default('not_started'), // not_started|in_progress|solved|revealed
  attempts: integer('attempts').notNull().default(0),
  xpAwarded: integer('xp_awarded').notNull().default(0),   // 감쇠 없음 (FR-T5)
  revealedAt: timestamp('revealed_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.userId, t.pathSlug, t.challengeId] }),
  index('training_progress_user_idx').on(t.userId),
]);
```
설계 근거: 행당 (user, path, challenge) — FR-T4 CSV/JSON export와 배지 기준 평가에 쿼리 가능성이 가장 높다.
경로는 `events.config.training.paths` jsonb에 있으므로 `pathSlug`는 text(FK 없음) — 테이블 1개 절감.

### 4.3 badges (FR-T5)
```ts
export const badges = pgTable('badges', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull(),  // unique
  name: text('name').notNull(),
  description: text('description'),
  icon: text('icon'),            // 이모지 또는 에셋 키
  category: text('category').notNull(), // xp_milestone|path_completed|challenge_category|streak|manual
  criteria: jsonb('criteria').notNull(), // {type, ...} 예: {type:'xp_milestone', xp:1000}
  eventId: uuid('event_id').references(() => events.id, { onDelete: 'cascade' }), // null = 플랫폼
  createdBy: uuid('created_by').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('badges_slug_uid').on(t.slug)]);
```

### 4.4 user_badges (FR-T5)
```ts
export const userBadges = pgTable('user_badges', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  badgeId: uuid('badge_id').notNull().references(() => badges.id, { onDelete: 'cascade' }),
  earnedAt: timestamp('earned_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.userId, t.badgeId] }),  // 멱등 부여
  index('user_badges_user_idx').on(t.userId),
]);
```
배지 정의(`badges`)와 부여(`user_badges`)를 분리 — 부여는 사용자당 행, 정의는 재사용되므로 정규화가 깔끔하다.
두 테이블 모두 작다.

### 4.5 backup_snapshots (FR-O5)
```ts
export const backupSnapshots = pgTable('backup_snapshots', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: uuid('event_id').notNull().references(() => events.id, { onDelete: 'cascade' }),
  label: text('label'),
  schemaVersion: integer('schema_version').notNull().default(1),
  payload: jsonb('payload').notNull(),   // FR-P3 export JSON (instances 확장 포함)
  createdBy: uuid('created_by').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('backup_snapshots_event_idx').on(t.eventId)]);
```
"다운/복구 지점"은 저장된 스냅샷을 의미하므로 상태 비의존 다운로드만으로는 부족 — 행 저장이 정직하다.
전체 DB DR은 별도(`pg_dump` 크론, `operations.md` 문서화).

### 4.6 설정/타입 확장 (신규 테이블 없음)
- shared `EventConfig`: `cyberRange?`, `training?` 섹션 추가(§3.1.6, §3.2.5).
- shared `ScoringEventType`: `RANGE_OBJECTIVE_POINT | RANGE_UPTIME_BONUS | RANGE_QUOTA_PENALTY` 추가(`types.ts:58-71`).
- shared `ScoreBreakdown`: `range?: number` 추가(`types.ts:397-404`).
- shared `ScoringEngine` mode 유니온: `'cyber_range' | 'training'` 추가(`engines/types.ts:17`) —
  레인지 채점이 순수 함수 방식이면 선택(강제는 아님).
- `events.config.training.paths` jsonb(학습 경로, FR-T3) — 신규 테이블 없음.
- `instances.spec_snapshot` jsonb 컬럼(버전 고정).

**합계: 신규 테이블 5개**(range_templates, training_progress, badges, user_badges, backup_snapshots)
+ **ALTER 1개**(`instances.spec_snapshot`). 14 → 19 테이블.

## 5. API 표면 (신규 엔드포인트)

### 레인지
| 메서드 | 경로 | 역할 | 비고 |
|---|---|---|---|
| GET | `/api/events/:slug/range/templates` | 모두 | 게시된 템플릿 목록 |
| POST | `/api/events/:slug/range/templates` | organizer/admin | 생성 |
| PATCH | `/api/range/templates/:id` | organizer/admin | 업데이트(version++) |
| POST | `/api/events/:slug/range/environments` | player(팀 멤버) | 템플릿에서 생성 |
| GET | `/api/events/:slug/range/environments` | 모두 | 팀 환경 목록 |
| GET | `/api/range/environments/:id` | 소유자/organizer | 상태 + 엔드포인트 + 목표 |
| POST | `/api/range/environments/:id/actions` | 소유자/organizer | start/stop/reset/reset_latest/snapshot/destroy |

### Training
| 메서드 | 경로 | 역할 | 비고 |
|---|---|---|---|
| GET | `/api/events/:slug/training/paths` | 모두 | events.config의 경로 |
| POST | `/api/events/:slug/training/paths` | organizer/admin | 경로 upsert |
| GET | `/api/training/progress` | 인증(자기 것) | 진행률 + XP + 레벨 + 배지 |
| POST | `/api/training/progress/:pathSlug/advance` | 인증(자기 것) | 시도/완료 기록 |
| GET | `/api/training/badges` | 모두 | 카탈로그 + 획득 |
| GET | `/api/training/export?format=csv\|json` | organizer/admin | FR-T4 |

### 운영
| 메서드 | 경로 | 역할 | 비고 |
|---|---|---|---|
| GET | `/api/events/:slug/audit` | organizer/admin | FR-O4 필터/페이지네이션 |
| POST | `/api/events/:slug/backup` | organizer/admin | FR-O5 원클릭 |
| GET | `/api/events/:slug/backups` | organizer/admin | 스냅샷 목록 |
| POST | `/api/events/:slug/backups/:id/restore` | organizer/admin | 멱등 복구 |
| GET | `/metrics` | 공개/내부 | NFR-7 Prometheus |

기존 라우트 패턴 미러: 역할 게이팅은 `requireRole`(기존 `events.ts:443` 패턴), 감사 쓰기는 기존
`auditLog` insert 패턴 미러, 응답 매퍼는 `mappers.ts` 확장.

## 6. 구현 작업 분해 (executor 에이전트 Dispatch용)

병렬 Dispatch용 스트림. 의존성: T1(스키마)이 먼저(전체 차단). 이후 B/C/D/E 병렬, F는 API 계약 확정 후, G는 마지막.

| 작업 | 스트림 | 파일 (소유권) | 인수 기준 |
|---|---|---|---|
| **T1** 데이터 모델 + 공유 타입 | A (기반) | `server/src/db/schema.ts`, `server/src/db/migrations/*`, `shared/src/types.ts` | 신규 테이블 5개 + `instances.spec_snapshot`이 cleanly migrate; 타입 export; 기존 411+ 테스트 통과 |
| **T2** 레인지 템플릿 + 라이프사이클 API | B | `server/src/api/range.ts`(신규), `server/src/app.ts`, `server/src/range/service.ts`(신규), `server/test/range.test.ts` | 템플릿 CRUD(버전 관리), 감사 있는 라이프사이클 액션, 생성 시 쿼터 체크 |
| **T3** 레인지 프로바이더 스냅샷 | B | `server/src/providers/types.ts`, `docker.ts`, `local.ts`, `server/test/providers.test.ts` | 선택 `snapshotInstance`; docker commit + local 메타데이터; fake-docker 테스트 통과 |
| **T4** 레인지 채점 엔진 | B | `server/src/engines/cyberRange.ts`(신규), `shared/src/types.ts`(ScoringEventType), `server/test/cyberRange.test.ts` | 순수 함수; 멱등 원장 append; 리플레이 속성 테스트 |
| **T5** 쿼터 + 초과 정책 | B | `server/src/providers/docker.ts`, `server/src/range/quotas.ts`(신규), `server/src/workers/healthcheck.ts` 훅 | cpu/mem/pids 강제(docker inspect 단언); OOM→재시작 정책; 페널티 채점 |
| **T6** Training 서비스 + XP/배지 | C | `server/src/training/service.ts`(신규), `server/src/api/training.ts`(신규), `server/test/training.test.ts` | 진행률 행, XP 감쇠 없음, 5레벨 커브, 멱등 배지 부여, 힌트/정답 게이팅 |
| **T7** Training export | C | `server/src/training/export.ts`(신규) | CSV+JSON serializer; organizer 스코프 엔드포인트; 왕복 테스트 |
| **T8** 연습 격리 | C | `server/src/api/training.ts`, 리더보드 제외 | training 이벤트가 크로스 이벤트 집계에서 제외; 별도 진행률 뷰; 테스트가 격리 단언 |
| **T9** 감사 쿼리 엔드포인트 | D | `server/src/api/audit.ts`(신규) 또는 `events.ts` 확장 | 역할 게이팅, action/actor/기간 필터, 페이지네이션 |
| **T10** 백업/복구 | D | `server/src/ops/backup.ts`(신규), export 확장(`events.ts:439`), importer(신규) | 원클릭 스냅샷; 멱등 복구; 왕복 테스트(export→snapshot→restore→중복 없음) |
| **T11** Prometheus 메트릭 | D | `server/src/metrics.ts`(신규), `server/src/app.ts`, `server/package.json`(prom-client) | `/metrics`가 필요 메트릭 노출; 스크레이프 설정 문서화 |
| **T12** 배포 강화 + 스케일아웃 + 오프라인 | D | `deploy/docker-compose.yml`, `Caddyfile`, `deploy/docker-compose.scaleout.yml`(신규), `deploy/offline-export.sh`(신규), `deploy/offline-import.sh`(신규), `deploy/backup.sh`(신규), `server/src/config.ts`(DB_POOL_MAX), `server/src/db/client.ts` | docker 소켓 포함 compose cleanly 기동; 스케일아웃 프로파일 문서화; 오프라인 번들 스크립트 동작; DB_POOL_MAX 환경변수 반영 |
| **T13** OpenAPI | E | `server/package.json`(@fastify/swagger, swagger-ui, zod-to-json-schema), `server/src/app.ts`, 라우트 스키마 | `/api/openapi.json` + `/api/docs` 서빙; 모든 라우트 커버 |
| **T14** CyberRangePage UI | F | `web/src/pages/CyberRangePage.tsx`(신규), `web/src/components/Range*.tsx`(신규), `web/src/api/rangeClient.ts`(신규), `web/src/i18n/ko.ts`, `en.ts` | 환경/템플릿/목표 렌더; 키보드 접근; aria-live 상태 |
| **T15** TrainingPage UI | F | `web/src/pages/TrainingPage.tsx`(신규), `web/src/components/Training*.tsx`(신규), `web/src/api/trainingClient.ts`(신규), i18n | 경로/진행률/배지/XP UI; aria-live 포상; 대비 AA |
| **T16** 관리자 운영 UI | F | `web/src/pages/AdminPage.tsx`, 컴포넌트 | 레인지 템플릿 CRUD, training 경로 에디터, 배지 관리, 감사 뷰어, 백업 버튼, 운영 위젯 |
| **T17** 문서 | E | `docs/operations.md`(신규), `docs/challenge-author-guide.md`(신규), `docs/admin-guide.md`(신규) | 설치/백업/복구/스케일아웃/저작 커버; charter §4 문서 기준 충족 |
| **T18** 부하 + E2E + 접근성 | G | `loadtest/k6-range.js`(신규), `loadtest/k6-scaleout.js`(신규), `web/e2e/range-flow.spec.ts`(신규), `web/e2e/training-flow.spec.ts`(신규) | 목표 대비 부하 보고서(1000팀); E2E 통과; WCAG 2.1 AA 키보드+대비 검증 |

**Dispatch 순서**: T1 먼저(전체 차단). 다음 B(T2-T5), C(T6-T8), D(T9-T12), E(T13, T17) 병렬.
F(T14-T16)는 API 계약 확정 후(T2/T6의 API 형태에 대해 mock으로 병렬 시작 가능). G(T18)는 마지막(전부 필요).

## 7. 리스크 / 미해결 질문

1. **Docker 소켓 마운트 보안**: 서버 컨테이너가 DockerProvider에 필요로 하는 `/var/run/docker.sock`가
   현재 compose에 없음(`deploy/docker-compose.yml` server 서비스에 volumes 부재). 트레이드오프: 소켓 마운트 =
   루트 상당 호스트 접근. 완화: 강화 배포에는 `tecnativa/docker-socket-proxy` 권장; 두 옵션 모두 문서화.
2. **디스크 쿼터 강제 약함**: docker storage-opt는 드라이버 의존. best-effort + advisory 메트릭. 수용하고 문서화.
3. **레인지 채점 기본값**: `scoring.enabled` 기본을 cyber_range 모드 존재 시 true로 함(레인지가 본질적으로 경쟁적)
   vs false(순수 샌드박스). 기본 true 선택; organizer가 비활성 가능. 모호하면 analyst와 확인.
4. **XP 커브 튜닝**: 기하 커브는 판단 사항; 설정 가능하게(`events.config.training.xpCurve`). 플레이테스트 피드백 필요.
5. **FR-P3 import 측 결여**: export는 존재하나(`events.ts:439`) import 엔드포인트 미발견 → T10이 importer 구축.
   구현 중 확인.
6. **스케일아웃 1000팀 검증**: 여전히 분산 부하 런 필요(M1 근거 PARTIAL). T18에 포함.
7. **기존 페이지 접근성**: 상태 미상; M5는 최소한 신규 페이지 AA + 기존 핵심 플로우 감사(charter §4 접근성).
8. **Training 문제 사본**: FR-T2 "사본" — M5에 자동 복사 메커니즘 없음; 수동 중복 작업 워크플로 문서화.
   미해결 질문: M5에 복사 엔드포인트를 추가해야 하는가?
9. **레인지 템플릿 전역 vs 이벤트 스코프**: `range_templates.event_id` nullable이 플랫폼 라이브러리와 이벤트 스코프
   템플릿 모두 지원. 이벤트를 간하는 템플릿 재사용에 대한 organizer 기대치 확인.

## 8. References

- `server/src/db/schema.ts:82-95` — `instanceKindEnum`에 `'range'` 포함, 인스턴스 스키마
- `shared/src/types.ts:32` — `CompetitionMode`에 `cyber_range`/`training`
- `shared/src/types.ts:51-55` — `InstanceKind`/`InstanceStatus`/`ProviderKind`
- `shared/src/types.ts:58-71` — `ScoringEventType` 유니온(레인지 타입 3종 추가 지점)
- `shared/src/types.ts:194-202` — `EventConfig`(cyberRange/training 섹션 추가 지점)
- `shared/src/types.ts:397-404` — `ScoreBreakdown`(range 추가 지점)
- `server/src/providers/types.ts:81-96` — RunnerProvider 계약(선택 메서드 패턴 `:92-95`)
- `server/src/providers/index.ts:111-298` — InstanceManager(ensureInstance/reapIdle/resetInstance)
- `server/src/providers/docker.ts:384-404` — 리소스 쿼터(CpuShares/Memory/MemorySwap)
- `server/src/providers/docker.ts:100-109` — 비루트 기본 계정, PIDs 제한, 라벨 스킴
- `server/src/workers/healthcheck.ts:47-57` — K-of-N 헬스체크 기본값
- `server/src/workers/ttl-reclaim.ts:35-100` — TtlReclaimWorker(아이들 회수)
- `server/src/app.ts:136-181` — pino JSON 로깅, `/healthz` `/readyz`
- `server/src/api/events.ts:304-367` — 이벤트 상태 머신 + 감사(auditLog insert)
- `server/src/api/events.ts:439-494` — FR-P3 export 엔드포인트(백업 기반)
- `server/src/engines/types.ts:16-23` — ScoringEngine 계약(mode 유니온 확장 지점)
- `server/src/realtime/leaderboard.ts:93` — createLeaderboardService(레인지 리더보드 재사용)
- `deploy/docker-compose.yml:33-50` — 서버 서비스(volumes 부재 — docker 소켓 마운트 갭)
- `deploy/Caddyfile:24-28` — 팀 와일드카드 서브도메인 라우팅(FR-C4)
- `.omc/reviews/m1-loadtest-evidence.md` §5, §7 — 병목 관찰 + 1000팀 스케일아웃 경로
- `docs/03-data-model.md` §2 — 이벤트별 리더보드 Redis 키(연습 격리 근거)
- `docs/01-charter.md` §4, §5 — 성공 기준 + M5 완료 게이트
- `docs/02-spec.md` §3.5(FR-C1..C4), §3.6(FR-T1..T5), §4.2(FR-O1..O5), NFR-7/8 — M5 요구사항 원문
