# FlagStorm — 데이터 모델 설계

> 버전: 1.1.0 · 2026-12-11 · 스펙: `docs/02-spec.md` §2 기반
> 스택: PostgreSQL(시스템 오브 레코드) + Drizzle ORM. 핫 상태는 Redis(스키마 외).
> 원칙: 이벤트 소싱 채점(ADR-004), 멱등성, 감사 가능성.
> 변경: 1.1.0 — 코드(`server/src/db/schema.ts`) 정합: M4 페이즈 테이블 2종, M5
> 테이블 5종, `instances.spec_snapshot` 추가. Redis 키 표를 실제 구현 키로 갱신.
> 정합 기준 파일: `server/src/db/schema.ts` (스키마 변경 시 이 문서도 갱신).

## 1. 핵심 테이블

### 1.1 users
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| email | text not null, unique | 로그인 ID (유니크 인덱스 `users_email_uid`) |
| password_hash | text not null | argon2id |
| display_name | text not null | |
| locale | text default 'ko' | ko/en |
| role | enum(player,author,organizer,admin) default 'player' | 전역 기본 역할 |
| created_at / updated_at | timestamptz | |

### 1.2 events (대회)
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| slug | text unique not null | URL/도메인용 |
| name | text not null | |
| description | text | 마크다운 |
| status | enum(draft,published,live,scoring,finished,archived) default 'draft' | FR-O1 상태 머신 |
| modes | text[] not null | 예: ['jeopardy','ad','koth'] |
| config | jsonb not null | 이벤트 전역 설정 (see §1.2.1). 앱 계층 `mergeEventConfig`가 기본값 채움 |
| scoring_rules | jsonb not null default '[]' | 선언적 규칙 오버레이 (FR-CU1) |
| default_locale | text default 'ko' | NFR-5 |
| event_domain | text | 팀 호스트 라우팅용 예: `ctf.example.com` |
| starts_at / ends_at | timestamptz null | 스케줄 |
| created_by | uuid → users.id | |
| created_at / updated_at | timestamptz | |

#### 1.2.1 events.config 스키마 (Zod로 검증 — `shared/src/types.ts` `EventConfig`)
```ts
{
  teamPlay: 'team' | 'individual' | 'both',
  jeopardy?: {
    flagNormalization: { trim: boolean, caseInsensitive: boolean },
    firstBloodBonus?: number,       // 점수
    secondBloodBonus?: number,
    hintDefaultCost?: number,
    decayDefault?: { type: 'none'|'linear'|'step', params?: object }
  },
  attackDefense?: {
    checkIntervalSec: number,        // 기본 30
    defenseRatePerSec: number,       // 헬스 성공 시 초당 점수
    attackWeight: number,            // 공격 점수 가중치 (기본 1.0)
    defenseWeight: number,           // 방어 점수 가중치 (기본 1.0)
    downtimePenaltyPerMin?: number,  // 옵션
    restartPolicy: 'unlimited'|'limited'|'auto',
    maxRestarts?: number,
    instanceTtl: { idleStopMin: number, destroyHr: number },  // 기본 30/4
    basePointsPerAttack?: number,    // 공격 기본 배점 (미지정 시 100)
    attackEvidenceRegex?: string,    // 공격 증거 자동 검증 (미지정 시 무검증 자동 승인)
    rateLimits?: { attacksPerMinPerTeam?: number, restartsPerMinPerTeam?: number }
  },
  koth?: {
    holdRatePerSec: number,          // 언덕당 초당 점수
    captureToken: { enabled: boolean, ttlSec: number, bonus: number },
    rotation?: { enabled: boolean, intervalMin: number },
    autoReleaseGraceMin?: number,    // AFK 자동 해제 유예 (미지정 시 워커 기본 10분)
    rateLimits?: { capturesPerMinPerTeam?: number }
  },
  hybrid?: {                         // M4 — modes에 'hybrid' 포함 시
    aggregateStrategy?: 'sum'|'weighted'|'carry_forward'|'replacement',  // 기본 'sum'
    autoAdvance?: boolean            // 기본 true
  },
  cyberRange?: {                     // M5 — modes에 'cyber_range' 포함 시
    instanceTtl: { idleStopMin: number, destroyHr: number },  // 기본 60/12
    maxConcurrentEnvironments: number,                          // 기본 1
    quotas: { cpu?: string, memoryMb?: number, diskMb?: number },
    overrunPolicy: 'restart'|'destroy'|'notify',                 // 기본 'restart'
    scoring: { enabled: boolean, uptimeBonusPerHour: number, quotaPenaltyPoints: number }
    // 기본 { true, 10, 5 }
  },
  training?: {                       // M5 — modes에 'training' 포함 시
    paths: TrainingPath[],           // 학습 경로 (FR-T3)
    hintPolicy: 'free'|'cost_xp',
    xpCurve?: { levelThresholds: number[] },
    excludeFromAggregate: boolean,
    rateLimits?: { advancesPerMinPerUser?: number }
  },
  rateLimits: { submissionsPerMinPerTeam: number }  // 기본 60
}
```

