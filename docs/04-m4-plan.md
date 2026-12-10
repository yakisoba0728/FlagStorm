# FlagStorm — M4 설계: 하이브리드 대회 + 선언적 커스텀 채점 규칙

> 버전: 1.0.0 · 2026-12-10 · 작성: Architect (읽기 전용 설계)
> 근거: `docs/01-charter.md` §5, `docs/02-spec.md` §3.4/§3.7/§8, `docs/03-data-model.md`,
> `docs/decisions.md` ADR-004, 기존 구현(`shared/src/types.ts`, `server/src/engines/`,
> `server/src/db/schema.ts`, `server/src/api/submissions.ts`)

> **구현 정합 노트 (2026-12-11)**: M4는 완료됨 (`docs/decisions.md` M2-M5 요약).
> 설계 대비 구현 진화: 규칙 멱등 키에 재진입 깊이/효과 인덱스 추가
> (`rule:{ruleId}:{eventId}:{uniqueRef}:{depth}:{effectIndex}` — 복수 효과 dedup
> 유실 결함 수정), 헬스체크→규칙 트리거 배선(`service_check_ok/fail`) 포함.
> 페이즈 테이블 2종(`phases`, `phase_snapshots`)이 `03-data-model.md` §1.15/§1.16에
> 반영됨. FR-H1..H6 / FR-CU1..CU6 모두 구현.

## 1. 목표와 범위

**M4 완료 게이트** (헌장 §5, `docs/01-charter.md:75`): **규칙 DSL 테스트 + 하이브리드 대회 E2E**.

포함 범위:
- 하이브리드 대회: FR-H1..FR-H6 (`docs/02-spec.md:74-78`, `:217-221`)
- 커스텀 채점 규칙: FR-CU1..FR-CU6 (`docs/02-spec.md:92-99`, `:224-227`)
- 데이터 모델 최소 변경, API, Web UI, 테스트 전략, 태스크 분할

범위 제외 (명시):
- **Training 모드 (FR-T1..T5)** — 헌장 §5에서 M5("교육 모드 고도화") 소관. 단, M4의 규칙
  엔진 확장은 Training이 재사용할 수 있도록 순수 함수 경계를 유지한다.
- Cyber Range (FR-C1..C4) — M5.
- 병렬 트랙의 완전한 UI 에디터 — M4는 "같은 order의 페이즈 = 병렬" 수준의 최소 지원만.

## 2. 현재 상태 분석 (근거 코드)

이미 존재하는 것 (M4는 이 위에 오버레이):

1. **규칙 오버레이 엔진**: `server/src/engines/rules.ts:250` `evaluateRules(rules, trigger)`
   순수 함수 — 트리거 일치 + 조건 AND 평가 + 효과 → `ScoringEventDraft[]` 반환.
   멱등 키 `rule:{ruleId}:{eventId}:{uniqueRef}` (`rules.ts:183`).
2. **규칙 DSL 타입**: `shared/src/types.ts:208-244` — `RuleTrigger` 8종
   (`phase_started`, `time_elapsed`, `manual` 이미 포함), `RuleCondition` 7종,
   `RuleEffect` 5종 (`add_points`/`multiply`/`set_bonus`/`decay_apply`/`notify`).
3. **저장 경로**: `events.scoring_rules` JSONB 컬럼 (`server/src/db/schema.ts:139`),
   규칙 CRUD는 `PATCH /api/events/:slug` (`server/src/api/events.ts:344`).
4. **네이티브 엔진 연결 예시**: flag 제출 시 `flag_submitted` 트리거 발동
   (`server/src/api/submissions.ts:227-247`) — 네이티브 초안 + 규칙 초안을
   단일 `ledger.append`로 원자에 기록 (ADR-004).
5. **원장 타입**: `PHASE_BONUS`가 `ScoringEventType`에 이미 정의됨
   (`shared/src/types.ts:70`, `docs/03-data-model.md:149`) — 미사용 상태, M4에서 활용.
6. **엔진 계약**: `ScoringEngine` 인터페이스 (`server/src/engines/types.ts:16-23`) —
   모드 엔진은 `jeopardy | attack_defense | koth` (`types.ts:17`). 하이브리드는
   4번째 모드가 아니라 **compose 계층**으로 설계 (§3.1).
7. **리더보드 인프라**: Redis sorted set 증분 + `score_snapshots` (최신만 유지,
   `server/src/db/schema.ts:359-379`) — 페이즈별 리더보드에 재사용.

알려진 결함 (M4에서 동시 수정): 규칙 효과 2개 이상이면 멱등 키가 공유되어
원장에 첫 효과만 기록됨 (`rules.ts:157-159` 주석). §3.5.4에서 수정 설계.

## 3. 상세 설계

### 3.1 하이브리드 = 페이즈 바인딩 + 집계 계층 (모드가 아니라 오케스트레이션)

**결정**: 하이브리드는 네이티브 모드 엔진이 아니라 **페이즈 오케스트레이터**다.
각 페이즈는 기존 3개 모드 중 하나(`jeopardy | attack_defense | koth`)를 바인딩하고,
집계기(aggregator)가 페이즈 결과를 크로스 모드 총점으로 환산한다.

