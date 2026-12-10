# FlagStorm 문제 제작자 가이드 (Challenge Creator Guide)

> 버전: 1.2.0 · 2026-12-11 · 대상: 문제 제작자 (author 역할 이상)
> 근거: `docs/02-spec.md` §3 (FR-J/A/K/C/T/CU), `shared/src/types.ts`, `server/src/api/challenges.ts`
> 변경: 1.2.0 — 코드 정합 재검증: 정규화 실제 구현(trim/caseInsensitive),
> 미구현 필드(백로그) 표시, 언락 게이트 구현 상태, 일괄 가져오기 엔드포인트/컬럼.
> 관련 문서: [관리자/운영자 가이드](admin-guide.md) · [운영 가이드](operations.md)

이 문서는 FlagStorm에서 CTF 문제를 제작·등록하는 전체 과정을 다룬다:
문제 모델, 플래그 3종, 힌트/감쇠/언락 설정, 모드별 저작 예제, 일괄 가져오기.

---

## 1. 문제 데이터 모델

문제는 **이벤트(대회) 스코프**다 — 각 문제는 소속 이벤트 안에서만 의미를 가진다.
REST API 기본 경로는 `/api/events/{slug}/challenges`이고, 스키마는 Zod로 검증된다
(`server/src/api/challenges.ts`).

| 필드 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `slug` | string | 예 | 문제 식별자. `^[a-z0-9-]{1,60}$` |
| `title` | string | 예 | 표시 제목 (1–200자) |
| `description` | string | 예 | 문제 설명 (1–50,000자, 마크다운 권장) |
| `category` | string | 예 | 카테고리 (최대 50자). 예: `web`, `pwn`, `crypto`, `rev`, `forensics`, `misc`, `osint`, `network` — 자유 문자열, 무제한 |
| `points` | 정수 | 예 | 기본 배점 (>0). 기본 100 단위 관행 |
| `status` | enum | 아니오 | `draft` \| `published` \| `hidden` \| `archived` (기본 `draft`) |
| `sortOrder` | 정수 | 아니오 | 목록 정렬 순서 |
| `config` | object | 아니오 | 채점 설정 (`ChallengeConfig` — §3~§6) |
| `bundle` | object | 아니오 | 파일/서비스 번들 (`ServiceBundle` — §7) |

작성 시 `config`를 생략하면 합리적 기본값이 적용된다
(`withChallengeConfigDefaults` — static 플래그 `FLAGSTORM{changeme}`, 빈 힌트,
`immediate` 언락). 이벤트 수준 기본값과의 병합은 부분적: 퍼스트 블러드 보너스는
문제별 → 이벤트 `jeopardy.firstBloodBonus` 순으로 폴백되지만, 감쇠는 문제별
`config.decay`만 읽는다 (이벤트 `decayDefault` 폴백은 백로그).

### 1.1 상태 라이프사이클

```
draft ──게시──▶ published ──숨김──▶ hidden ──보관──▶ archived
  │                 │                                    ▲
  └─────────────────┴────────────────────────────────────┘
```

| 상태 | 참가자 가시성 | 사용 시점 |
|---|---|---|
| `draft` | 노출 안 됨 | 작성 중. 미리보기로 확인 가능 |
| `published` | 문제 목록에 노출 | 대회에 공개할 준비 완료 |
| `hidden` | 목록에서 제외 (기존 제출은 유지) | 임시 내림 — 문제 수정/교체 중 |
| `archived` | 목록에서 제외, 기록 보존 | 대회 종료 후 보관 |

상태 전이는 `PATCH /api/events/{slug}/challenges/{challengeSlug}`의 `status`
필드로 수행한다. 모든 변경은 감사 로그(`challenge.created` / `challenge.updated` 등)에
기록된다.

## 2. 플래그 검증 (FR-J2, FR-J14)

`config.flag` (`FlagConfig`) 3종:

| 타입 | 검증 방식 | 사용 사례 |
|---|---|---|
| `static` | 문자열 등가 (정규화 후 비교) | 대부분의 문제 |
| `regex` | 유한 엔진 정규식 매칭 (ReDoS 방지: 패턴 최대 길이 200) | 형식이 고정된 플래그 (`FLAG{[a-z0-9]{16}}` 등) |
| `dynamic_hmac` | 팀별 플래그 `HMAC(secret, teamSlug:challengeSlug)` — 이벤트 시크릿(`FLAGSTORM_EVENT_FLAG_SECRET`)으로 서명 | 플래그 유출/공유 방지, 팀별 고유 플래그 필요 시 |