> 소비 상태 참고: `jeopardy.decayDefault`와 `jeopardy.hintDefaultCost`는
> 스키마에 존재하나 현재 채점 경로가 읽지 않는다 (감쇠는 문제별 `config.decay`,
> 힌트 비용은 힌트별 `cost` 사용) — 폴백 적용은 백로그 (`docs/decisions.md`).

### 1.3 teams / team_members
| 컬럼 | 타입 | 비고 |
|---|---|---|
| teams.id | uuid PK | |
| teams.event_id | uuid → events.id | 이벤트 스코프 팀 |
| teams.slug | text not null | 이벤트 내 유니크 (팀 호스트명) |
| teams.name | text not null | |
| teams.join_code | text not null unique | FR-U3. 앱에서 8자 [A-Z0-9] 생성 (`JOIN_CODE_LENGTH=8`), 가입 시 대소문자 무시 비교 |
| teams.created_by | uuid → users.id | |
| team_members.team_id / user_id | composite PK | |
| team_members.role | enum(member,captain) | |
| team_members.joined_at | timestamptz | |
| 제약 | unique(event_id, slug) | |

### 1.4 challenges
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| event_id | uuid → events.id | |
| slug | text not null | 이벤트 내 유니크 |
| title | text not null | |
| description | text not null | 마크다운 |
| category | text not null | 예: web, pwn, crypto, forensics, misc, rev |
| points | int not null default 100 | |
| status | enum(draft,published,hidden,archived) | |
| sort_order | int default 0 | |
| config | jsonb not null default '{}' | 문제별 채점 설정 (see §1.4.1) |
| bundle | jsonb | 파일/서비스 번들 메타 (see §1.4.2) |
| created_by / updated_at | | |

#### 1.4.1 challenges.config (Zod)
```ts
{
  flag: {
    type: 'static' | 'regex' | 'dynamic_hmac',
    value?: string,               // static: 플래그 원문 (로그 마스킹 대상)
    pattern?: string,             // regex: 유한 엔진, ReDoS 가드 (최대 길이 200)
    dynamicSecretRef?: string     // dynamic_hmac: 이벤트 시크릿 참조
  },
  hints: [{ id, text, cost, revealAt?: {type:'time', at} | {type:'manual'} }],
  firstBloodBonus?: number,
  decay?: { type: 'none'|'linear'|'step', params?: object },  // 이벤트 기본값 오버라이드
  unlock: { type: 'immediate'|'time'|'category'|'sequential', params?: object },
  visibleTo: 'all' | 'team_roles'  // 확장용
}
```

#### 1.4.2 challenges.bundle (제약 있음, M2+ 서비스 문제용)
```ts
{
  files?: [{ path, contentRef | inlineBase64, sizeBytes }],
  service?: {
    image?: string,               // 컨테이너 이미지 (docker 프로바이더)
    command?: string,
    ports?: [{ internal: number, protocol: 'tcp'|'udp'|'http' }],
    healthcheck?: { type:'http'|'tcp', path?: string, port?: number, expect?: string },
    resources?: { cpu: string, memoryMb: number, diskMb: number }
  }
}
```