- 근거: ADR-004는 모드별 네이티브 엔진 + 규칙 오버레이를 전제 (`docs/decisions.md:55-66`).
  하이브리드를 별도 채점 엔진으로 만들면 A&D/KoTH 점수 로직이 복제된다.
- `CompetitionMode`에 `'hybrid'`는 이미 존재 (`shared/src/types.ts:32`) —
  `events.modes`에 `'hybrid'` 포함 시 페이즈 설정을 필수로 검증한다.
- 집계 산출물은 결국 `scoring_events` 폴드의 파생물 (ADR-004 불변식 유지):
  페이즈 점수 = 페이즈 구간 원장 폴드, 최종 점수 = 페이즈 점수의 집계 함수.

**페이즈 상태 머신** (신규, 이벤트 상태 머신과 별개):

```
upcoming ──(수동 트리거 또는 스케줄 도달)──> active ──(수동 트리거 또는 스케줄 도달)──> completed
   │                                                                    │
   └──────────────────────(스킵, 선택)──> skipped <─────────────────────┘
```

- 전이 시 부수효과: 감사 로그 (`audit_log.action = 'phase.transition'`),
  공지 자동 생성 (FR-H3, `docs/02-spec.md:77`), `phase_started` 트리거 발동
  (§3.5.3 — 규칙이 페이즈 시작에 반응 가능).
- 페이즈 종료 시: 불변 스냅샷 기록 (§3.4), 다음 페이즈 자동 시작 (스케줄/수동).

### 3.2 페이즈 설정 JSON 스키마

저장 위치: **신규 `phases` 테이블** (§4.1). 각 행의 `config` JSONB가 아래 스키마.
이벤트 수준 기본값은 `events.config.hybrid` JSONB (§3.3).

```ts
// shared/src/types.ts에 추가할 타입 (설계 초안)
export type PhaseMode = 'jeopardy' | 'attack_defense' | 'koth';

export interface PhaseScoringConfig {
  /** 이벤트 기본값 오버라이드 (FR-H5) */
  strategy?: 'sum' | 'weighted' | 'carry_forward' | 'replacement';
  /** weighted 일 때 가중치 (정수 %, 예: 40 = 예선 40%) */
  weight?: number;
  /** 페이즈별 정규화 (FR-H5) — 집계 전 페이즈 점수 변환 */
  normalize?: 'none' | 'percent_of_max';
}

export interface PhaseQualifierConfig {
  /** 상위 N팀 자동 진출 (FR-H5) */
  advanceTopN?: number;
  /** 또는 상위 비율 (0-100) */
  advancePercent?: number;
  /** 최소 점수 조건 (선택, 병행 사용 가능) */
  minPoints?: number;
}

export interface PhaseConfig {
  scoring?: PhaseScoringConfig;
  qualifier?: PhaseQualifierConfig;
  /** 병렬 트랙: 같은 order의 페이즈는 동시에 실행 (FR-H1 최소 지원) */
  track?: string;
  /** 페이즈 시작 보너스 (선택) — PHASE_BONUS 원장 이벤트로 기록 */
  startBonus?: number;
}
```

**구체 예시** (예선 Jeopardy 40% + 본선 A&D 60%, 상위 10팀 진출):

```json
{
  "phases": [
    {
      "slug": "qualifier",
      "name": "예선",
      "mode": "jeopardy",
      "order": 1,
      "scheduledStartAt": "2026-12-20T09:00:00Z",
      "scheduledEndAt": "2026-12-20T12:00:00Z",
      "config": {
        "scoring": { "strategy": "weighted", "weight": 40, "normalize": "none" },
        "qualifier": { "advanceTopN": 10 }
      }
    },
    {
      "slug": "finals",
      "name": "본선",
      "mode": "attack_defense",
      "order": 2,
      "scheduledStartAt": "2026-12-21T09:00:00Z",
      "config": {
        "scoring": { "strategy": "weighted", "weight": 60 },
        "startBonus": 50
      }
    }
  ]
}
```

**검증 규칙** (Zod, API 경계 — 기존 `eventConfigInputSchema` 패턴 따라함,
`shared/src/types.ts:735-789`):
- 페이즈 1개 이상, `order` 중복 없음 (같은 order = 병렬 트랙 허용).
- `mode`는 위 3종 열거형. `weight`: 정수 1-1000. `advanceTopN`: 정수 ≥1.
- 이벤트에 `'hybrid'` 모드 포함 시 페이즈 목록 필수 (400 오류).

### 3.3 크로스 모드 집계 (FR-H2, FR-H5)

순수 함수 모듈 `server/src/engines/hybrid.ts` (신규) — DB 없이 단위 테스트 가능
(`ledger/types.ts:19-28`의 `FoldFn` 순수 함수 패턴과 동일 원칙).

**집계 전략 4종** (FR-H5, `docs/02-spec.md:218-219`) — M4의 정의:

| 전략 | 최종 점수 수식 | 용도 |
|---|---|---|
| `sum` | `Σ phaseTotal_i × weight_i` (weight 기본 1) | 동일 가중 페이즈 합산 |
| `weighted` | `Σ phaseTotal_i × weight_i / 100` (정수 나눗셈, `floor`) | 예선 40% + 본선 60% (FR-H2 예시) |
| `carry_forward` | 페이즈 종료 시점 누적 총점이 다음 페이즈로 이월 — 즉 런타임 리더보드가 경계에서도 단조 누적. 최종 = 전 페이즈 합 (수식은 sum과 같으나, **진출 판정·집계가 페이즈 경계 누적값을 사용**한다는 런타임 시맨틱이 다름) | 장시간 다단계 대회 |
| `replacement` | 최종 = **마지막 완료 페이즈**의 점수만 (이전 페이즈는 진출 판정용) | 본선만 최종 점수인 이벤트 |

- 정규화 (`normalize: 'percent_of_max'`): 집계 전 `phaseTotal' = floor(phaseTotal × 100 / phaseMax) × weight/100`
  — 페이즈별 최대 점수로 나눗셈 (예: A&D와 Jeopardy의 점수 스케일 차이 보정).
  `phaseMax`는 페이즈 구간 원장의 이론적 최대가 아닌 **관측 최대 팀 점수**로 결정
  (결정적·재현 가능, 스냅샷에 기록). 대안(고정 목표점수)은 설정 복잡도만 증가시켜 거부.
- 동점 처리: 기존 FR-G3 체인 재사용 (`docs/02-spec.md:229-231`) — 총점 → 제출 수 →
  최초 달성 시간 → FB 수. 집계 동점은 페이즈별 동점 체인을 한 번 더 적용.

**진출 판정 (qualifier cutoff)**: 페이즈 종료 시 페이즈 순위표에서
`rank ≤ advanceTopN` (또는 `advancePercent`/`minPoints` 조건) 통과 팀을
`advanced: true`로 스냅샷에 기록 (§3.4). 진출 조건 미달 팀은 다음 페이즈 참여
여부를 운영자가 설정 (기본: 다음 페이즈에도 참여하되 순위 반영만 — M4 최소 범위).

### 3.4 페이즈 결과 스냅샷 (FR-H6, 불변 보존)

**결정**: 신규 `phase_snapshots` 테이블 (§4.1). 기존 `score_snapshots`는
PK가 (event_id, team_id)인 최신-유일 구조 (`docs/03-data-model.md:218`)라
페이즈별 이력 보존에 부적합 — PK 확장보다 신규 테이블이 파괴적이지 않음.