```json
{
  "flag": { "type": "static", "value": "FLAG{n0rmal1zed_c0mpar1son}" },
  "flag": { "type": "regex", "pattern": "FLAG\\{[a-z0-9]{16}\\}" },
  "flag": { "type": "dynamic_hmac", "dynamicSecretRef": "event-2026" }
}
```

정규화 규칙 (검증 전 적용 — `normalizeFlag`):
- 이벤트 설정 `jeopardy.flagNormalization`의 `trim`(공백 제거) /
  `caseInsensitive`(대소문자 무시) 옵션. 기대 플래그와 제출 플래그에
  동일하게 적용 후 비교 (`normalize(normalize(x)) === normalize(x)` 멱등).
- 원본과 정규화 형태를 분리 저장: 검증은 정규화 형태, 제출 원문(`submissions.payload`)은
  원본 보존.

백로그 (미구현 — `docs/decisions.md`): NFC 유니스트 정규화 기본 적용,
멀티 플래그(집합 멤버십 검증), 이벤트 프리픽스 정책
(`prefix: 'event'|'challenge'|'none'`) — FR-J14.

제출은 `POST /api/events/{slug}/challenges/{challengeSlug}/submit`이며
(team, challenge)당 성공 채점은 1회(멱등) — 중복 제출은 추가 점수를 주지 않는다.
팀당 분당 제출 수 상한은 이벤트 설정 `rateLimits.submissionsPerMinPerTeam` (기본 60,
초과 시 429).

## 3. 힌트 (FR-J3, FR-J10)

`config.hints` 배열. 각 힌트:

| 필드 | 설명 |
|---|---|
| `id` | 힌트 식별자 (문제 내 고유) |
| `text` | 힌트 본문 |
| `cost` | 구매 시 차감 점수 (문제 배점에서 차감) |
| `revealAt` | 공개 시점 — `{type: 'time', at: ISO}` 또는 `{type: 'manual'}` (미지정 시 항상 구매 가능) |

- 힌트 구매: `POST /api/events/{slug}/challenges/{challengeSlug}/hints/{hintId}/buy`
  — 차감은 원장 `HINT_COST` 이벤트(음수 delta)로 기록된다.
- 힌트는 **구매 후 문제를 안 풀어도 비용이 차감된다** (기본 환불 없음).
- `revealAt` 게이트: `time` 타입 힌트는 공개 시각 이전 구매 불가(409),
  `manual` 타입은 항상 구매 가능(구매 자체가 공개 메커니즘).
- 힌트 비용은 힌트별 `cost` 필드가 결정한다. 이벤트 설정 `jeopardy.hintDefaultCost`는
  스키마에 존재하나(기본 0) 구매 경로에서 자동 적용되지는 않는다.
- 백로그 (미구현 — `docs/decisions.md`): 이벤트별 `hintRefundPolicy: 'none'|'full'`
  환불 정책 (FR-J10).

```json
{
  "hints": [
    { "id": "h1", "text": "응답 헤더를 잘 보세요.", "cost": 20 },
    { "id": "h2", "text": "서블릿 필터 체인에서 우회 지점을 찾으세요.", "cost": 50,
      "revealAt": { "type": "time", "at": "2026-12-20T11:00:00Z" } }
  ]
}
```

## 4. 점수·감쇠 설정 (FR-J4, FR-J5, FR-J13)

| 설정 | 위치 | 설명 |
|---|---|---|
| 기본 배점 | `points` | 문제 배점 |
| 퍼스트 블러드 | `config.firstBloodBonus` 또는 이벤트 `jeopardy.firstBloodBonus` | 첫 풀이 보너스 (문제별 오버라이드 가능, 원장 `FIRST_BLOOD`) |
| 슬로블러드 | 이벤트 `jeopardy.secondBloodBonus` | 2등 풀이 보너스 (옵션, 원장 `SECOND_BLOOD`) |
| 점수 감쇠 | `config.decay` (문제별) | 시간 기반 감쇠 (linear/step). 이벤트 `jeopardy.decayDefault`는 스키마에 존재하나 엔진이 읽지 않음 (폴백은 백로그) — 문제별 설정 필수 |