### 1.5 submissions
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| event_id / team_id / challenge_id | uuid FK | |
| kind | enum(flag, attack, defense, hint_purchase, service_action) | |
| payload | text not null | 제출 원문 (플래그/공격 증거) |
| idempotency_key | text not null | 클라이언트 생성, 재시도 안전 |
| result | enum(pending, correct, incorrect, error) | |
| points_awarded | int default 0 | |
| meta | jsonb | 대상 서비스 등 (attack 시 {targetTeamId, targetServiceId}) |
| created_at | timestamptz | |
| 제약 | unique(team_id, challenge_id, idempotency_key) | FR-J8 멱등성 |
| 부분 인덱스 | unique(team_id, challenge_id) where result='correct' and kind='flag' | 문제당 1회 성공 |

### 1.6 scoring_events (채점 원장 — append-only)
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | serial PK | 순서 = 이벤트 순서 |
| event_id | uuid FK (onDelete restrict) | |
| team_id | uuid FK null (개별 이벤트 제외 가능, onDelete restrict) | |
| type | text not null | FLAG_SOLVED, FIRST_BLOOD, SECOND_BLOOD, HINT_COST, DECAY_APPLY, AD_ATTACK_POINT, AD_DEFENSE_POINT, AD_DOWNTIME_PENALTY, KOTH_HOLD, KOTH_CAPTURE_BONUS, RULE_EFFECT, PHASE_BONUS, ADMIN_ADJUSTMENT, RANGE_OBJECTIVE_POINT, RANGE_UPTIME_BONUS, RANGE_QUOTA_PENALTY (`ScoringEventType`, shared) |
| source | enum(native, rule, manual, system) | 네이티브 엔진/규칙 오버레이/수동/시스템 |
| points_delta | int not null | +/− 점수 |
| idempotency_key | text unique not null | 재시도/리플레이 안전 |
| subject | jsonb | 어떤 문제/서비스/언덕/규칙에 대한인지 |
| created_at | timestamptz default now() | |
| 불변성 | UPDATE/DELETE 금지 (앱 계층 강제) | 리플레이 기준점 |

### 1.7 services (A&D)
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| event_id / team_id | uuid FK | |
| name | text not null | 팀 내 유니크 |
| protocol | enum(http, tcp, udp) | |
| internal_port | int not null | |
| public_host | text | `{team}.{eventDomain}` 생성 규칙 |
| healthcheck | jsonb not null | {type, path?, expect?, port?} |
| weights | jsonb | {attack: 1.0, defense: 1.0} 오버라이드 |
| status | enum(stopped, starting, running, unhealthy, stopped_by_user) | |
| last_check_at / last_check_ok | | 헬스체크 결과 |
| restart_count | int default 0 | 재시작 규칙 FR-A6 |
| 제약 | unique(team_id, name) | |

### 1.8 hills (KoTH)
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| event_id | uuid FK | |
| name | text not null | |
| description | text | |
| capture_condition | jsonb | {type:'service_healthy', serviceId} 또는 {type:'flag_submit', challengeId} |
| hold_rate_per_sec | int not null | 점수율 |
| max_owners | int default 1 | |
| config | jsonb | {tokenEnabled, tokenTtlSec, tokenBonus, rotation:{enabled, intervalMin}} |
| status | enum(active, paused, retired) | |
| 제약 | unique(event_id, name) | |

### 1.9 hill_states (KoTH 현재 상태 — 가변, 스냅샷)
| 컬럼 | 타입 | 비고 |
|---|---|---|
| hill_id | uuid FK PK | |
| owner_team_id | uuid FK null | |
| held_since | timestamptz null | 홀딩 점수 누적 기준 |
| captured_count | int default 0 | |
| updated_at | timestamptz | |

