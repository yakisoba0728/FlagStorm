# FlagStorm 관리자·운영자 가이드 (Admin / Organizer Guide)

> 버전: 1.2.0 · 2026-12-11 · 대상: 대회 운영자 (organizer / admin 역할)
> 근거: `docs/02-spec.md` §3.4/§3.7/§4.2 (FR-H/CU/O), `shared/src/types.ts`, `server/src/api/`
> 변경: 1.2.0 — 코드 정합 재검증: 역할 게이트 실제 규칙, 이벤트 전이 권한,
> 미구현 설정 필드(백로그) 표시, 페이즈 검증 규칙, 운영 도구 엔드포인트 경로.
> 관련 문서: [문제 제작자 가이드](challenge-creator-guide.md) · [운영 가이드](operations.md)

이 문서는 CTF 대회를 개설하고 운영하는 전체 과정을 다룬다:
이벤트 라이프사이클, 모드·채점 설정, 팀/문제 관리, 커스텀 채점 규칙, 하이브리드
페이즈 오케스트레이션, 운영자 도구, 대회 중 모니터링.

---

## 1. 역할 (FR-U2)

역할은 사용자 계정의 **전역 속성**이다 (`users.role`). 이벤트 쓰기 권한은
역할 + 이벤트 소유 관계로 판정한다 (`assertEventWriter`):

| 역할 | 권한 |
|---|---|
| `player` | 문제 풀이, 플래그 제출, 힌트 구매, 팀 생성/참여 |
| `author` | + 수동 점수 조정. 문제 작성/수정은 **자신이 생성한 이벤트**에서만 (아래 게이트) |
| `organizer` | + 이벤트 생성, 모든 이벤트의 쓰기 (문제/공지/페이즈/레인지/규칙/백업/점수 조정) |
| `admin` | + 사용자 역할 관리 (`GET/PATCH /api/admin/users`), 모든 이벤트 관리 |

이벤트 스코프 쓰기의 실제 게이트 (`assertEventWriter`): **organizer 또는
admin 역할, 또는 이벤트 생성자** (`events.created_by`). 이벤트-역할 배정
테이블은 없으며, `author` 역할 단독으로는 타인의 이벤트에 문제를 작성할
수 없다. 역할 변경은 관리 콘솔(`AdminPage`, UserRoleManager)에서 수행하며
감사 로그(`user.role_changed`)에 기록된다.

## 2. 이벤트 개설

### 2.1 생성

`POST /api/events` — 주요 필드 (`shared/src/types.ts`의 `Event`):

| 필드 | 설명 |
|---|---|
| `slug` | 이벤트 식별자 (URL·API 경로에 사용) |
| `name` / `description` | 표시 이름 / 설명 |
| `modes` | `CompetitionMode[]` — `jeopardy` \| `attack_defense` \| `koth` \| `hybrid` \| `cyber_range` \| `training` (복수 선택 가능) |
| `config` | 모드별 설정 오버레이 (§3) |
| `scoringRules` | 커스텀 채점 규칙 (§6) |
| `defaultLocale` | `ko` \| `en` (NFR-5) |
| `eventDomain` | 팀 서브도메인 와일드카드 기준 도메인 (`{team}.{eventDomain}`, FR-A8/FR-C4) |
| `startsAt` / `endsAt` | 대회 일정 (ISO, UTC 저장) |

생성 시 상태는 `draft`다. `hybrid` 모드를 포함하면 §7의 페이즈 목록으로
오케스트레이션한다 (`PUT /phases`는 페이즈 1개 이상을 요구한다 — 생성 시점
강제는 없으며, 페이즈 없이 hybrid 이벤트는 페이즈 미구성 상태로 남는다).

### 2.2 상태 라이프사이클 (FR-O1)

```
draft ──▶ published ──▶ live ──▶ scoring ──▶ finished ──▶ archived
  │           │                       │                      ▲
  │           └──────▶ draft          └────▶ finished ───────┘
  └──────────────────────────────────────────────▶ archived
```

허용 전이 (`EVENT_STATUS_TRANSITIONS`):