백로그 (미구현 — `docs/decisions.md`): 풀이 수 기반 감쇠
`decayModel: 'time'|'solve'|'none'`, `points = max(floor, base − decay × solves)`
(FR-J13).

감쇠 설정 (`DecayConfig`) 3종:

```json
{ "decay": { "type": "none" } }
{ "decay": { "type": "linear", "params": { "pointsPerHour": 10 } } }
{ "decay": { "type": "step",   "params": { "stepPoints": 20, "intervalMin": 30 } } }
```

- 문제별 `config.decay`가 감쇠 설정의 단일 진실 원천이다 (이벤트
  `decayDefault` 폴백은 백로그 — §4 표 참조).
- 풀이 시점 점수는 원장 `FLAG_SOLVED` 행의 `points_delta`에 보존되어(FR-J11)
  점수 변화의 원인 추적이 가능하다. 소급 재계산 엔진은 백로그.
- 동점 처리 체인 (구현 기준): 총점 → 제출 수(많을수록 우선) → 최초 달성
  시간(빠를수록 우선) → 퍼스트 블러드 수 → teamId (FR-G3,
  `engines/hybrid.ts` `compareFRG3`). 동점 팀은 경쟁 순위("1224")를 공유한다.

## 5. 공개 게이트 (FR-J6)

`config.unlock` (`UnlockConfig`) 4종 — **스키마에 정의되며 저장은 되나,
게이트 판정(비공개 문제 필터링/제출 차단)은 미구현 (백로그)**. 현재 모든
`published` 문제는 게이트 타입과 무관하게 즉시 노출·제출 가능하다.

| 타입 | 의미 (목표 동작) |
|---|---|
| `immediate` | 즉시 전체 공개 (기본) |
| `time` | 지정 시각까지 비공개 — `{ "type": "time", "params": { "at": "2026-12-20T10:00:00Z" } }` |
| `category` | 선행 카테고리 문제 N개 풀이 시 공개 — `params: { categoryId, requiresSolved }` |
| `sequential` | 이전 문제(순서상 앞선 문제) 풀이 시 공개 |

## 6. 팀전·개인전

이벤트 설정 `teamPlay: 'team' | 'individual' | 'both'` (FR-J7).
문제 제작자는 모드와 무관하게 동일한 `ChallengeConfig`를 사용한다 —
개인전 이벤트에서는 팀 점수와 독립 집계된다.

## 7. 서비스 번들 (FR-C1 연계)

`bundle` (`ServiceBundle`) — 문제 첨부 파일과 실행 서비스 정의:

```json
{
  "files": [
    { "path": "dist/chall.tar.gz", "content": "<base64>", "sizeBytes": 1048576 }
  ],
  "service": {
    "image": "flagstorm/chall-web:1.0",
    "command": "./start.sh",
    "ports": [{ "internal": 8080, "protocol": "http" }],
    "healthcheck": { "type": "http", "path": "/", "expectStatus": 200 },
    "resources": { "cpu": "512", "memoryMb": 256, "diskMb": 128 }
  }
}
```

- `files[].content`는 인라인(base64) 또는 `contentRef`(저장소 참조 키) 중 하나.
- `service`가 있으면 팀별 인스턴스(A&D/레인지)에서 이 스펙으로 프로비저닝된다 —
  프로바이더는 기본 Docker (`RunnerProvider` 추상화).
- 리소스 쿼터는 컨테이너에 강제 적용되며, 디스크(`diskMb`)는 스토리지 드라이버에
  따라 best-effort(advisory)다.

## 8. 모드별 저작 예제

### 8.1 Jeopardy — 정적 플래그 웹 문제

가장 흔한 형태. 배점 300, 힌트 2개, 선형 감쇠:

```json
{
  "slug": "hidden-admin",
  "title": "Hidden Admin",
  "description": "숨겨진 관리자 패널을 찾아 플래그를 얻으세요.",
  "category": "web",
  "points": 300,
  "status": "published",
  "config": {
    "flag": { "type": "static", "value": "FLAG{h1dd3n_adm1n_p4nel}" },
    "hints": [
      { "id": "h1", "text": "User-Agent를 바꿔 보세요.", "cost": 30 },
      { "id": "h2", "text": "응답 코드가 아니라 헤더를 보세요.", "cost": 60 }
    ],
    "firstBloodBonus": 100,
    "decay": { "type": "linear", "params": { "pointsPerHour": 15 } }
  }
}
```