- **불변성**: 페이즈 종료 시 1회 기록, 이후 UPDATE 금지 (앱 계층 + 문서화된 제약).
  페이즈 종료 후의 규칙 변경은 소급 영향 없음 (FR-H6: "이후 규칙 변경의 소급
  영향 없음" — `docs/02-spec.md:220-221`).
- **점수 산출**: 페이즈 구간 원장 폴드. 구간 정의는 **시간 창**
  (`[phase.startedAt, phase.endedAt]`, `scoring_events.created_at` 기준) —
  결정적·리플레이 안전 (같은 원장 → 같은 스냅샷). 보강으로 채점 이벤트
  `subject.phaseId` 스탬핑(§3.5.5)을 추가하되, 스냅샷의 진원지는 시간 창 폴드로 고정.
- **스냅샷 내용**: 팀별 `total`, `breakdown`(모드별 분해), `rank`, `advanced`,
  `phaseMax`(정규화 기준), `takenAt`.
- 집계 리더보드 = 페이즈 스냅샷들의 집계 함수 (§3.3) + 현재 진행 중 페이즈의
  실시간 부분 점수. 재시작 시 원장 리플레이로 복원 (ADR-004, `docs/03-data-model.md:264-266`).

### 3.5 커스텀 채점 규칙 확장 (FR-CU1..CU6)

기존 `evaluateRules` (`server/src/engines/rules.ts:250`)는 **확장**한다 (재작성 아님):
조건/효과 시맨틱스는 유지 (`rules.ts:161-173` 문서화된 효과별 의미 그대로),
아래 4개를 추가한다.

#### 3.5.1 규칙 우선순위 (FR-CU5)

`ScoringRule`에 `priority?: number` (기본 0, 정수) 추가.
평가 순서: **priority 내림차순** (높은 것 우선), 동률이면 **rule id 오름차순**
(결정적 tie-break — 속성 테스트 대상). 효과의 원장 기록 순서도 이 순서를 따르므로
리플레이 결정성이 보존된다 (ADR-004 멱등성/리플레이).

#### 3.5.2 재귀 발동 깊이 제한 + 사이클 감지 (FR-CU5)

새 효과 타입 추가 (배타적 추가, 기존 효과 불변 — 하위 호환):

```ts
| { type: 'emit_trigger'; trigger: RuleTrigger; subjectOverrides?: Record<string, unknown> }
```

- 시맨틱스: `emit_trigger`는 규칙 효과로 **새 트리거 컨텍스트를 만들어 평가기를
  재진입**시킨다. 예: `flag_submitted` 규칙이 500점 이상 풀이에 `emit_trigger:
  'manual'` → `manual` 트리거 규칙(예: VIP 보너스)이 연쇄 발동.
- **깊이 제한**: 재진입 시 `depth` 증가, 기본 상한 **3** (FR-CU5, `docs/02-spec.md:224-225`).
  상한 초과 시 재진입 중단 + 억제(suppression) 기록.
- **사이클 감지**: 평가 체인마다 방문 `(ruleId, trigger)` 쌍 집합(경로 스코프)을
  전달. 같은 쌍이 체인에 이미 있으면 재발동 skip (무한 루프 방지).
  경로 스코프이므로 다른 트리거로 같은 규칙 재발동은 허용.
- 결정성: 깊이/방문 집합은 평가 입력의 순수 파생물 — 같은 입력 → 같은 체인.

#### 3.5.3 규칙 한계 (FR-CU6)

`ScoringRule`에 선택적 `limits` 추가:

```ts
limits?: {
  /** 트리거(종류×팀)당 최대 발동 횟수 */
  maxActivationsPerTrigger?: number;
  /** 직전 1시간 롤링 윈도우에서 이 규칙이 준 총 점수 상한 (음수 포함 절댓값 아님: 양수 효과 합) */
  maxPointsPerHour?: number;
}
```

- **순수 함수 유지 원칙**: `evaluateRules`는 상태를 직접 조회하지 않는다
  (기존 설계 — `rules.ts:242-248`). 한계 검사에는 호출자가 주입하는 선택 인자
  `RuleUsageState`를 사용:
  ```ts
  export interface RuleUsageState {
    /** key: `{ruleId}:{trigger}:{teamId}` → 발동 횟수 */
    activations: Record<string, number>;
    /** key: ruleId → 직전 1시간 규칙 효과 점수 합 */
    pointsLastHour: Record<string, number>;
  }
  ```
  호출자(API/워커 계층)는 원장 집계(`scoring_events` WHERE source='rule') 또는
  Redis 카운터로 상태를 구성해 전달한다. **진실 원천은 원장**(리플레이 일관성),
  Redis는 캐시 — Redis 유실 시 원장 재집계로 복원 (ADR-004 리플레이 원칙).
- 한계 초과 시: 효과 적용 생략 + 결과의 `suppressed` 배열에 기록
  (`RuleEvaluationResult` 확장 — 시뮬레이터 UI가 표시, §3.6).
- 멱등성과의 관계: 같은 트리거 인스턴스 재평가 시 `uniqueRef`가 같으므로
  카운터 키가 결정적으로 일치 — 중복 카운트 방지 (속성 테스트: 재평가 멱등성).

#### 3.5.4 다중 효과 멱등 키 수정 (기존 결함)

`rules.ts:157-159`에 문서된 결함: 규칙에 채점 효과가 2개 이상이면 동일 멱등 키
공유 → 원장 DO NOTHING으로 첫 효과만 기록. **수정**: 키에 효과 인덱스를 포함:

```
rule:{ruleId}:{eventId}:{uniqueRef}:{effectIndex}
```

- 영향: 키 형식 변경은 기존 원장 리플레이와 키 충돌 가능하나, M4는 출시 전
  (기존 데이터 없음)이므로 파괴적 변경 수용 가능 — ADR-004 하위 호환 주의사항으로 기록.
- 효과 인덱스는 정렬 전 원본 `effects[]` 순서 기준 (결정적).

#### 3.5.5 네이티브 엔진과의 합성 (composition)

- 네이티브 엔진은 **기본 이벤트**만 방출 (`FLAG_SOLVED`, `AD_DEFENSE_POINT` 등,
  `shared/src/types.ts:58-71`) — 규칙 인식을 하지 않는다 (기존 계약 유지,
  `server/src/engines/types.ts:16-23`).
- 규칙은 **오버레이**: 네이티브 초안 + 규칙 초안을 단일 `ledger.append`로
  원자에 기록 (`server/src/api/submissions.ts:251-253` 기존 패턴 재사용).
- 트리거 발동 지점 (기존 + 신규):
  - `flag_submitted` — 이미 배선됨 (`submissions.ts:227`).
  - `service_check_ok` / `service_check_fail` — 헬스체크 워커
    (`server/src/workers/healthcheck.ts`)에서 발동 (M4에서 배선).
  - `hill_captured` / `hill_released` — KoTH 캡처/해제 경로에서 발동 (M4에서 배선).
  - `phase_started` — 페이즈 전이 시 오케스트레이터가 발동 (§3.1).
  - `time_elapsed` — 스케줄 워커가 이벤트/페이즈 경과 시각으로 발동 (옵션, M4 최소: 스케줄러 루프에서 발동).
  - `manual` — 규칙 시뮬레이터 API 또는 관리자 액션으로 발동.
- 모든 규칙 효과는 `RULE_EFFECT` 타입으로 원장에 기록 (FR-CU3,
  `docs/02-spec.md:98-99`) — 기존 `effectToDraft` 시맨틱스 유지
  (`rules.ts:161-173`: `add_points`, `multiply`는 `floor(base×(factor−1))`,
  `set_bonus`, `decay_apply`/`notify`는 채점 이벤트 없음).
- 하이브리드 규칙 규칙: 페이즈 스냅샷은 시간 창 폴드이므로, 규칙 효과가 페이즈
  구간 안에 기록되면 자동으로 페이즈 점수에 반영된다 (추가 배선 불필요).

## 4. 데이터 모델 변경 (최소안)

기존 14개 테이블 (`docs/03-data-model.md`) 중 **12개는 무변경**. 변경:

### 4.1 신규 테이블 2개

**`phases`** (하이브리드 페이즈 정의 + 런타임 상태):

```ts
// Drizzle 형태 (server/src/db/schema.ts에 추가)
export const phaseStatusEnum = pgEnum('phase_status', [
  'upcoming', 'active', 'completed', 'skipped',
]);

export const phases = pgTable(
  'phases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id').notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),              // 이벤트 내 유니크
    name: text('name').notNull(),
    mode: text('mode').notNull(),              // jeopardy|attack_defense|koth
    order: integer('order').notNull().default(1),
    config: jsonb('config').notNull().default({}),   // §3.2 PhaseConfig
    status: phaseStatusEnum('status').notNull().default('upcoming'),
    scheduledStartAt: timestamp('scheduled_start_at', { withTimezone: true }),
    scheduledEndAt: timestamp('scheduled_end_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('phases_event_slug_uid').on(t.eventId, t.slug),
    index('phases_event_idx').on(t.eventId),
    // 스케줄러: upcoming + 예정 시작 시각 쿼리
    index('phases_schedule_idx').on(t.eventId, t.status, t.scheduledStartAt),
  ],
);
```

**`phase_snapshots`** (FR-H6 불변 페이즈 결과):

```ts
export const phaseSnapshots = pgTable(
  'phase_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    phaseId: uuid('phase_id').notNull()
      .references(() => phases.id, { onDelete: 'restrict' }),  // 스냅샷 보존
    teamId: uuid('team_id').notNull()
      .references(() => teams.id, { onDelete: 'restrict' }),
    total: integer('total').notNull().default(0),
    breakdown: jsonb('breakdown').notNull().default({}),
    rank: integer('rank'),
    advanced: boolean('advanced').notNull().default(false),
    phaseMax: integer('phase_max'),        // 정규화 기준 (관측 최대)
    takenAt: timestamp('taken_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('phase_snapshots_phase_team_uid').on(t.phaseId, t.teamId),
    index('phase_snapshots_phase_idx').on(t.phaseId),
  ],
);
```

설계 근거:
- 페이즈를 JSONB가 아닌 테이블로 두는 이유: 상태 전이(upcoming→active→…)가
  빈번한 가변 상태이고, 스케줄러가 `(status, scheduledStartAt)` 인덱스 조회를
  해야 하며, 이벤트 config JSONB 통째 갱신보다 동시성·무결성이 낫다.
  (대안 거부: `events.config.hybrid.phases` JSONB — 가변 상태를 JSONB에 두면
  부분 갱신 경합과 인덱스 부재 문제.)
- 스냅샷을 `score_snapshots` 확장이 아닌 신규 테이블로 둔 이유: 기존 PK
  (event, team) 최신-유일 구조 (`docs/03-data-model.md:218`)를 바꾸면 이벤트별
  단일 리더보드 스냅샷 경로가 파괴된다. FK `restrict`는 원장/감사 FK 패턴
  (`server/src/db/schema.ts:252-272`의 `restrict` 주석)을 따른다.

### 4.2 기존 테이블 변경 (경미)

- `events`: 무변경. 하이브리드 이벤트 기본값은 `events.config` JSONB의 신규
  섹션 `hybrid`으로 저장 (스키마 변경 없음):
  ```ts
  hybrid?: {
    aggregateStrategy?: 'sum' | 'weighted' | 'carry_forward' | 'replacement';
    autoAdvance?: boolean;   // 페이즈 완료 시 다음 페이즈 자동 시작 (기본 true)
  }
  ```
  `shared/src/types.ts`의 `EventConfig` 인터페이스 + `eventConfigInputSchema`
  (Zod, `shared/src/types.ts:735-789`)에 추가, `DEFAULT_EVENT_CONFIG`
  (`shared/src/types.ts:659-679`)에 기본값 병합.
- `scoring_rules` JSONB: 스키마 변경 없음 — `priority`/`limits`/`emit_trigger`는
  JSONB 내부 필드 확장 (§3.5). 마이그레이션 불필요.
- 마이그레이션: Drizzle Kit, `server/src/db/migrations/` (`docs/03-data-model.md:279`).
  신규 마이그레이션 1개(`phases` + `phase_snapshots` + enum).

### 4.3 공유 타입 변경 (`shared/src/types.ts`)

추가 (기존 타입 불변 — 하위 호환):
- `PhaseConfig`, `PhaseScoringConfig`, `PhaseQualifierConfig` (§3.2)
- `Phase` 엔티티 + `PhaseStatus` + `PhaseSnapshot` 인터페이스
- `ScoringRule.priority?`, `ScoringRule.limits?` (§3.5.1/3.5.3)
- `RuleEffect` 유니온에 `emit_trigger` (§3.5.2)
- `EventConfig.hybrid?` (§4.2)
- Zod 입력 스키마: `phaseConfigSchema`, 확장된 `scoringRuleSchema`
  (`server/src/api/events.ts:190-198`의 기존 스키마 확장), `WsLeaderboardMessage`
  의 선택적 `phaseId` 필드.

## 5. API 표

기존 라우트 관례 (`server/src/app.ts:186-191`, Fastify 플러그인 + `/api` 프리픽스)
및 Zod 검증 경계 (`docs/03-data-model.md` NFR-6)를 따른다.

### 5.1 신규: 페이즈

| 메서드 | 경로 | 권한 | 설명 |
|---|---|---|---|
| GET | `/api/events/:slug/phases` | 공개 읽기 | 페이즈 목록 (status 포함) — 관전 모드 가능 |
| PUT | `/api/events/:slug/phases` | organizer/admin | 페이즈 목록 교체 (드래프트 이벤트만; 검증: §3.2) |
| POST | `/api/events/:slug/phases/:phaseId/transition` | organizer/admin | 수동 전이 (FR-H3). 본문 `{action: 'start' \| 'complete' \| 'skip'}`. 멱등: 현재 status가 전이 허용 시에만 200, 중복 호출은 409 |
| GET | `/api/events/:slug/phases/:phaseId/snapshots` | 공개 읽기 | 불변 페이즈 결과 (FR-H6) `{snapshots: PhaseSnapshot[]}` |

전이 응답: `{phase: Phase, announcement?: Announcement, firedTriggers: string[]}`
(공지 자동 생성 FR-H3, `phase_started` 규칙 발동 §3.5.5).

### 5.2 확장: 규칙

| 메서드 | 경로 | 권한 | 설명 |
|---|---|---|---|
| PATCH | `/api/events/:slug` (기존) | organizer/admin | `scoringRules` 교체 — 확장된 스키마 (priority/limits/emit_trigger)로 검증 |
| POST | `/api/events/:slug/rules/simulate` | organizer/admin | **규칙 시뮬레이터** (FR-CU4). 본문: `{rules?: ScoringRule[], trigger: RuleTrigger, subject: object, context?: object}`. 응답: `{events: ScoringEventDraft[], notifications: Notification[], suppressed: SuppressedRule[]}` — 영속화 없음 (순수 평가, 원장 미기록). `rules` 생략 시 이벤트의 현재 규칙 사용 |

시뮬레이터는 `evaluateRules` 순수 함수를 직접 호출 (§3.5) — 별도 저장/부수효과 없음.

### 5.3 확장: 리더보드 (FR-H4)

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/api/events/:slug/leaderboard` (기존) | `?phase={phaseSlug}` 쿼리 추가 — 미지정 시 통합 리더보드, 지정 시 페이즈별 리더보드. 응답 `LeaderboardEntry`에 선택적 `phaseId`/`phaseSlug` |

WebSocket: `WsLeaderboardMessage`에 선택적 `phaseId` 추가 (§4.3) — 기존
구독 채널(`leaderboard`) 재사용, 페이즈 점수 갱신 시 해당 페이즈 ID와 함께
발행 (Redis 키: `lb:{eventId}:phase:{phaseSlug}:scores`, §6).

## 6. Web UI 스케치 (코드 없음, 설명만)

기존 페이지 구조 (`web/src/pages/`, `web/src/components/`) 확장:

1. **페이즈 에디터** (관리자, `AdminPage.tsx` 확장 또는 신규 `PhaseEditor.tsx`):
   - 세로 순서 목록 (드래그 재정렬), 각 항목: 이름, 모드 셀렉트(3종),
     가중치/정규화/진출조건 인라인 폼, 스케줄 시각.
   - 하단에 집계 전략 요약 미리보기 ("예선 40% + 본선 60%, weighted").
   - 저장 시 PUT /phases, 검증 오류는 필드 인라인 표시.
2. **규칙 에디터 + 시뮬레이터** (관리자, 신규 `RulesEditor.tsx`):
   - 규칙 카드 목록: 트리거/조건/효과 에디터 + `priority` 숫자 입력 +
     `limits` 접이식 필드. FR-CU4 시뮬레이터: 트리거 선택 → 샘플 subject
     자동 채움 → "실행" 시 예상 이벤트/알림/억제 목록을 사이드 패널에 표시
     (영속화 없음 배지).
3. **하이브리드 리더보드** (`LeaderboardPage.tsx` 확장):
   - 상단 페이즈 탭 (예선 | 본선 | 통합) — FR-H4 페이즈별+통합 뷰.
   - 각 행: 순위, 팀, 페이즈 점수, (통합 뷰에서는 가중치 분해tooltip).
   - 현재 진행 중 페이즈 배지 + 페이즈 전환 공지 피드 통합 (기존 `LiveFeed`).

접근성 (NFR-4): 탭은 키보드 화살표 내비게이션, 실시간 갱신 영역은 `aria-live`.
i18n (NFR-5): 모든 신규 문자열 ko/en 리소스 파일 (`web/src/i18n/`).

## 7. 테스트 전략

기존 테스트 인프라 재사용: Vitest + fast-check (`docs/decisions.md` ADR-003),
기존 `server/test/engines/rules.test.ts`, `property.test.ts`, `fakes.ts` 패턴.

### 7.1 단위 테스트
- **규칙 DSL**: 우선순위 정렬(내림차순 + id tie-break), `emit_trigger` 체이닝,
  깊이 상한 3 초과 시 중단, 사이클 `(ruleId, trigger)` 중복 시 억제,
  `limits` 초과 시 suppression (`RuleUsageState` 주입), 다중 효과 멱등 키
  인덱스 고유성 (§3.5.4), 기존 조건/효과 시맨틱스 회귀 (rules.test.ts 확장).
- **하이브리드 집계** (순수 함수, `test/engines/hybrid.test.ts` 신규):
  전략별 수식 (sum/weighted/carry_forward/replacement), `percent_of_max`
  정규화, qualifier cutoff 경계 (동점 포함), 빈 페이즈/스킵된 페이즈.

### 7.2 속성 테스트 (fast-check, 기존 `property.test.ts` 확장)
- **규칙 결정성**: 임의 (rules, trigger) → 같은 출력/멱등 키 (재평가 동일).
- **단조성/리플레이** (ADR-004, `docs/03-data-model.md:271-276`): 임의 원장
  시퀀스 폴드 → 점수 역행은 DECAY_APPLY/ADMIN_ADJUSTMENT/RULE_EFFECT(음수)로만;
  리플레이 동일성 (같은 원장 → 같은 폴드).
- **집계 불변식**: weighted 전략에서 최종 = Σ(s_i×w_i)/100; replacement에서
  최종 = 마지막 페이즈 점수; carry_forward 누적 ≥ 각 페이즈 점수.
- **스냅샷 불변성**: 페이즈 종료 후 규칙 변경 → 스냅샷 값 불변 (FR-H6).

### 7.3 통합/E2E (M4 게이트 증거 — 헌장 §5)
- **하이브리드 플로우 E2E** (신규 `test/hybrid-flow.test.ts`): 이벤트 생성
  (modes: ['hybrid'], 페이즈 2개: jeopardy→koth) → 페이즈1 시작(규칙
  `phase_started` 발동 검증) → 플래그 제출(점수 반영) → 페이즈1 종료
  (스냅샷 불변 + qualifier 진출자 검증) → 페이즈2 자동/수동 시작 → 제출 →
  최종 통합 리더보드 = 집계 수식 검증 → 공지 생성 검증 (FR-H3).
- 규칙 E2E: 시뮬레이터 API가 영속화하지 않음 확인, 규칙 효과의 원장 기록
  (FR-CU3, source='rule').
- 스케줄러: `scheduledStartAt` 도달 시 자동 전이 (가짜 시간 주입).

## 8. 구현 태스크 분할 (executor dispatch 가능)

각 태스크: 파일 소유권 + 완료 기준(인수 기준). 의존 순서대로 병렬 배치 가능.

| # | 태스크 | 파일 (소유권) | 인수 기준 |
|---|---|---|---|
| T1 | 공유 타입 + Zod 스키마 확장 | `shared/src/types.ts` (신규: Phase* 타입, ScoringRule.priority/limits, RuleEffect.emit_trigger, EventConfig.hybrid, Phase/Snapshot 엔티티, DTO) | 기존 테스트 통과; 신규 타입이 `satisfies` Zod 스키마와 일치; 하위 호환(기존 필드 불변) |
| T2 | DB 스키마 + 마이그레이션 | `server/src/db/schema.ts`, `server/src/db/migrations/*` (신규) | `phases`/`phase_snapshots` 테이블 + `phase_status` enum 생성 마이그레이션; 인덱스 3종 (§4.1); 마이그레이션 왕복(up/down) 성공 |
| T3 | 규칙 엔진 확장 | `server/src/engines/rules.ts`, `server/src/engines/types.ts` (신규: RuleUsageState, SuppressedRule) | 단위 테스트 (§7.1): 우선순위/emit_trigger/깊이3/사이클억제/limits/다중효과 키; 기존 rules.test.ts 회귀 0 |
| T4 | 하이브리드 집계 순수 모듈 | `server/src/engines/hybrid.ts` (신규), `server/test/engines/hybrid.test.ts` (신규) | 전략 4종+정규화+cutoff 단위 테스트; fast-check 집계 불변식 (§7.2) 통과 |
| T5 | 페이즈 API + 스케줄러 워커 | `server/src/api/phases.ts` (신규), `server/src/workers/phase-scheduler.ts` (신규), `server/src/app.ts` (라우트 등록), `server/src/workers/index.ts` (등록) | §5.1 엔드포인트 4종 동작 (검증/권한/멱등 409); 자동 전이 + 공지 생성 + 감사 로그 + phase_started 트리거 발동; 통합 테스트 (§7.3 스케줄러 부분) |
| T6 | 규칙 시뮬레이터 API | `server/src/api/rules.ts` (신규) 또는 `server/src/api/events.ts` 확장 | §5.2 simulate 엔드포인트; 영속화 없음 검증; 응답에 suppressed 포함 |
| T7 | 트리거 배선 + 페이즈 리더보드 | `server/src/workers/healthcheck.ts`, `server/src/engines/koth.ts` (트리거 발동 지점), `server/src/realtime/leaderboard.ts`, `server/src/realtime/ws.ts` | service_check_ok/fail, hill_captured/released 트리거가 원장에 RULE_EFFECT 기록; 페이즈 리더보드 WS 메시지 (phaseId); 기존 실시간 테스트 회귀 0 |
| T8 | Web UI | `web/src/components/PhaseEditor.tsx`, `RulesEditor.tsx` (신규), `web/src/pages/AdminPage.tsx`, `LeaderboardPage.tsx` (확장), `web/src/api/*Client.ts` (신규), `web/src/i18n/ko.ts`/`en.ts` | 페이즈 에디터 저장→PUT 반영; 규칙 시뮬레이터 실행→결과 패널; 페이즈 탭 리더보드; 키보드 내비게이션(NFR-4); ko/en 문자열 리소스화(NFR-5); 컴포넌트 테스트 |
| T9 | E2E 게이트 증거 | `server/test/hybrid-flow.test.ts` (신규), `server/test/engines/property.test.ts` (확장), 부속 스크립트 | 하이브리드 E2E 시나리오 (§7.3) 전체 통과; 속성 테스트 4종 통과; 게이트 증거(테스트 실행 출력) 수집 — 헌장 §5 "증거 없는 완료 금지" |

병렬 가능성: T1 완료 후 T2/T3/T4 병렬 → T5(T2,T4 의존), T6(T3 의존), T7(T3 의존),
T8(T1+API 형태 확정 후), T9(전체 완료 후).

## 9. 리스크 / 미해결 질문

1. **멱등 키 형식 변경** (§3.5.4): 출시 전이라 수용 가능하나, 이미 운영 중인
   데이터가 있다면 리플레이 키 충돌 가능. → ADR-004 변경 이력으로 기록,
   출시 전 완료 전제.
2. **스냅샷 산출 근거 이원화** (시간 창 vs subject.phaseId): 두 근거가 어긋나면
   불변성이 흔들림. → M4는 시간 창을 진실 원천으로 고정, 스탬핑은 보강 데이터로만.
   운영 데이터 축적 후 스탬핑 단일화 재검토 (M5 후보).
3. **limits 상태 소스** (Redis 카운터 vs 원장 집계): Redis 유실 시 카운트 초기화
   → 한계 우회 가능. → 원장 집계를 진실 원천으로, Redis는 캐시로만 사용 (§3.5.3).
   성능: 페이즈당 규칙 발동이 드물어 원장 집계 비용 감수 가능 — 부하 테스트로 검증.
4. **병렬 트랙의 집계 의미** (FR-H1): 같은 order 병렬 페이즈의 집계 수식이
   M4 문서화 범위 밖 세부 모호. → M4는 "병렬 페이즈 점수는 sum으로 합산"을
   기본 정의박고, 가중치 병렬 조합은 운영자 검증 후 결정 (미해결 질문).
5. **정규화의 phaseMax 결정**: 관측 최대 사용 시 대회 중반 규칙 변경으로
   최대값이 바뀌면 정규화 점수가 요동 가능. → 스냅샷에 phaseMax를 기록해
   사후 재현 가능하게 (이미 §4.1 설계에 포함). 규칙 변경 시점 기준 재계산은
   FR-H6 불변 원칙상 하지 않음.
6. **시간 기반 트리거 `time_elapsed`**: 주기 발동 규칙(예: 30분마다 보너스)은
   워커 주기 의존. → M4는 스케줄러 루프(기본 60초)에서 발동, 정확도는 분 단위.

## 10. 참고 (인용 코드 위치)

- `docs/01-charter.md:75` — M4 완료 게이트 (규칙 DSL 테스트 + 하이브리드 E2E)
- `docs/02-spec.md:74-78` — FR-H1..H4; `:217-221` — FR-H5/H6
- `docs/02-spec.md:92-99` — FR-CU1..CU4; `:224-227` — FR-CU5/CU6
- `docs/03-data-model.md:30` — events.scoring_rules JSONB; `:149` — PHASE_BONUS;
  `:209-218` — score_snapshots (최신-유일)
- `docs/decisions.md:55-66` — ADR-004 (이벤트 소싱 채점)
- `shared/src/types.ts:32` — CompetitionMode에 'hybrid'; `:58-71` — 원장 타입;
  `:208-244` — 규칙 DSL; `:659-679` — DEFAULT_EVENT_CONFIG; `:735-789` — Zod 검증 패턴
- `server/src/engines/rules.ts:157-159` — 다중 효과 키 결함; `:183` — 멱등 키 형식;
  `:250-277` — evaluateRules
- `server/src/engines/types.ts:16-23` — ScoringEngine 계약; `:68-74` — RuleTriggerContext
- `server/src/api/submissions.ts:227-253` — 트리거 배선 + 단일 원장 append 패턴
- `server/src/db/schema.ts:129-149` — events 테이블; `:359-379` — score_snapshots
- `server/src/app.ts:186-191` — 라우트 등록 관례