| 현재 | 전이 가능 |
|---|---|
| `draft` | `published`, `archived` |
| `published` | `live`, `draft`, `archived` |
| `live` | `scoring`, `finished` |
| `scoring` | `finished` |
| `finished` | `archived` |
| `archived` | (종단) |

- 전이는 이벤트 쓰기 권한(organizer/admin/이벤트 생성자)에서 수행하며,
  모든 전이는 감사 로그(`event.status_change`)에 기록된다. 동일 상태 전이는
  no-op(감사 기록 없음).
- `live`/`scoring` 전이 시 리더보드 원장 복원 + 스냅샷 스케줄러가 시작된다
  (ADR-004 내구성). 레인지 인스턴스는 `finished` 전이 시 자동 정지되지
  않는다 — 명시적 `stop` 액션 또는 아이들 TTL 회수(FR-A7/FR-C2)로 정지한다.
- 상태 전이 API: `PATCH /api/events/{slug}/status` (본문 `{status}`).

### 2.3 공지 (FR-O2)

`POST /api/events/{slug}/announcements` — 이벤트별 공지 생성.
참가자에게 WebSocket 실시간 + 목록으로 전달된다. 페이즈 전환 공지(§7.4)는
자동 생성되지만, 수동 공지(일정 변경, 힌트 공개 등)는 운영자가 발행한다.

## 3. 모드별 채점 설정

`events.config` (`EventConfig`)의 공통 + 모드별 섹션:

```ts
{
  teamPlay: 'team' | 'individual' | 'both',   // FR-J7
  jeopardy?: { ... },                          // §3.1
  attackDefense?: { ... },                     // §3.2
  koth?: { ... },                              // §3.3
  hybrid?: { ... },                            // §7
  cyberRange?: { ... },                        // §3.4
  training?: { ... },                          // §3.5
  rateLimits: { submissionsPerMinPerTeam }     // 기본 60 (FR-J9)
}
```

### 3.1 Jeopardy (`jeopardy`)

| 필드 | 기본 | 설명 |
|---|---|---|
| `flagNormalization` | `{trim: true, caseInsensitive: true}` | 플래그 정규화 (trim/caseInsensitive) |
| `firstBloodBonus` / `secondBloodBonus` | 없음 | 퍼스트/슬로블러드 보너스 (FR-J4) |
| `hintDefaultCost` | 문제별 | 힌트 기본 차감 점수 (스키마 필드 — 구매 경로는 힌트별 `cost` 사용) |
| `decayDefault` | `{type:'none'}` | 문제별 감쇠 기본값 (FR-J5) — **저장은 되나 엔진 미소비**: 감쇠는 문제별 `config.decay`만 읽음 (이벤트 기본값 폴백은 백로그) |

백로그 (미구현 — `docs/decisions.md`): `decayModel: 'time'|'solve'|'none'`
풀이 수 기반 동적 점수 (FR-J13), `hintRefundPolicy: 'none'|'full'` 힌트
환불 정책 (FR-J10).

### 3.2 Attack & Defense (`attackDefense`)

| 필드 | 기본 | 설명 |
|---|---|---|
| `checkIntervalSec` | 30 | 헬스체크 주기 (FR-A2) |
| `defenseRatePerSec` | 1 | 헬스 성공 시 초당 방어 점수 |
| `attackWeight` / `defenseWeight` | — | 공격/방어 점수 가중치 (FR-A9) |
| `downtimePenaltyPerMin` | 없음 | 다운타임 페널티 (FR-A5) |
| `restartPolicy` / `maxRestarts` | `unlimited` | 재시작 규칙 (FR-A6) |
| `instanceTtl` | `{idleStopMin:30, destroyHr:4}` | 인스턴스 라이프사이클 (FR-A7) |
| `basePointsPerAttack` | 100 | 공격 기본 배점 |
| `attackEvidenceRegex` | 없음 | 공격 증거 자동 검증 (FR-A3). 미지정 시 검증 없이 즉시 채점(자동 승인). 잘못된 정규식은 설정 시점 400, 제출 시점 fail-closed |
| `rateLimits` | 라우트 기본값 | `attacksPerMinPerTeam` / `restartsPerMinPerTeam` 팀당 분당 레이트 리밋 |

헬스 판정은 K-of-N 연속 규칙(기본 2-of-3)으로 플래키를 대응한다 (FR-A10).