### 8.2 Attack & Defense — 팀별 서비스 + 공격 증거

A&D에서는 이벤트 설정이 채점의 중심이다 (`events.config.attackDefense`):

```json
{
  "attackDefense": {
    "checkIntervalSec": 30,
    "defenseRatePerSec": 1,
    "attackWeight": 60,
    "defenseWeight": 40,
    "downtimePenaltyPerMin": 2,
    "restartPolicy": "limited",
    "maxRestarts": 5,
    "instanceTtl": { "idleStopMin": 30, "destroyHr": 4 },
    "basePointsPerAttack": 100,
    "attackEvidenceRegex": "^FLAG\\{[a-z0-9]+\\}$"
  }
}
```

- 팀은 `POST /api/events/{slug}/services`로 자체 서비스(이름/프로토콜/포트/헬스체크)를
  등록·운영한다. 헬스 성공 시 초당 방어 점수가 누적된다 (`defenseRatePerSec` × 가중치).
- 헬스 판정은 K-of-N 연속 규칙(기본 2-of-3)으로 플래키를 대응한다 (FR-A10).
- 공격 제출은 `POST /api/events/{slug}/services/{id}/attacks` —
  (공격팀, 대상팀, 대상서비스) 튜플로 귀속 기록되며 즉시 채점된다 (FR-A3/A4).
  `attackEvidenceRegex`가 있으면 payload가 정규식 매칭해야 채점되고,
  미지정시면 검증 없이 자동 승인된다. 수동 승인/분쟁 큐(FR-A12)는 백로그.
- 백로그 (미구현 — `docs/decisions.md`): 자사 서비스 플래그 제출 정책
  `ownServiceFlagPolicy: 'reject' | 'half_points'` (FR-A11).
- 문제 제작자 관점에서는 A&D용 "문제"는 공격 target이 되는 서비스 번들(§7) +
  공격 증거 검증 규칙(`attackEvidenceRegex`)의 조합으로 이해하면 된다.

### 8.3 King of the Hill — 언덕

언덕은 이벤트 설정 `koth` + hill CRUD로 정의한다:

```json
{
  "koth": {
    "holdRatePerSec": 2,
    "captureToken": { "enabled": true, "ttlSec": 600, "bonus": 50 },
    "rotation": { "enabled": true, "intervalMin": 45 },
    "autoReleaseGraceMin": 10
  }
}
```

- `POST /api/events/{slug}/hills` — 언덕 생성 (이름, 소유권 조건, 동시 소유자 수 기본 1).
- 소유 조건 2종 (FR-K1): `service_healthy` (참조 서비스의 소유 팀이 캡처) /
  `flag_submit` (캡처 요청 시 플래그 제출 — 조건이 참조하는 문제의 플래그).
  커스텀 소유 조건은 백로그.
- 홀딩 점수: 소유 팀에 초당 점수 누적 (`holdRatePerSec`, FR-K2).
- 캡처 토큰: TTL 내 유지 시 보너스, 만료 시 소유권 이전 가능 (FR-K3). 토큰은
  발급 팀에 바인딩 — 타 팀 토큰 사용 거부 (FR-K7).
- 언덕 로테이션: 시간 기반 언덕 교체 (FR-K4). 홀더 AFK 시 유예 후 자동 해제 (FR-K8).
- 문제 제작자 관점: KoTH "문제"는 언덕의 소유 조건을 채우는 미션 —
  예: "헬스체크를 통과하는King 파일 서비스 + 플래그 제출 캡처" 조합.

### 8.4 Cyber Range — 템플릿 + 목표

레인지 문제는 **템플릿**으로 저작한다 (`POST /api/events/{slug}/range/templates`):