### 1.10 instances (실행 인스턴스)
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| event_id / team_id | uuid FK | |
| provider | enum(docker, local) | RunnerProvider 추상화 (ADR/조사03) |
| provider_ref | text | 프로바이더 내부 ID (컨테이너 ID 등) |
| kind | enum(challenge_service, ad_service, koth_service, range) | |
| ref_id | uuid null | challenge/service/hill 연결 |
| status | enum(pending, running, stopped, destroyed, error) | |
| spec_snapshot | jsonb null | 생성 시점 resolved 스펙 고정 (M5 FR-C1) — 템플릿 업데이트가 실행 중 환경에 영향 없음, 재시작 후에도 reset/reset_latest 가능 |
| last_accessed_at | timestamptz | 아이들 TTL reclaim 기준 (TtlReclaimWorker) |
| created_at / destroyed_at | | |

### 1.11 score_snapshots (리더보드 내구성)
| 컬럼 | 타입 | 비고 |
|---|---|---|
| event_id | uuid FK | |
| team_id | uuid FK | |
| total | int | 집계 점수 |
| breakdown | jsonb | {jeopardy, attack, defense, koth, bonus, penalty} |
| rank | int null | 스냅샷 시점 순위 |
| taken_at | timestamptz | |
| 제약 | PK(event_id, team_id) | 최신만 유지 (과거는 선택적 이력) |

### 1.12 audit_log
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | bigserial PK | |
| event_id | uuid FK null (플랫폼 전역도 가능) | |
| actor | jsonb | {type:'user'|'system', id?, name} |
| action | text not null | 예: event.status_change, instance.reset, rule.update |
| before / after | jsonb null | 변경 전후 (선택) |
| created_at | timestamptz | |

### 1.13 announcements
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| event_id | uuid FK | |
| title / body | text | body 마크다운 |
| priority | enum(info, important, urgent) | |
| published_at | timestamptz | |
| created_by | uuid → users.id | |

### 1.14 webhooks
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| event_id | uuid FK | |
| url | text not null | |
| events | text[] | 구독 이벤트 (scoring.*, status.*, announcement.*) |
| secret | text | HMAC 서명용 |
| active | boolean default true | |
| last_delivery_at / last_status | | 재시지 Backoff 상태 (FR-P2) |

> **구현 상태**: 웹훅 테이블/스키마는 존재하나 전달(delivery) 파이프라인은
> 미구현 — `docs/decisions.md` 백로그 (M4+).

### 1.15 phases (하이브리드 페이즈 — M4)
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| event_id | uuid FK (cascade) | |
| slug | text not null | 이벤트 내 유니크 (`phases_event_slug_uid`) |
| name | text not null | |
| mode | text not null | PhaseMode: jeopardy \| attack_defense \| koth |
| order | int not null default 1 | 실행 순서 — 같은 order = 병렬 트랙 (FR-H1) |
| config | jsonb not null default '{}' | PhaseConfig (shared `phaseConfigSchema`) |
| status | enum(upcoming, active, completed, skipped) default 'upcoming' | 페이즈 상태 머신 (M4 §3.1) |
| scheduled_start_at / scheduled_end_at | timestamptz null | 스케줄러 워커 sweeps |
| started_at / ended_at | timestamptz null | 런타임 전이 시각 |
| created_at / updated_at | timestamptz | |
| 인덱스 | `(event_id, status, scheduled_start_at)` | 스케줄러 쿼리 |

### 1.16 phase_snapshots (페이즈 결과 스냅샷 — M4, FR-H6 불변)
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| phase_id | uuid FK (restrict) | 스냅샷 보존 — 부모 하드 삭제 허용 안 함 |
| team_id | uuid FK (restrict) | |
| total | int not null default 0 | 페이즈 점수 |
| breakdown | jsonb not null default '{}' | 모드별 분해 |
| rank | int null | 스냅샷 시점 순위 |
| advanced | boolean default false | qualifier 진출 판정 (FR-H5) |
| phase_max | int null | 정규화 기준 (관측 최대 팀 점수) — percent_of_max 재현용 |
| taken_at | timestamptz | |
| 제약 | unique(phase_id, team_id) | 페이즈 종료 시 1회 기록, 이후 UPDATE 금지 (앱 계층) |