백로그 (미구현 — `docs/decisions.md`): `ownServiceFlagPolicy: 'reject'|'half_points'`
자사 서비스 플래그 정책 (FR-A11), SLA 기반 방어 점수 옵션 (FR-A14), 수동
승인/분쟁 큐 (FR-A12 — 현재 공격은 정규식 검증 또는 무검증 자동 승인).

### 3.3 King of the Hill (`koth`)

| 필드 | 기본 | 설명 |
|---|---|---|
| `holdRatePerSec` | — | 언덕당 초당 홀딩 점수 (FR-K2) |
| `captureToken.enabled/ttlSec/bonus` | off | TTL 캡처 토큰 (FR-K3) |
| `rotation.enabled/intervalMin` | off | 언덕 로테이션 (FR-K4) |
| `autoReleaseGraceMin` | 10 | AFK 홀더 자동 해제 유예 (FR-K8) |
| `rateLimits.capturesPerMinPerTeam` | 라우트 기본값 | 캡처 팀당 분당 레이트 리밋 |

언덕 정의는 `POST /api/events/{slug}/hills` (소유 조건: `service_healthy`
서비스 헬스 / `flag_submit` 플래그 제출, 동시 소유자 수 `maxOwners` 기본 1 —
FR-K1).

백로그 (미구현 — `docs/decisions.md`): `scoringModel: 'hold'|'token'|'quality'|'hybrid'`
품질 티어 점수 (FR-K11), `maxOwners > 1` 멀티소유자 (현 스키마는 선점
단일 소유자로 동작).

### 3.4 Cyber Range (`cyberRange`)

| 필드 | 기본 | 설명 |
|---|---|---|
| `instanceTtl` | `{idleStopMin:60, destroyHr:12}` | 아이들 자동 정지/폐기 (FR-C2) |
| `maxConcurrentEnvironments` | 1 | 팀당 동시 환경 (FR-C3) |
| `quotas` | `{cpu, memoryMb, diskMb}` | 노드별 기본 쿼터 (FR-C3) |
| `overrunPolicy` | `restart` | 초과 시 정책: `restart` \| `destroy` \| `notify` (FR-C3) |
| `scoring` | `{enabled: true, uptimeBonusPerHour: 10, quotaPenaltyPoints: 5}` | 옵션 채점 (목표 점수/업틱 보너스/쿼터 페널티) — 기본 활성 |

템플릿 저작은 문제 제작자 가이드 §8.4 참조.

### 3.5 Training (`training`)

| 필드 | 기본 | 설명 |
|---|---|---|
| `paths` | `[]` | 학습 경로 배열 (FR-T3) |
| `hintPolicy` | `free` | `free` \| `cost_xp` |
| `xpCurve` | 기본 커브 | 레벨 임계값 오버라이드 (FR-T5) |
| `excludeFromAggregate` | true | 크로스 이벤트 집계 제외 (FR-T5 격리) |

경로 저작은 문제 제작자 가이드 §8.5 참조.

## 4. 팀 관리

| 메서드 | 경로 | 설명 |
|---|---|---|
| POST | `/api/events/{slug}/teams` | 팀 생성 (슬러그 자동 생성, 8자 join code 발급 — FR-U3) |
| POST | `/api/events/{slug}/teams/join` | join code로 참여 |
| GET | `/api/events/{slug}/teams` | 팀 목록 |
| GET | `/api/events/{slug}/teams/{teamId}/members` | 멤버 목록 |

- 팀 생성자는 자동으로 `captain`이 되고, join code로 합류한 멤버는
  `member`다 (FR-U3). 초대 자동 위임 옵션은 미구현 (백로그).
- 팀별 인스턴스는 지연 생성된다 — A&D는 서비스 등록 시(`ensureInstance`,
  FR-A7), 레인지 환경은 생성 요청 시. 아이들 TTL로 자동 정지/폐기
  (`TtlReclaimWorker`) — 운영자는 인스턴스 수/상태를 대시보드(§8)와 레인지
  환경 뷰에서 관찰한다.
- 대규모 이벤트(1,000팀 목표)에서는 join code 배부(공지/QR) 후 참가자가
  자력으로 가입하는 흐름을 권장한다.

