# FlagStorm — 데이터 모델 설계

> 버전: 1.0.0 · 2026-12-10 · 스펙: `docs/02-spec.md` §2 기반
> 스택: PostgreSQL(시스템 오브 레코드) + Drizzle ORM. 핫 상태는 Redis(스키마 외).
> 원칙: 이벤트 소싱 채점(ADR-004), 멱등성, 감사 가능성.

## 1. 핵심 테이블

### 1.1 users
| 컬럼 | 타입 | 비고 |
|---|---|---|
| id | uuid PK | |
| email | citext unique not null | 로그인 ID |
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
| config | jsonb not null default '{}' | 이벤트 전역 설정 (see §1.2.1) |
| scoring_rules | jsonb not null default '[]' | 선언적 규칙 오버레이 (FR-CU1) |
| default_locale | text default 'ko' | NFR-5 |
| event_domain | text | 팀 호스트 라우팅용 예: `ctf.example.com` |
| starts_at / ends_at | timestamptz null | 스케줄 |
| created_by | uuid → users.id | |
| created_at / updated_at | timestamptz | |

#### 1.2.1 events.config 스키마 (Zod로 검증)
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
    instanceTtl: { idleStopMin: number, destroyHr: number }  // 기본 30/4
  },
  koth?: {
    holdRatePerSec: number,          // 언덕당 초당 점수
    captureToken: { enabled: boolean, ttlSec: number, bonus: number },
    rotation?: { enabled: boolean, intervalMin: number }
  },
  rateLimits: { submissionsPerMinPerTeam: number }  // 기본 60
}
```

### 1.3 teams / team_members
| 컬럼 | 타입 | 비고 |
|---|---|---|
| teams.id | uuid PK | |
| teams.event_id | uuid → events.id | 이벤트 스코프 팀 |
| teams.slug | text not null | 이벤트 내 유니크 (팀 호스트명) |
| teams.name | text not null | |
| teams.join_code | text(8) not null unique | FR-U3 |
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
| id | bigserial PK | 순서 = 이벤트 순서 |
| event_id | uuid FK | |
| team_id | uuid FK null (개별 이벤트 제외 가능) | |
| type | text not null | FLAG_SOLVED, FIRST_BLOOD, HINT_COST, DECAY_APPLY, AD_ATTACK_POINT, AD_DEFENSE_POINT, AD_DOWNTIME_PENALTY, KOTH_HOLD, KOTH_CAPTURE_BONUS, RULE_EFFECT, ADMIN_ADJUSTMENT, PHASE_BONUS |
| source | enum(native, rule, manual, system) | 네이티브 엔진/규칙 오버레이/수동/시스템 |
| points_delta | int not null | +/− 점수 |
| idempotency_key | text unique not null | 재시도/리플레이 안전 |
| subject | jsonb | 어떤 문제/서비스/언덕/규칙에 대한인지 |
| created_at | timestamptz default now() | |
| 불변성 | UPDATE/DELETE 금지 (트리거 또는 앱 계층 강제) | 리플레이 기준점 |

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
| last_accessed_at | timestamptz | 아이들 TTL reclaim 기준 |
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

## 2. Redis 핫 상태 (스키마 외, 키 설계)

| 키 | 타입 | 용도 |
|---|---|---|
| `lb:{eventId}:scores` | sorted set | 실시간 리더보드 (score=총점, member=teamId) |
| `lb:{eventId}:breakdown:{teamId}` | hash | 모드별 점수 분해 |
| `feed:{eventId}` | stream (MAXLEN ~1000) | 제출/채점 피드 (시퀀스 번호로 갭 충전 FR-R2) |
| `ad:{eventId}:checks:{serviceId}` | hash | 최근 헬스체크 상태 |
| `koth:{eventId}:hill:{hillId}` | hash | 소유권/홀딩 시작 시각 |
| `rl:{eventId}:{teamId}:submits` | string + TTL | 레이트 리밋 카운터 |
| `inst:{eventId}:{teamId}:lastaccess` | string TTL | 아이들 TTL |

## 3. 무결성/정합성 규칙

1. **점수는 스칼라 컬럼이 아니라 스냅샷 파생물** — 진원지는 `scoring_events`.
   `score_snapshots`는 주기적 플러시(기본 5초 또는 50 이벤트)로 갱신, 재시작 시
   원장 리플레이로 복원.
2. **멱등성** — 모든 채점 경로(제출 API, 헬스체크 워커, 규칙 엔진)는
   결정적 idempotency_key 생성: 예) `flag:{teamId}:{challengeId}`,
   `check:{serviceId}:{checkTimestamp}`, `rule:{ruleId}:{eventId}:{timestamp}`.
3. **단조성** — 점수 역행은 `DECAY_APPLY`, `ADMIN_ADJUSTMENT`, `RULE_EFFECT(음수)`
   타입으로만 발생. 기타 타입은 delta >= 0 (속성 테스트로 검증).
4. **부드러운 삭제** — 문제/이벤트 삭제는 status 전환(archived)으로, 원장은 보존.
5. **시간 정렬** — 동점 처리는 결정적: 총점 → 최고 배점 문제 수 → 첫 정답 시각
   (projection 시점 계산, 원장에 기록하지 않음).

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
3. **웹훅 시크릿**: `webhooks.secret`은 앱 계층 AES-GCM 암호화 저장 (ENV
   `WEBHOOK_SECRET_KEY`). HMAC 서명에 평문이 필요하므로 해시 저장 불가.
   API 응답에서 secret 평문 반환 금지.