```json
{
  "slug": "three-tier",
  "name": "3-Tier Web Range",
  "topology": [
    { "name": "frontend", "image": "nginx:alpine", "ports": [{ "internal": 80, "protocol": "http" }],
      "healthcheck": { "type": "http", "path": "/", "expectStatus": 200 },
      "resources": { "cpu": "256", "memoryMb": 128 } },
    { "name": "backend", "image": "flagstorm/backend:1.0",
      "resources": { "cpu": "512", "memoryMb": 256 } },
    { "name": "db", "image": "postgres:16-alpine",
      "resources": { "cpu": "512", "memoryMb": 512 } }
  ],
  "quotas": { "cpu": "1024", "memoryMb": 1024, "diskMb": 512 },
  "objectives": [
    { "id": "obj-web", "title": "웹 계층 접근", "points": 100, "check": { "type": "health" } },
    { "id": "obj-db",  "title": "DB에서 플래그 회수", "points": 200, "check": { "type": "flag" } },
    { "id": "obj-ha",  "title": "고가구성 구성", "points": 150, "check": { "type": "manual" } }
  ]
}
```

- 목표 판정 3종: `flag` (플래그 제출) / `health` (헬스체크 통과) / `manual` (운영자 확인).
- 템플릿은 **버전 관리**된다 — 업데이트 시 실행 중 환경은 예전 버전을 유지하고,
  `reset_latest` 액션으로 현재 템플릿 재해결 (FR-C1).
- 팀 환경 라이프사이클: `start` / `stop` / `reset` / `reset_latest` / `snapshot` / `destroy`
  (`POST /api/range/environments/{id}/actions`), 모든 조치가 감사 로그에 기록 (FR-C2).
- 옵션 채점: 목표 점수 + 업틱 보너스 + 쿼터 페널티가 원장에 기록된다
  (`events.config.cyberRange.scoring`, cyber_range 모드 포함 시 기본 활성).

### 8.5 Training — 학습 경로

Training 문제는 경쟁 이벤트와 동일하게 저작하되, **학습 경로**에 편입된다
(`POST /api/events/{slug}/training/paths`):

```json
{
  "slug": "web-foundations",
  "name": "Web 기초",
  "description": "웹 Exploit 입문 경로",
  "difficulty": "beginner",
  "challenges": [
    { "challengeId": "<uuid>", "order": 1,
      "solutionReveal": { "type": "after_solve" } },
    { "challengeId": "<uuid>", "order": 2,
      "solutionReveal": { "type": "after_attempts", "threshold": 5 } }
  ],
  "xpPolicy": { "solveXp": 300, "revealXp": 150 }
}
```

- 난이도 5단: `beginner` / `intermediate` / `advanced` / `expert` / `master` (FR-T5).
- 정답 공개 정책: `after_solve` / `after_attempts`(시도 횟수) / `time` / `manual` (FR-T3).
- XP는 감쇠 없이 단조 증가 — 힌트 비용이 XP를 감소시키지 않는다 (FR-T5).
  레벨은 총 XP에서 파생 (Beginner→Master 5레벨).
- 배지: `xp_milestone` / `path_completed` / `challenge_category` / `streak` / `manual`
  기준 정의 (`GET /api/training/badges`로 카탈로그 확인).
- 연습 시도는 경쟁 리더보드와 완전 격리된다 (FR-T2) — 순위 압박 없는 자기 페이스 진행.
- 대회 문제를 Training용으로 쓸 때는 **경쟁 이벤트를 training 이벤트로 복제**하는
  워크플로를 사용한다 (자동 복사 메커니즘 없음).

## 9. 일괄 가져오기 (CSV / JSON)

다수의 문제를 한 번에 등록할 때 사용한다. 가져오기는 **멱등**이다 —
같은 `slug`의 문제가 이미 있으면 갱신(업서트), 신규면 생성. 중복 등록되지 않는다.

- API: `POST /api/events/{slug}/challenges/import` (본문
  `{ "challenges": [...] }`, 최대 500문서/호출). 감사 기록 `challenges.imported`.
- 관리 콘솔(`AdminPage`의 BulkChallengeImport)에서 CSV/JSON 파일로 가져오기를
  제공한다 — **CSV 파싱은 클라이언트에서 수행** 후 JSON으로 변환해 동일 API를
  호출한다.

### CSV 형식 (클라이언트 파싱)

헤더 행 필수. 큰따옴표 필드(쉼표/따옴표 포함, `""` 이스케이프) 지원.
매핑되는 컬럼:

```csv
slug,title,description,category,points,status
sqli-101,SQL Injection 101,기본 SQLi Exploration을 찾아보세요,web,100,published
xss-stored,Stored XSS,저장형 XSS로 관리자 플래그를 확보,web,200,draft
```