## 5. 문제 관리

문제 CRUD·플래그·힌트·감쇠·번들·일괄 가져오기는
[문제 제작자 가이드](challenge-creator-guide.md) 참조. 운영자 관점에서 핵심:

- 문제는 이벤트 스코프 — 대회별로 독립적으로 작성·가져온다.
- 대량 문제 등록은 CSV/JSON 일괄 가져오기(멱등 업서트)로 처리한다.
- 문제별 풀이 수/풀이율은 운영 대시보드(§8)와 문제 목록의 `solveCount`로
  확인한다 (FR-J12 — 현재 구현은 목록 쿼리당 서브쿼리 집계, 캐싱은 백로그).

## 6. 커스텀 채점 규칙 (FR-CU1..CU6)

선언적 JSON 규칙 오버레이로 모드별 네이티브 채점 위에 사용자 정의 점수 로직을
얹는다. 모든 규칙 효과는 채점 원장(`ScoringEvent`, `source='rule'`)에 기록되어
리플레이/감사 가능하다 (FR-CU3, ADR-004).

### 6.1 규칙 구조

```ts
ScoringRule = {
  id, name, enabled,
  trigger: RuleTrigger,        // 발동 조건
  conditions: RuleCondition[], // AND 조합 (빈 배열 = 조건 없음)
  effects: RuleEffect[],       // 효과
  version,                     // 변경 시 스냅샷 (FR-CU2)
  priority?,                   // 평가 우선순위 (기본 0, 높을수록 먼저 — FR-CU5)
  limits?                      // 발동 한계 (FR-CU6)
}
```

**트리거 8종** (`RuleTrigger`):

| 트리거 | 발동 시점 |
|---|---|
| `flag_submitted` | 플래그 제출 시 |
| `service_check_ok` / `service_check_fail` | 헬스체크 성공/실패 시 (A&D/레인지) |
| `hill_captured` / `hill_released` | 언덕 캡처/해제 시 (KoTH) |
| `phase_started` | 페이즈 시작 시 (하이브리드) |
| `time_elapsed` | 스케줄 워커 주기(기본 60초) 경과 시각 |
| `manual` | 규칙 시뮬레이터/관리자 액션 |

**조건 7종** (`RuleCondition`, AND 조합):

| 조건 | 연산자 |
|---|---|
| `category` | `eq` / `in` |
| `points` | `gte` / `lte` / `eq` |
| `tag` | `eq` |
| `team` | `eq` (팀 슬러그) |
| `timeWindow` | `within` (이벤트 시작 기준 분) |
| `count` | `gte` (동일 트리거 누적 횟수) |

**효과 6종** (`RuleEffect`):

| 효과 | 의미 | 원장 기록 |
|---|---|---|
| `add_points` | 고정 점수 추가 (음수 = 페널티) | `RULE_EFFECT` 이벤트 |
| `multiply` | 배율 (`applyTo: 'submission' | 'team_total'`, delta = floor(base × (factor−1))) | `RULE_EFFECT` 이벤트 |
| `set_bonus` | 이름 붙은 보너스 부여 (`subject.bonus`) | `RULE_EFFECT` 이벤트 |
| `decay_apply` | 감쇠 설정 적용 (선언적 — 감쇠는 네이티브 엔진이 풀이 시점 적용) | 이벤트 없음 |
| `notify` | `feed` / `announcement` 알림 | 이벤트 없음 (알림만) |
| `emit_trigger` | 새 트리거 컨텍스트로 평가기 재진입 (연쇄 규칙 — FR-CU5) | 재진입 효과만 기록 |

**한계** (`RuleLimits`, FR-CU6): `maxActivationsPerTrigger` (트리거 종류×팀당
최대 발동), `maxPointsPerHour` (직전 1시간 롤링 윈도우 양수 효과 합 상한).
초과 시 효과 적용 생략 + `suppressed`로 기록 (시뮬레이터가 표시).

`emit_trigger` 연쇄는 재진입 깊이 상한 3(FR-CU5)과 `(ruleId, trigger)` 사이클
감지로 무한 루프를 방지한다. 우선순위는 내림차순, 동률이면 rule id 오름차순의
결정적 tie-break — 리플레이 결정성이 보존된다.