### 1.17 range_templates (사이버 레인지 템플릿 — M5, FR-C1)
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| event_id | uuid FK null (cascade) | null = 플랫폼 라이브러리 (이벤트 간 재사용) |
| slug / name / description | text | 템플릿 식별/표시 |
| version | int not null default 1 | 버전 관리 — 업데이트 시 증가, 실행 중 환경은 생성 시점 `instances.spec_snapshot` 유지 |
| topology | jsonb not null | RangeNode[] (shared) |
| quotas | jsonb not null | RangeQuota — 노드별 + 집계 기본값 |
| objectives | jsonb not null | RangeObjective[] |
| status | text not null default 'draft' | draft \| published \| archived |
| created_by | uuid FK → users.id | |
| created_at / updated_at | timestamptz | |
| 제약 | unique(event_id, slug) | |

### 1.18 training_progress (학습 진행률 — M5, FR-T1/T4/T5)
| 컬럼 | 타입 | 비고 |
|---|---|---|
| user_id | uuid FK (cascade) | 복합 PK (user, path, challenge) |
| path_slug | text not null | 학습 경로는 `events.config.training.paths` JSONB에 있으므로 FK 없음 |
| challenge_id | uuid FK (cascade) | |
| status | text not null default 'not_started' | not_started \| in_progress \| solved \| revealed |
| attempts | int not null default 0 | |
| xp_awarded | int not null default 0 | XP 감쇠 없음 (FR-T5) — 단조 증가 |
| revealed_at | timestamptz null | 정답 공개 시각 |
| updated_at | timestamptz | |

### 1.19 badges / user_badges (배지 — M5, FR-T5)
| 테이블 | 컬럼 | 비고 |
|---|---|---|
| badges | id uuid PK, slug unique, name, description, icon, category, criteria jsonb, event_id FK null (null = 플랫폼 배지), created_by, created_at | category: xp_milestone \| path_completed \| challenge_category \| streak \| manual. 정의(재사용)와 부여 분리 |
| user_badges | (user_id, badge_id) 복합 PK, earned_at | 멱등 부여 — 중복 부여를 DB 수준에서 차단 |

### 1.20 backup_snapshots (백업 스냅샷 — M5, FR-O5)
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| event_id | uuid FK (cascade) | |
| label | text null | 사용자 라벨 (선택) |
| schema_version | int not null default 1 | FR-P3 export 스키마 버전 |
| payload | jsonb not null | FR-P3 export JSON (인스턴스/레인지 확장 포함) |
| created_by | uuid FK → users.id | |
| created_at | timestamptz | |

> 전체 DB DR은 별도 — `pg_dump` 크론(`deploy/backup.sh`, operations.md §4.2).

## 2. Redis 핫 상태 (스키마 외, 키 설계)

실제 구현 키 (`server/src/realtime/`, `workers/`, `api/` 코드 기준):

| 키 | 타입 | 용도 |
|---|---|---|
| `lb:{eventId}:scores` | sorted set | 실시간 리더보드 (score=총점, member=teamId) |
| `lb:{eventId}:bd:{teamId}` | hash | 모드별 점수 분해 (bucket별) |
| `lb:{eventId}:applied` | set | 멱등성 — 이미 리더보드에 반영된 채점 이벤트 id |
| `feed:{eventSlug}` | stream (MAXLEN ~1000) | 제출/채점 피드 (시퀀스 번호로 갭 충전 FR-R2). **슬러그 기준 키** |
| `seq:{eventSlug}:feed` | string (INCR) | 피드 시퀀스 카운터 (FR-R2 갭 충전 기준) |
| `rt:{eventSlug}:{kind}` | pub/sub 채널 | WS fan-out — kind: leaderboard \| feed \| announcement \| instance |
| `hc:{instanceId}` | hash | A&D 헬스체크 이력 (필드=순번, K-of-N 판정 입력) |
| `hc:{instanceId}:seq` | string (INCR) | 헬스 이력 시퀀스 원자 발급 (동시 append 충돌 방지) |
| `rl:{eventId}:{teamId}:{op}` | string + TTL 60s | 레이트 리밋 카운터 — op: submits \| attacks \| restarts \| captures |