| 컬럼 | 대응 필드 |
|---|---|
| `slug` | §1 `slug` |
| `title` / `description` / `category` | §1 동일명 필드 |
| `points` | §1 `points` (숫자) |
| `status` | §1 `status` (유효 enum 값만 수용) |

그 외 컬럼은 무시된다 — 플래그/힌트/감쇠 등 부가 설정이 필요한 문제는
JSON 형식(`config` 포함)으로 가져온다.

### JSON 형식

배열 각 원소는 §1의 문제 필드 + `config`를 그대로 받는다
(`{challenges: [...]}` 래핑 또는 배열 모두 허용 — 클라이언트가 정규화):

```json
[
  { "slug": "crypto-1", "title": "Caesar", "description": "...", "category": "crypto",
    "points": 100, "status": "published",
    "config": { "flag": { "type": "static", "value": "FLAG{caesar}" } } },
  { "slug": "crypto-2", "title": "Vigenere", "description": "...", "category": "crypto",
    "points": 200, "status": "draft",
    "config": { "flag": { "type": "regex", "pattern": "FLAG\\{[A-Z]{12}\\}" },
                "decay": { "type": "step", "params": { "stepPoints": 10, "intervalMin": 60 } } } }
]
```

가져오기 결과는 `{ imported, skipped, upserted }`로 반환된다 —
`imported`: 신규 생성 수, `upserted`: `[{slug, action: 'created'|'updated'}]`,
`skipped`: 검증 실패 항목 수. 실패한 항목은 나머지 등록을 막지 않는다
(부분 성공 — 재호출로 수렴). 단일 트랜잭션이므로 쓰기 단계 실패 시 전체 롤백.

## 10. API 요약

| 메서드 | 경로 | 권한 | 설명 |
|---|---|---|---|
| GET | `/api/events/{slug}/challenges` | 공개 읽기 | 목록 (참가자에게는 `published`만; 작성자는 전체 상태 + `solveCount`/`myStatus`) |
| POST | `/api/events/{slug}/challenges` | 이벤트 작성자 | 문제 생성 (§1 스키마) |
| GET | `/api/events/{slug}/challenges/{challengeSlug}` | 공개 읽기 | 상세 |
| PATCH | `/api/events/{slug}/challenges/{challengeSlug}` | 이벤트 작성자 | 부분 갱신 (제목/배점/상태/config/bundle) |
| DELETE | `/api/events/{slug}/challenges/{challengeSlug}` | 이벤트 작성자 | 소프트 삭제 (`status='archived'`, 감사 기록) |
| POST | `/api/events/{slug}/challenges/{challengeSlug}/submit` | 팀 멤버 | 플래그 제출 (멱등, 레이트 리밋) |
| POST | `/api/events/{slug}/challenges/{challengeSlug}/hints/{hintId}/buy` | 팀 멤버 | 힌트 구매 (점수 차감) |
| POST | `/api/events/{slug}/challenges/import` | author/organizer/admin | JSON 일괄 가져오기 (멱등 업서트, §9) |

"이벤트 작성자" = organizer / admin / 이벤트 생성자 (`assertEventWriter`).
CSV는 클라이언트에서 JSON으로 변환 후 `import` API로 전송된다 (§9).

## 11. 게시 전 체크리스트

- [ ] `slug`가 `^[a-z0-9-]{1,60}$` 를 만족하는가?
- [ ] 플래그 타입을 골랐고, `dynamic_hmac`이면 이벤트 시크릿이 설정되어 있는가?
- [ ] `points` > 0이고, 힌트 비용의 합이 배점을 넘지 않는가?
- [ ] 감쇠 설정이 이벤트 기본값(`decayDefault`)과 충돌하지 않는가?
- [ ] 공개 게이트(`unlock`)가 의도한 타입인지, 시간 게이트면 ISO 시각이 UTC인가?
- [ ] 번들 파일이 업로드되었고, `service`가 있으면 헬스체크가 통과하는가?
- [ ] `draft` 상태로 미리보기 확인 후 `published`로 전환했는가?
- [ ] 문제별 풀이 시점 점수 스냅샷이 보존됨을 확인했는가 (FR-J11 — 소급 재계산 감사)?