### 6.2 규칙 예시

"500점 이상 문제 풀이 시 10% 보너스":

```json
{
  "id": "high-value-bonus",
  "name": "고배점 문제 보너스",
  "enabled": true,
  "trigger": "flag_submitted",
  "conditions": [{ "field": "points", "op": "gte", "value": 500 }],
  "effects": [{ "type": "multiply", "factor": 1.1, "applyTo": "submission" }],
  "version": 1,
  "priority": 10
}
```

"첫 60분간 카테고리당 1회 +50 조기 풀이 보너스":

```json
{
  "id": "early-bird",
  "name": "조기 풀이 보너스",
  "enabled": true,
  "trigger": "flag_submitted",
  "conditions": [
    { "field": "timeWindow", "op": "within", "value": { "startMin": 0, "endMin": 60 } }
  ],
  "effects": [{ "type": "add_points", "points": 50 }],
  "version": 1,
  "limits": { "maxActivationsPerTrigger": 1, "maxPointsPerHour": 500 }
}
```

### 6.3 규칙 관리 API

| 메서드 | 경로 | 설명 |
|---|---|---|
| PATCH | `/api/events/{slug}` | `scoringRules` 교체 (전체 Zod 검증 후 저장. 버전 추적: 규칙별 `version` 필드 + 원장 `subject.ruleVersion`) |
| POST | `/api/events/{slug}/rules/simulate` | **규칙 시뮬레이터** (FR-CU4) |

시뮬레이터: `{rules?, trigger, subject, context?}` — 순수 평가라 영속화되지
않고, 예상 원장 이벤트·알림·억제(`suppressed`) 목록을 반환한다. `rules` 생략
시 이벤트의 현재 규칙으로 평가한다. 관리 콘솔의 규칙 에디터에서 트리거 선택 →
샘플 subject 자동 채움 → 실행으로 사용한다.

## 7. 하이브리드 페이즈 오케스트레이션 (FR-H1..H6)

하이브리드는 네이티브 모드가 아니라 **페이즈 오케스트레이터**다 — 각 페이즈가
`jeopardy` / `attack_defense` / `koth` 중 하나를 바인딩하고, 집계기가 페이즈
결과를 크로스 모드 총점으로 환산한다.

### 7.1 페이즈 정의

`PUT /api/events/{slug}/phases` — 페이즈 목록 교체. **draft/published
상태에서만** 가능 (live 이후는 409 — 런타임 상태가 있는 페이즈는 삭제
교체 불가, 페이로드에 포함하거나 complete/skip 먼저 수행).
각 페이즈: `slug`, `name`, `mode`, `order` (같은 order = 병렬 트랙, FR-H1),
`scheduledStartAt/EndAt`, `config`:

```json
{
  "scoring": { "strategy": "weighted", "weight": 40, "normalize": "none" },
  "qualifier": { "advanceTopN": 10 },
  "track": "main",
  "startBonus": 50
}
```

검증: 페이즈 1개 이상 (`min(1)`), 페이즈 내 `slug` 중복 없음(400),
`order` 정수 1–100 (중복 허용 — 같은 값은 병렬 트랙), `mode`는 3종
열거형(jeopardy/attack_defense/koth), `weight` 정수 1–1000, `advanceTopN`
정수 ≥1, `advancePercent` 정수 1–100.

### 7.2 페이즈 전이 (FR-H3)

`POST /api/events/{slug}/phases/{phaseId}/transition` —
본문 `{action: 'start' | 'complete' | 'skip'}`. 멱등(현재 상태에서 전이
허용 시에만 200, 중복 호출 409).

- `scheduledStartAt` 도달 시 스케줄러가 자동 전이 (기본 60초 루프).
- 전이 시 부수효과: 감사 로그(`phase.transition`), 공지 자동 생성(FR-H3),
  `phase_started` 트리거 발동(§6 — 규칙이 페이즈 시작에 반응 가능).
- 페이즈 종료 시 불변 스냅샷 기록(FR-H6) — 이후 규칙 변경의 소급 영향 없음.

### 7.3 크로스 모드 집계 (FR-H2, FR-H5)