> KoTH 언덕 소유권/홀딩 시각은 Redis가 아니라 DB `hill_states` 테이블(§1.9)에
> 보관된다 (워커가 60초 에폭 정렬 틱으로 갱신). 아이들 TTL 회수는 Redis가 아니라
> `instances.last_accessed_at`(DB) 기준 `TtlReclaimWorker` 스윕이다.

## 3. 무결성/정합성 규칙

1. **점수는 스칼라 컬럼이 아니라 스냅샷 파생물** — 진원지는 `scoring_events`.
   `score_snapshots`는 주기적 플러시(`startSnapshotScheduler`, 기본 60초)로
   갱신, 재시작 시 원장 리플레이(`restoreFromLedger`)로 복원.
2. **멱등성** — 모든 채점 경로(제출 API, 헬스체크 워커, 규칙 엔진)는
   결정적 idempotency_key 생성: 예) `ad_atk:{teamId}:{serviceId}:{clientKey}`,
   `ad_def:{serviceId}:{tickTs}`, `hc:{instanceId}:{n}:{state}`,
   `range-up:{teamId}:{windowStartIso}`, `admin_adj:{teamId}:{eventId}:{hash}`.
3. **단조성** — 점수 역행은 `DECAY_APPLY`, `AD_DOWNTIME_PENALTY`,
   `ADMIN_ADJUSTMENT`, `RULE_EFFECT(음수)`, `RANGE_QUOTA_PENALTY` 타입으로만
   발생. 기타 타입은 delta >= 0 (속성 테스트로 검증).
4. **부드러운 삭제** — 문제/이벤트 삭제는 status 전환(archived)으로, 원장은 보존.
5. **시간 정렬** — 동점 처리는 결정적 (`engines/hybrid.ts` `compareFRG3`,
   FR-G3): 총점 → 제출 수(많을수록 우선) → 최초 달성 시간(빠를수록 우선) →
   퍼스트 블러드 수 → teamId 오름차순. projection 시점 계산, 원장에
   기록하지 않음. 동점 팀은 경쟁 순위("1224")를 공유한다.

## 4. 마이그레이션 전략

- Drizzle Kit 마이그레이션, `server/src/db/migrations/`.
- 스키마 버전은 `__drizzle_migrations` + 이벤트별 config 스키마 버전
  (export/import 호환성, FR-P3).
## 5. 보안 검토 픽스 (2026-12-10, 자동 보안 리뷰 반영)

1. **부분 유니크 인덱스**: `submissions`에 `(team_id, challenge_id) WHERE result='correct'
   AND kind='flag'` 유니크 인덱스 추가 — FR-J8(문제당 성공 채점 1회)을 앱 계층 경합과
   무관하게 DB 수준에서 강제.
2. **원장/감사 FK 'restrict'**: `scoring_events`와 `audit_log`의 부모 FK를
   `onDelete: 'restrict'`로 변경 — 부모 하드 삭제 시 채점 원장/감사 추적 보존이
   깨지지 않도록 강제. 이벤트/팀은 하드 삭제 대신 상태 머신(archived)으로
   소프트 삭제한다 (§3.5 원칙의 DB 수준 enforce).
3. **웹훅 시크릿**: `webhooks.secret`은 앱 계층 AES-GCM 암호화 저장 예정 (ENV
   `WEBHOOK_SECRET_KEY`). HMAC 서명에 평문이 필요하므로 해시 저장 불가.
   API 응답에서 secret 평문 반환 금지. **현재 상태**: 웹훅 전달 파이프라인
   미구현(백로그) — 시크릿 암호화도 전달 구현 시 함께 적용해야 한다.