전략 4종 (`events.config.hybrid.aggregateStrategy` 또는 페이즈별 오버라이드):

| 전략 | 최종 점수 | 용도 |
|---|---|---|
| `sum` | Σ phaseTotal × weight (기본 1) | 동일 가중 페이즈 합산 |
| `weighted` | Σ phaseTotal × weight / 100 (floor) | 예선 40% + 본선 60% |
| `carry_forward` | 페이즈 경계 누적 이월, 런타임 단조 누적 | 장시간 다단계 대회 |
| `replacement` | 마지막 완료 페이즈 점수만 | 본선만 최종인 이벤트 |

정규화 `normalize: 'percent_of_max'` — 페이즈별 관측 최대 팀 점수로 나누어
스케일 차이를 보정 (A&D vs Jeopardy 혼용 시). `phaseMax`는 스냅샷에 기록되어
사후 재현 가능.

진출 판정(qualifier): 페이즈 종료 시 순위표에서 `advanceTopN` /
`advancePercent` / `minPoints` 조건(AND 조합) 통과 팀을 `advanced: true`로
기록한다. **판정은 기록용이다** — 미달 팀이 다음 페이즈에서 제외시키는
로직은 없으며(전원 참여, `advanced` 플래그로 순위만 반영), 진출 팀 강제
거르는 운영자 수동 관리(백로그: 자동 진출/탈락 오케스트레이션).

`autoAdvance: true`(기본)면 페이즈 완료 시 다음 페이즈가 자동 시작된다.

### 7.4 페이즈 리더보드·스냅샷 (FR-H4, FR-H6)

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/api/events/{slug}/phases` | 페이즈 목록 (status 포함, 공개 읽기) |
| GET | `/api/events/{slug}/phases/{phaseId}/snapshots` | 불변 페이즈 결과 |
| GET | `/api/events/{slug}/phases/{phaseId}/leaderboard` | 페이즈별 리더보드 |
| GET | `/api/events/{slug}/leaderboard` | 이벤트 통합 리더보드 (공개 읽기) |

페이즈 스냅샷 내용: 팀별 `total`, `breakdown`(모드별 분해), `rank`, `advanced`,
`phaseMax`, `takenAt`. WebSocket 리더보드 메시지에도 `phaseId`가 실려
페이즈 점수 갱신을 실시간 전달한다.

## 8. 운영자 도구

관리 콘솔(`AdminPage`)과 운영 API가 제공하며, 모든 조치는 감사 로그에 남는다.

| 도구 | API | 설명 |
|---|---|---|
| 수동 점수 조정 | `POST /api/events/{slug}/admin/adjust-score` | 팀 점수 보정(가감) — `ADMIN_ADJUSTMENT` 원장 이벤트로 기록. 사유 필수(`reason` 3–500자), 멱등(같은 사유/클라이언트 키 재시도 시 원장 dedup), 소급 재계산과 분리되어 감사 가능 |
| 감사 로그 쿼리 | `GET /api/events/{slug}/audit` | FR-O4 — action/actor/기간 필터 + 페이지네이션. 역할 게이팅 |
| 백업 스냅샷 | `POST /api/events/{slug}/backup` | FR-O5 원클릭 — 이벤트 데이터(FR-P3 export 확장)를 `backup_snapshots` 행으로 저장 |
| 스냅샷 목록 | `GET /api/events/{slug}/backups` | 저장된 복구 지점 목록 (최신순) |
| 복구 | `POST /api/events/{slug}/restore` | 본문 `{snapshotId}`. 멱등 재수입 (자연 키 upsert: event/challenge/team slug — 중복 없음) |
| 통계 대시보드 | `GET /api/events/{slug/stats}` (AdminPage 위젯 StatsDashboard) | FR-O3 (구현분) — 시간당 제출 강도, 문제별 시도/풀이/풀이율, 카테고리 분포(문제 수 + 독립 풀이 팀 수). 수동 새로고침 |
| 역할 관리 | `GET /api/admin/users` · `PATCH /api/admin/users/:userId` | 사용자 목록 + 글로벌 역할 승격 (player/author(writer 별칭)/organizer/admin). 감사 로그 `user.role_changed` |
| 이벤트 export/import | `GET /api/events/{slug}/export` · `POST /api/events/{slug}/import` | FR-P3 — 전체 이벤트 JSON (스키마 버전 명시). import는 멱등 upsert |

수동 점수 조정은 채점 원장(ADR-004) 위에 올라가는 보정 이벤트이므로
리플레이 시에도 동일하게 재현된다. 조정 사유는 원장 `subject`에 보존된다.

## 9. 대회 중 모니터링

진행 중 대회 운영 체크리스트:

1. **제출 강도/풀이율** — 운영 대시보드 위젯(제출 강도 차트, 문제별 풀이율,
   카테고리 분포)과 문제 목록의 `solveCount`로 관찰한다 (FR-O3). 이상 징후
   자동 감지(제출 폭주 알림)는 미구현 — 강도 차트 육안 모니터링.
2. **리더보드 무결성** — 점수 역행/음수 이상 시 원장 재폴드로 복구
   (`operations.md` §9 트러블슈팅). 점수 원장은 불변이므로 안전하다.
3. **공지** — 일정 변경·힌트 공개·페이즈 전환은 공지(FR-O2)로 실시간 전달.
4. **인스턴스/레인지 상태** — A&D·레인지 인스턴스 수와 TTL 회수를 대시보드에서
   확인. 쿼터 초과 이벤트는 `overrunPolicy`에 따라 자동 처리된다.
5. **메트릭** — `/metrics` Prometheus 엔드포인트로 서버 헬스 관찰
   (`operations.md` §6).
6. **백업 지점** — 이벤트 시작/종료 시점 수동 백업 스냅샷 권장 (FR-O5).

## 10. 워크스루: 1,000팀 하이브리드 대회 운영

예선 Jeopardy(40%) + 본선 A&D(60%), 상위 10팀 진출 시나리오:

1. **개설**: `POST /api/events` — `modes: ['hybrid']`, `defaultLocale: 'ko'`,
   `eventDomain: ctf.example.com`, 일정 설정. 상태 `draft`.
2. **설정**: `PATCH /api/events/{slug}` — `config.hybrid: {aggregateStrategy:
   'weighted', autoAdvance: true}`, 모드별 config(§3.2 A&D 등), 규칙(§6) 등록.
3. **페이즈**: `PUT /api/events/{slug}/phases` — 예선(jeopardy, weight 40,
   `advanceTopN: 10`) + 본선(attack_defense, weight 60).
4. **문제**: CSV 일괄 가져오기로 예선 문제 50개 등록 → 미리보기 → `published`.
5. **공개**: `PATCH status → published` (참가자 열람 가능) → 참가자 팀 가입
   (join code 배부).
6. **개막**: `PATCH status → live`. 예선 페이즈 자동/수동 시작
   (`phase_started` 트리거로 시작 보너스 규칙 발동 확인).
7. **진행 모니터링**: 대시보드에서 제출 강도·풀이율·이상 징후 관찰, 필요 시
   공지 발행, 수동 점수 조정(사유 기록).
8. **예선 종료**: 페이즈 `complete` — 스냅샷 불변 기록, qualifier 진출자
   10팀 확인 (`/phases/{id}/snapshots`).
9. **본선 시작**: 자동 전이(`autoAdvance`) 또는 수동 `start`. 본선 A&D 서비스
   상태·공격/방어 점수 모니터링.
10. **종료**: `PATCH status → scoring` (채점 확정) → `finished`
    (채점 워커 중단 — 드립트 방지) → 최종 통합 리더보드 = 집계 수식 검증 →
    결과 공지 → `archived`. 실행 중 레인지 환경은 필요 시 `stop` 액션으로
    정지한다.

각 단계의 전이·조치는 감사 로그(`GET /api/events/{slug}/audit`)로 사후
검증할 수 있다.

## 11. 참고

- 문제 저작 상세: [문제 제작자 가이드](challenge-creator-guide.md)
- 설치/백업/복구/스케일아웃/관측성: [운영 가이드](operations.md)
- 기능 요구사항 원문: [제품 명세](02-spec.md) §3.4(FR-H)·§3.7(FR-CU)·§4.2(FR-O)
- 채점 아키텍처 의사결정: [ADR](decisions.md) ADR-004 (이벤트 소싱 원장)