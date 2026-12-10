# M1 아키텍처/기능 검토 — FlagStorm

> 검토자: architect (독립 리뷰) · 일자: 2026-12-10 · 범위: M1 (코어: 인증, 팀, 이벤트, Jeopardy, 실시간 리더보드)
> 근거 문서: docs/01-charter.md, docs/02-spec.md, docs/03-data-model.md, docs/decisions.md (ADR-001..004), shared/src/types.ts
> 검토 방법: 전 소스 파일 정독 + 서버/웹/공유 테스트 suites 실제 실행 + DB/마이그레이션 상태 직접 검증

## VERDICT: REQUEST_CHANGES

채점 코어(원장/엔진/속성 테스트)는 M1 게이트를 통과할 만큼 견고하다. 그러나 M1의 사용자
측면(웹 화면 ↔ 서버 계약, WS 실시간 경로)에서 실행 시 깨지는 통합 결함이 3건(critical) 있고,
M1 완료 게이트 요구증거(브라우저 E2E, 부하 테스트 수치)가 부재하다. 아래 critical 3건 +
major 중 테스트 인프라/리더보드 내구성 항목을 해소하면 APPROVE로 전환 가능하다.

---

## 1. 커버리지 매트릭스 (FR → 상태 → 근거)

### Jeopardy (M1 코어)
| FR | 상태 | 근거 (file:line) |
|---|---|---|
| FR-J1 카테고리/배점 | ✅ 구현 | server/src/db/schema.ts:189-213 (challenges), api/challenges.ts:203-240 |
| FR-J2 플래그 3종+ReDoS 가드 | ✅ 구현 | engines/jeopardy.ts validateFlag (static/regex/dynamic_hmac), hasReDoSRisk; 속성테스트 P5 (test/engines/property.test.ts:184-224) |
| FR-J3 힌트(비용/공개시점) | ⚠️ 부분 | 구매 엔드포인트 api/submissions.ts:385-478, HINT_COST 원장 이벤트. 단 revealAt(time/manual) 미반영 — 힌트는 항상 공개/구매 가능 |
| FR-J4 퍼스트/슬로블러드 | ✅ 구현 | engines/jeopardy.ts computeSolveEvents (FIRST_BLOOD `fb:`, SECOND_BLOOD `sb:` 키 dedup) |
| FR-J5 점수 감쇠 | ✅ 구현 | engines/jeopardy.ts computeDecayedPoints (linear/step, 10% 하한) |
| FR-J6 공개 게이트(unlock) | ⚠️ 부분 | config 스키마만 존재(immediate/time/category/sequential). 목록·제출 경로에서 unlock Enforcement 전무 — api/challenges.ts:243-273, api/submissions.ts submitFlag 어디에도 unlock 검사 없음 |
| FR-J7 팀전/개인전 | ⚠️ 부분 | EventConfig.teamPlay 저장만 됨. 개인전 집계 미구현 — 제출은 항상 팀 멤버십 필수 (api/submissions.ts:346-352) |
| FR-J8 (팀,문제)당 성공 1회 | ✅ 구현 | 부분 유니크 인덱스 schema.ts:241-243 + 마이그레이션 SQL, 앱 계층 23505 처리 api/submissions.ts:256-264 |
| FR-J9 레이트리밋 429+감사 | ✅ 구현 | api/submissions.ts:354-370 (Redis INCR+TTL, Retry-After, auditLog) |
| FR-J12 solveCount | ⚠️ 부분 | 요청당 서브쿼리 집계(캐시 없음) api/challenges.ts:228; myStatus 구현됨 |
| FR-J13 풀이수 기반 동적 점수 | ⏸️ 지연(문서화) | spec §8: "M1.5 후속" 명시 |
| FR-J14 NFC 정규화/멀티플래그/프리픽스 | ❌ 미구현 | normalizeFlag는 trim/case만 (engines/jeopardy.ts:25-33) |

### Attack & Defense (M2 — 엔진은 Stream E에서 구현, API/배선은 예정)
| FR | 상태 | 근거 |
|---|---|---|
| FR-A2 헬스체크 기반 방어점수 | ✅ 엔진 / ⏸️ 미배선 | engines/attackdefense.ts computeDefenseTickEvents; workers/healthcheck.ts — 단 index.ts가 createWorkers를 호출하지 않음(미배선, M2 스코프) |
| FR-A3 공격 채점 | ✅ 엔진 | engines/attackdefense.ts computeAttackPointEvents |
| FR-A4 공격 귀속 | ✅ 엔진 | subject에 targetServiceId/targetTeamId 기록 (attackdefense.ts:308-315) |
| FR-A5 다운타임 페널티 | ✅ 엔진 | computeDefenseTickEvents + shouldApplyDowntimePenalty |
| FR-A10 K-of-N 플래키 | ✅ 엔진+워커 | evaluateHealthCheck (2-of-3), workers/healthcheck.ts defaultEvaluateHealth |
| FR-A11 자사 서비스 플래그 | ✅ 엔진 | evaluateOwnServiceFlag (reject/half_points) |
| FR-A13 레이트 조이너 | ✅ 엔진 | normalizeServiceCount |
| FR-A1/A6/A7/A8/A9/A12/A14 | ⏸️ M2 지연 | 서비스 API·인스턴스 API 미존재. 단 프로바이더 계층(FR-A7 라이프사이클)은 구현됨: providers/index.ts InstanceManager (lazy create/TTL/reset), providers/docker.ts (쿼터/cap_drop/readonly rootfs), providers/local.ts |

### King of the Hill (M3 — 엔진은 Stream E에서 구현)
| FR | 상태 | 근거 |
|---|---|---|
| FR-K1 캡처 조건 | ✅ 엔진 | engines/koth.ts evaluateCapture (service_healthy/flag_submit) |
| FR-K2 홀딩 점수 | ✅ 엔진 | computeHoldPointsEvents (60초 창 배칭, 노 드리프트) |
| FR-K3/K7 캡처 토큰 | ✅ 엔진 | computeCaptureTokenEvents + validateTokenOwnership |
| FR-K4 로테이션 | ✅ 엔진 | computeRotationEvents |
| FR-K8 자동 해제 | ✅ 엔진 | evaluateAutoRelease |
| FR-K9 킹 파일 | ✅ 엔진 | evaluateKingFileState + computeCorruptedIntervalEvents |
| FR-K5/K6 리더보드/관전 | ⏸️ M3 지연 | K6 관전: WatchPage는 존재하나 비인증 접근 불가(아래 Finding 3과 연동) |
| FR-K11 품질 티어 | ❌ 미구현 | spec §8: M3 보강 대상 |

### Hybrid / Cyber Range / Training / Custom
| FR | 상태 | 근거 |
|---|---|---|
| FR-H1..H6 (Hybrid) | ⏸️ M4 지연 | 페이즈 모델/스키마 없음. 원장에 PHASE_BONUS 타입만 예약 (shared/types.ts ScoringEventType) |
| FR-C1..C4 (Cyber Range) | ⚠️ 부분 | 프로바이더 계층만 (Instance 스키마 schema.ts:334-357, InstanceManager, docker/local 프로바이더). 레인지 API/템플릿/호스팅 라우팅 없음 — M5 지연 정당화됨 |
| FR-T1..T5 (Training) | ❌ 미구현 | 배지/XP/레벨/연습 시도 격리 코드 없음. CompetitionMode에 'training'만 존재 |
| FR-CU1 규칙 DSL | ✅ 구현 | shared/types.ts ScoringRule/Trigger/Condition/Effect, engines/rules.ts evaluateRules (AND 조건, 효과→RULE_EFFECT 원장) |
| FR-CU2 버전 관리 | ⚠️ 부분 | version 필드 존재, audit_log before/after로 추적. 규칙 변경 스냅샷 메커니즘 없음 |
| FR-CU3 원장 기록 | ✅ 구현 | 모든 규칙 효과 RULE_EFFECT로 원장 기록 (engines/rules.ts effectToDraft) |
| FR-CU4 시뮬레이터 | ❌ 미구현 | spec: M4+ 옵션 |
| FR-CU5 우선순위/재귀/사이클 | ❌ 미구현 | evaluateRules는 단일 패스 — priority 정렬, 재귀 깊이, 사이클 감지 없음 |
| FR-CU6 규칙 한계 | ❌ 미구현 | 발동 횟수/시간당 한계 없음 |

### 공통 (계정/운영/API/실시간)
| FR | 상태 | 근거 |
|---|---|---|
| FR-U1 이메일+비밀번호 | ✅ 구현 | api/auth.ts (argon2id, HMAC 서명 토큰, 쿠키+Bearer) |
| FR-U2 역할 | ⚠️ 부분 | 전역 역할+requireRole/assertEventWriter 구현. 이벤트 스코프 역할(이벤트별 권한 부여) 미구현 |
| FR-U3 팀 생성/조인 | ⚠️ 부분 | 자동 슬러그/8자 조인코드 구현 (api/teams.ts). "초대 자동 위임 옵션"(캡틴 위임) 미구현 — 조인자는 항상 'member' |
| FR-U4 OAuth 지점 | ❌ 미구현 | 확장 지점 인터페이스 없음 (스펙상 로드맵) |
| FR-O1 상태 머신 | ✅ 구현 | shared EVENT_STATUS_TRANSITIONS + PATCH /events/:slug/status (api/events.ts:384-422) + 감사 로그 |
| FR-O2 공지 | ✅ 구현 | api/announcements.ts + WS 실시간 발행 |
| FR-O3 운영 대시보드 | ❌ 미구현 | 통계 엔드포인트(제출 강도/풀이율/카테고리 분포) 없음. AdminPage는 상태/공지/문제 CRUD만 |
| FR-O4 감사 로그 | ⚠️ 부분 | 기록은 광범위(event/team/challenge/announcement/rate_limit/hint)하나 조회/필터 API 없음 |
| FR-O5 백업 | ❌ 미구현 | spec: M5 옵션 |
| FR-P1 OpenAPI | ❌ 미구현 | Zod 검증은 있으나 문서화 없음 |
| FR-P2 웹훅 | ❌ 미구현 | webhooks 테이블만 존재(schema.ts:419-434). 전송 로직/재시지 백오프 없음 |
| FR-P3 export/import | ⚠️ 부분 | export 구현(api/events.ts:424+, schemaVersion:1). 멱등 import 미구현 |
| FR-R1 WS 채널 | ✅ 구현 | realtime/ws.ts (leaderboard/feed/announcement/instance, rt:{slug}:{kind} 채널) |
| FR-R2 갭 충전 | ⚠️ 부분 | 피드 seq INCR + 재연결 시 최근 20건 재전송(redis-publisher.ts, ws.ts:450-480). 클라이언트 지정 lastSeq 기반 갭 충전 요청 없음 |
| FR-R3 SSE 폴백 | ❌ 미구현 | 리더보드 페이지 5초 REST 폴백이 사실상 대체주 (LeaderboardPage.tsx:28) |
| NFR-1 성능 | ❌ 미검증 | 부하 테스트 없음. 아래 Finding 5의 아키텍처 우려 참조 |
| NFR-2 채점 정확성 | ✅ 강함 | 원장 폴드 순수함수 + 멱등 append + foldAt 리플레이 + 속성테스트 P1/P3 (test/ledger/fold.property.test.ts, test/engines/property.test.ts) |
| NFR-3 격리 | ✅ 부분 | docker 프로바이더: cap_drop ALL, privileged=false, ReadonlyRootfs, CpuShares/Memory/MemorySwap (providers/docker.ts:329-342). 팀별 네트워크는 리버스 프록시 책임으로 문서화만 |
| NFR-4 접근성 | ✅ 양호 | skip link(Layout.tsx:42), 라벨/aria-invalid/aria-describedby(LoginPage 등), aria-live(LiveFeed.tsx:33, LeaderboardPage.tsx:94), 포커스 트랩 모달(Modal.tsx:83-85). 대비 검증은 미확인 |
| NFR-5 i18n | ✅ 양호 | ko/en 리소스 파일(web/src/i18n), 로케일 전환기. 단 이벤트 defaultLocale이 로케일 결정에 미반영 |
| NFR-6 보안 | ✅ 양호 | Zod 입력검증, 보안 헤더(app.ts:144-152), CORS 화이트리스트, 타이밍 안전 비교, 더미 해시(사용자 열거 완화, auth.ts:176-182) |
| NFR-7 관측성 | ⚠️ 부분 | pino JSON 로그 + /healthz /readyz(app.ts:155-169). Prometheus 메트릭 없음 |
| NFR-8 배포 | ✅ 구성 | deploy/docker-compose.yml (pg/redis/server/web/caddy + 헬스체크), Dockerfile 양쪽. 실제 `docker compose up` 검증은 이번 리뷰에서 미수행 |

---

## 2. Findings (심각도순)

### CRITICAL

**C-1. 웹↔서버 응답 형식 불일치 — 목록 엔드포인트 4종 + /auth/me (런타임 크래시)**
- 서버는 `{events:[...]}`, `{challenges:[...]}`, `{teams:[...]}`, `{announcements:[...]}`, `{user}` 형태 반환:
  - server/src/api/events.ts:244, api/challenges.ts:258-270, api/teams.ts:201, api/announcements.ts:76, api/auth.ts:282
- 웹 클라이언트는 이를 bare 배열/객체로 타입 선언하고 페이지가 직접 소비:
  - web/src/api/client.ts:123-125 (me → Promise<User>), 128-131 (listEvents → Promise<Event[]>), 148-150, 159-161, 195-197
  - web/src/pages/HomePage.tsx:108-113 (`events.map` — 서버 응답은 배열 아님 → TypeError)
  - web/src/pages/EventBoardPage.tsx:40-51, AdminPage.tsx:110,208 (`challenges.length/.map`, `announcementsQuery.data.length` 동일 패턴)
  - web/src/auth/AuthContext.tsx:31-35 — `setUser(u)`에 `{user:{...}}`가 들어가 displayName/locale undefined
- 웹 테스트는 fetch를 bare 배열로 목 처리(App.test.tsx:88 `jsonResponse(200, [EVENT])`)하여 이 불일치를 caught하지 못함 — 계약에 대해 동어반복적(tautological) 테스트.
- **수정**: 한쪽으로 통일 권장 — (a) 서버 목록 엔드포인트를 bare 배열로 변경(공유 타입에 ListResponse 래퍼 없음이 이를 시사), 또는 (b) 클라이언트에서 unwrap. 그리고 실제 서버를 때리는 최소 1개의 계약 테스트(서버 기동 후 fetch 주입) 또는 공유 OpenAPI/스키마 픽스처 추가.

**C-2. WS 제출 인가 결손 — 팀 신원 검증 없음**
- server/src/index.ts:135-155: WS onSubmit은 `auth.teamId ?? submission.meta?.teamId`로 팀을 정하고 "팀이 이벤트에 존재"만 검사. 세션 토큰에는 teamId 클레임이 없음(api/auth.ts signToken: sub/role/iat/exp만) → 사실상 항상 클라이언트 임의 `meta.teamId` 사용. 임의 인증 사용자가 다른 팀 이름으로 제출 가능.
- 대비: REST 경로는 멤버십 검사함(api/submissions.ts:346-352 findUserTeamsInEvent).
- **수정**: WS 경로에서도 `auth.userId` 기반 멤버십 resolving(findUserTeamsInEvent)을 강제하거나, 토큰에 teamId 클레임을 넣고 서버에서 멤버십 검증.

**C-3. WS 브라우저 인증 쿠키 이름 불일치 — 프로덕션에서 모든 WS 401**
- 서버 세션 쿠키: `flagstorm_session` (api/auth.ts:26,245,270)
- WS 게이트웨이가 찾는 쿠키: `token` (realtime/ws.ts:179) 또는 쿼리 `?token=`
- 웹 클라이언트는 쿼리 토큰을 붙이지 않음 (web/src/hooks/useEventSocket.ts:24-30 eventSocketUrl) → 브라우저 WS 핸드셰이크는 항상 401.
- **수정**: ws.ts extractToken이 SESSION_COOKIE(`flagstorm_session`)도 허용하도록 변경(권장 — 서버 측 1줄), 또는 클라이언트가 토큰을 쿼리에 첨부.

### MAJOR

**M-1. 리더보드 내구성/복구가 죽은 코드 (ADR-004 위반)**
- `snapshot()`과 `restoreFromLedger()`는 구현됨(realtime/leaderboard.ts:160-209)으나 **호출되는 곳이 아무 곳도 없음** — index.ts 부트스트랩이 두 메서드를 배선하지 않음(grep 확인).
- 결과: score_snapshots 테이블에 아무도 쓰지 않고, 서버/Redis 재시작 시 Redis 기반 리더보드 유실. ADR-004("리더보드는 Redis sorted set 증분 + Postgres 스냅샷")와 data-model §3.1(주기적 플러시 + 재시작 시 원장 리플레이 복원) 불일치.
- **수정**: 부트스트랩에서 이벤트별 `restoreFromLedger` 호출(기동 시) + 주기적 `snapshot`(인터벌 또는 원장 이벤트 N개당 1회) 배선.

**M-2. 제출당 리더보드 브로드캐스트가 O(이벤트×팀) — NFR-1 위험**
- api/submissions.ts:278-287: 영속된 채점 이벤트 **각각**에 대해 `applyScoringEvent` + `getLeaderboard` + `publishLeaderboard` 호출. 정답 1건에 FLAG_SOLVED+FIRST_BLOOD(+RULE_EFFECT)로 최대 3회 반복.
- `getLeaderboard`는 호출마다 2개 DB 쿼리 + 팀당 Redis HGETALL 최대 100회(realtime/leaderboard.ts:122-145, N+1). 피크 100제출/s에서 리더보드 읽기만 초당 ~900 Redis 명령 — p95<150ms 목표에 위협.
- **수정**: (a) 모든 이벤트 반영 후 브로드캐스트 1회로 축소, (b) HGETALL 파이프라이닝 또는 이벤트별 분해 해시를 ZRANGE와 함께 한 번에 조회, (c) 리더보드 상한(100) 외 팀은 ZREVRANK 기반 근사 항목으로 충분(현재 myTeam 경로에 있음).

**M-3. FR-J6 공개 게이트(unlock) enforcement 전무**
- unlock 설정(immediate/time/category/sequential)은 저장만 되고 목록 조회·제출 경로 어디서도 참조되지 않음(api/challenges.ts:243-282, api/submissions.ts submitFlag). 시간 게이트/순차 해금 문제가 설정과 무관하게 항상 노출·제출 가능.
- **수정**: 목록에서 unlock 조건으로 필터(또는 locked 플래그 반환) + submitFlag에서 unlock 검증(시간 게이트: now>=at, sequential: 이전 문제 solved 확인).

**M-4. 테스트 인프라 — 마이그레이션 bookkeeping/테이블 드리프트로 42P01 연쇄 실패**
- 관측: `drizzle.__drizzle_migrations`에 레코드 2건(구/신 마이그레이션 각각)이 있는데 public 스키마 테이블은 0개. drizzle migrator는 타임스탬프(`created_at < folderMillis`)만 비교하므로, 이 상태에서 이후 모든 실행이 마이그레이션을 skip → 42P01 "relation users does not exist" 연쇄 실패.
- 실측 결과: 전체 suite 4회 실행에서 실패가 제각각 이동(377pass/5fail → 385/2 → 50fail → 12fail), 반면 단일 파일 실행은 모두 green(challenges 9/9, submissions 10/10, events 13/13, auth 등). 원인은 (i) 복수 에이전트가 동일 컨테이너(flagstorm-a-pg:5433/flagstorm-a-redis:6380)를 공유, (ii) 리뷰 중 스키마 재생성(20:06:36 `drizzle-kit generate` 재실행), (iii) teardown이 컨테이너를 삭제해 다음 실행이 재사용/재생성 레이이스에 노출.
- 검증: 최신 DB에서 `migrate()`는 정상 동작(fresh DB에서 15개 테이블 생성 확인), 마이그레이션 SQL도 유효(수동 적용 성공). 즉 코드 결함이 아니라 **테스트 오케스트레이션 취약점**.
- **수정**: (a) globalSetup에서 migrate 후 기대 테이블 존재를 확인하고 없으면 재적용/per-run DB 사용, (b) 스트림별 컨테이너 격리(B/C는 이미 5434/5435 사용 — A도 전용 포트 고정), (c) 동시 실행 시 teardown 레이이스 방지(컨테이너 이름에 실행 단위 포함 또는 재사용 모드 유지).

**M-5. M1 완료 게이트 증거 부재 (헌장 §5)**
- 헌장 M1 게이트: "API 테스트 + 브라우저 E2E + 부하 테스트 수치". API 테스트는 존재·양호. 그러나 **Playwright/E2E 테스트 0건, k6/부하 테스트 0건, 부하 보고서 없음**(저장소 전체 검색으로 확인). NFR-1(1,000팀, 100제출/s, p95<150ms) 미검증.
- **수정**: M1 완료 선언 전 (a) 최소 1개의 브라우저 E2E(가입→이벤트→제출→리더보드), (b) k6 제출 부하 스크립트 + 결과 기록(.omc/ 또는 docs/).

**M-6. HealthCheckWorker 멱등성 키가 재시작에 안전하지 않음 (M2 통합 전 수정 권장)**
- workers/healthcheck.ts:307-317: 키 `hc:{instanceId}:{n}:{state}`의 `n`은 프로세스 메모리 카운터(workers/healthcheck.ts:207) — 재시작 시 0부터 다시 셀므로 이전 실행의 원장 행과 키 충돌 → DO NOTHING dedup이 정당한 새 전이 이벤트를 삼킴(점수 유실).
- 대비: 엔진의 `computeDefenseTickEvents`는 tickTs 기반 결정적 키(재시작 안전, engines/attackdefense.ts:174-197). 워커는 이 엔진 함수를 쓰지 않고 자체 채점 모델(상태 전이당 1 이벤트, 기본 up=1/down=-1)을 사용 — FR-A2의 "초당 점수율 × 주기 × 가중치" 모델과 다름.
- **수정**: 워커 초안 키를 tickTs 기반(`ad_def:{serviceId}:{tickTs}`)으로 바꾸고 computeDefenseTickEvents를 직접 사용하거나, 카운터를 원장 기반(최대 n+1)으로 결정화.

### MINOR

- **m-1**: `CompetitionMode`에 `'custom'` 누락 (shared/src/types.ts:32) — spec §3.7 Custom Modes와 불일치.
- **m-2**: 스키마-문서 미세부 일치: scoring_events/audit_log id가 `serial`이나 data-model §1.6/§1.12는 `bigserial`; users.email이 `citext` 대신 `text`(앱 계층 소문자 정규화로 실질 동등 — 수용 가능하나 문서 갱신 권장); teams.join_code 길이(8) 제약 없음.
- **m-3**: FR-U3 "초대 자동 위임 옵션" 미구현 — 조인 시 캡틴 승격 옵션 없음 (api/teams.ts:165-168은 항상 'member').
- **m-4**: FR-R2 갭 충전이 단방향(서버→클라이언트 최근 20건) — 클라이언트가 lastSeq를 보내 결손 구간을 요청하는 프로토콜 없음. FR-R3 SSE 폴백 없음(REST 폴링이 부분 대체).
- **m-5**: NFR-7 Prometheus 메트릭 없음(/metrics 엔드포인트 부재).
- **m-6**: FR-G3 동점 체인 미구현 — 리더보드는 총점→teamId 정렬(realtime/leaderboard.ts:62, helpers.ts:70-85). data-model §3.5의 "총점→최고 배점 문제 수→첫 정답 시각" 결정적 체인 미반영.
- **m-7**: 이벤트 `defaultLocale`이 웹 로케일 결정에 미반영(web/src/i18n/index.tsx:46-55는 user locale→localStorage→browser). NFR-5 "대회별 기본 로케일" 부분 충족.
- **m-8**: FR-O3 운영 통계 엔드포인트 없음(제출 강도/풀이율/카테고리 분포) — M1 범위에서 최소 "문제별 풀이 수"는 solveCount로 제공되나 대시보드.aggregate 부재.
- **m-9**: 웹훅(FR-P2) 테이블만 있고 전송 로직/재시지 백오프/시크릿 암호화 미구현 — 마일스톤 지연 표기 없음(spec에서 명시적 지연 아님).

---

## 3. 잘 된 점 (강점)

1. **채점 코어가 ADR-004를 충실히 실현**: 모든 점수 변화가 결정적 멱등성 키를 가진 원장 이벤트로 기록됨(엔진 3종 + 규칙 오버레이), 폴드는 순수 함수, `foldAt`으로 시점 리플레이 재현 가능. 속성 테스트(P1 폴드 불변식/독립 매핑 재계, P2 정규화 멱등, P3 규칙 결정성, P5 ReDoS 분사 안전)가 실제 불변식을 검증 — 동어반복적 테스트가 아님.
2. **의존성 주입 기반 앱 팩토리**(app.ts buildApp)로 가짜 엔진/리더보드/퍼블리셔와 통합 테스트 가능 — 테스트 26개 파일 중 대부분이 실제 DB/Redis 위 실제 라우트 검증.
3. **엔진의 순수 함수 분리**(engines/*.ts, DB/네트워크 의존 없음)가 모드 확장(M2 A&D, M3 KoTH)에 실제로 맞음 — ScoringEngine 계약(engines/types.ts) 위에 3엔진이 동일 형태로 존재.
4. **보안 디테일**: 타이밍 안전 비교, 로그인 열거 완화(더미 해시), 부분 유니크 인덱스로 FR-J8을 앱 경합과 무관하게 DB 수준 강제, 보안 헤더/CORS 화이트리스트.
5. **접근성/국제화 기초가 견고**: skip link, 포커스 트랩 모달, aria-live 리더보드/피드, ko/en 리소스 분리.
6. **배포 구성 완비**: compose에 헬스체크/의존성 조건/시크릿 필수화, Caddy+Dockerfile.

## 4. TRADE-OFFS

| 선택지 | 장점 | 단점 |
|---|---|---|
| 목록 응답을 bare 배열로 통일 (서버 변경) | 공유 타입의 기존 가정과 일치, 클라이언트 단순 | 이미 래퍼를 기대하는 코드(events.test 등) 수정 필요 |
| 클라이언트에서 unwrap (웹 변경) | 서버 테스트 보존 | 클라이언트 타입이 실제 응답과 다시 어긋날 위험(동일 버그 재발) — 계약 테스트 없으면 반복 가능 |
| 리더보드: 제출마다 브로드캐스트 (현재) | 구현 단순 | NFR-1에서 p95 위험 (Finding M-2) |
| 리더보드: 이벤트 일괄 반영 후 1회 브로드캐스트 | 부하 절반 이하, 일관된 스냅샷 | 잠깐의 stale 브로드캐스트 허용(수용 가능) |
| 테스트: 컨테이너 재사용 (현재) | 빠름 | 동시 실행 레이이스 (Finding M-4) |
| 테스트: per-run DB/컨테이너 | 결정적, 격리 | 실행당 기동 비용 ~수 초 |

## 5. REFERENCES (주요 근거 파일)

- server/src/api/events.ts:244,384-422 — 목록 래퍼 / 전용 status 라우트
- server/src/api/challenges.ts:243-282 — 목록(래퍼)·unlock 미반영
- server/src/api/submissions.ts:278-287,346-370 — 리더보드 브로드캐스트 루프, 멤버십/레이트리밋
- server/src/api/auth.ts:26,176-182,282 — 세션 쿠키명, 열거 완화, /me 래퍼
- server/src/realtime/ws.ts:167-189 — 토큰 추출(쿠키 'token'만 인식)
- server/src/realtime/leaderboard.ts:122-160,179-209 — N+1 HGETALL, snapshot/restore (미배선)
- server/src/index.ts:103-176 — WS 배선(팀 신원 meta.teamId 신뢰), 워커 미배선
- server/src/engines/jeopardy.ts:25-33,304-346,367-406,439-500 — 정규화/검증/감쇠/풀이 이벤트
- server/src/engines/attackdefense.ts:79-117,163-227,297-318 — K-of-N, 틱 채점, 공격 점수
- server/src/engines/koth.ts:72-115,168-218,262-298 — 캡처, 홀딩, 토큰
- server/src/engines/rules.ts:175-277 — 규칙→원장 이벤트
- server/src/workers/healthcheck.ts:301-332 — 전이당 1 이벤트, 메모리 카운터 키
- server/src/db/schema.ts:215-272,359-379 — submissions 부분 유니크, 원장, 스냅샷 복합 PK
- server/test/engines/property.test.ts, test/ledger/fold.property.test.ts — 속성 테스트
- web/src/api/client.ts:123-197, web/src/pages/HomePage.tsx:108-113, web/src/App.test.tsx:88 — 불일치/동어반복 목
- deploy/docker-compose.yml — NFR-8 구성

---

## 6. 10줄 요약 (VERDICT: REQUEST_CHANGES)

1. 채점 코어(원장+엔진+속성테스트)는 ADR-004를 충실히 실현 — NFR-2(리플레이/멱등/단조성)는 실제로 입증됨.
2. CRITICAL: 서버 목록 응답(`{events:[...]}` 등 5종)과 웹 클라이언트(bare 배열/User) 형식 불일치 — HomePage/EventBoard/AdminPage가 실서버에서 크래시. 웹 테스트는 목이 불일치를 가림.
3. CRITICAL: WS 제출은 팀 신원을 클라이언트 `meta.teamId`에 신뢰 — 멤버십 검증 없음(REST와 불일치).
4. CRITICAL: WS 인증 쿠키명 불일치(`flagstorm_session` vs `token`) — 브라우저 WS가 프로덕션에서 전부 401.
5. MAJOR: 리더보드 snapshot/restoreFromLedger가 죽은 코드(호출부 0) — ADR-004의 "Postgres 스냅샷" 미실현, 재시작 시 유실.
6. MAJOR: 제출당 리더보드 재조회+재발행(이벤트별 반복, HGETALL N+1) — NFR-1 p95 위험.
7. MAJOR: FR-J6 unlock 게이트가 설정만 있고 enforcement 없음; M1 게이트의 브라우저 E2E/부하 테스트 증거 0건.
8. MAJOR: 테스트 인프레이버러 — 공유 컨테이너+스키마 재생성 레이이스로 42P01 연쇄 실패 관측(단일 파일 실행은 전부 green, 마이그레이션 자체는 검증 정상).
9. MINOR: 'custom' 모드 누락, FR-G3 동점 체인, Prometheus 메트릭, SSE 폴백, 웹훅 전송 로직 등 스펙 공백 다수(대부분 M2+ 지연 정당화 가능).
10. 권고: C-1~C-3 수정 + 리더보드 내구성 배선 + E2E/부하 1건씩 추가 후 재검토 → APPROVE 전환 가능.

---

# 재검증 애덤덤 (2026-12-10 20:40 KST) — 수정 사항 확인

## 재검증 판정: APPROVE_WITH_CHANGES

이전 판정 REQUEST_CHANGES의 critical 3건 + major 핵심 2건이 모두 수정 완료was 확인됨.
코드 승인(approve)하되, M1 "완료 선언"에는 헌장 §5 게이트 증거(브라우저 E2E + 부하 테스트
수치)가 아직 부족하므로 완료 선언은 조건부(아래 잔여 이슈 1번 해소 후).

## 수정 확인 매트릭스 (모두 직접 코드 확인 + 테스트 실행 검증)

| 발견 | 상태 | 확인 근거 |
|---|---|---|
| C-1 웹↔서버 계약 불일치 | ✅ 해결 | web/src/api/client.ts:169-226,263-268 — 6메서드 언랩(me/listEvents/listTeams/listChallenges/listAnnouncements/joinTeam). web/src/api/contract.test.ts — 실제 buildApp+Fastify+Postgres+Redis 대상 계약 테스트 17건(REST 13 + WS 4), 목 fetch 아님. 언랩 회귀 단정 포함(contract.test.ts:126) |
| C-2 WS 제출 권한 | ✅ 해결 | server/src/index.ts:101-114 — findUserTeamsInEvent(auth.userId) 멤버십 기반, meta.teamId 신원 미사용. auth.teamId 클레임이 멤버십 목록에 있을 때만 우선. test/ws-submit.test.ts 6건("클라이언트 제어 meta.teamId는 신원으로 쓰이지 않는다" 포함) |
| C-3 WS 브라우저 인증 | ✅ 해결 | server/src/realtime/ws.ts:48,193 — SESSION_COOKIE(flagstorm_session) 재사용 + REST와 동일한 verifyToken(auth.ts) 재사용. 익명 읽기 전용 연결 허용(ws.ts:350-351), maskTokenInUrl 로그 마스킹(NFR-6, ws.ts:142-144). 보너스: admin 채널 role 게이팅(ws.ts:550-558) |
| M-1 리더보드 내구성 | ✅ 해결 | server/src/index.ts:184-213 — 부트스트랩 시 live/scoring 이벤트 restoreFromLedger + startSnapshotScheduler(60s) 와이어링, events.ts:370,433에서 onEventWentLive 훅(live/scoring 전이 시), 종료 시 스케줄러 정리(index.ts:237). leaderboard.ts:48-61 스케줄러 구현 |
| M-2 제출당 리더보드 배칭 | ✅ 대부분 해결 | submissions.ts:306-317 — 이벤트 모두 반영 후 조회/발행 1회(정답 1건 3회→1회). 힌트 구매 경로도 동일 패턴(submissions.ts:509-519). 잔여: getLeaderboard 내부 HGETALL N+1은 미변경(부하 테스트로 재확인 권장) |
| 규칙 오버레이 고아 이벤트 | ✅ 해결 | submissions.ts:225-246 — subject에 eventId/teamId/uniqueRef(submission.id)/teamTotal(제출 전 총점, multiply(team_total) 기준값으로 정확) 추가. notifications 피드/공지 전달(submissions.ts:286-305) |
| PATCH 설정 병합 | ✅ 해결 | events.ts:329-336 — mergeEventConfig(deepMergeConfig(existing, patch)). challenges.ts:374 deepMergeConfig 사용 |
| WatchPage 공개 | ✅ 해결 | 공개 GET: events 목록/단수, leaderboard, challenges 목록/단수, announcements 목록(팀 GET은 인증 유지 — 합리적). 익명 WS 허용. mapChallengeForPlayer(mappers.ts:100-118)로 비작성자게 플래그 value/pattern·힌트 본문 숨김(보너스) |
| M-4 테스트 인프라 (추가 확인) | ✅ 해결 | test/global-setup.ts:74-103 — schemaIsCurrent가 마이그레이션 해시 + 핵심 테이블 7종 실존을 동시 검사(기록만 남은 부분 드롭 상태 감지), advisory lock 직렬화(global-setup.ts:184), teardown 컨테이너 제거 안 함(재사용 모드, 동시 실행 경합 방지) |

## 실행 검증 (본인이 직접 실행)

- 서버: 411/411 통과 (27 파일) — 주장과 일치
- 웹: 91/91 통과 (9 파일, contract.test.ts 포함) — 주장과 일치
- 공유: 13/13 통과 — 주장과 일치
- 빌드: npm run build (shared→server→web) green
- 부트스트랩 스모크(본인 실행): PORT=3999 기동 → /healthz ok, /readyz db+redis ok,
  비인증 GET /api/events 200(래핑 확인), 익명 WS 업그레이드 101, SIGTERM 우아한 종료,
  pino 구조화 JSON 로그 확인(NFR-7)

## 잔여 이슈 (차단 아님 — 추적 권장)

1. **[게이트] M1 완료 선언 증거 부족**: 브라우저 E2E(Playwright 등)·부하 테스트(k6) 0건.
   헌장 §5 M1 게이트("API 테스트 + 브라우저 E2E + 부하 테스트 수치")와 §6 증거 목록 미충족.
   코드 승인은 유지하되 "M1 완료" 선언은 이 두 증거 확보 후로 조건부.
2. **[기능] FR-J6 unlock enforcement 미구현**: unlock 설정(immediate/time/category/sequential)은
   저장만 되고 목록 필터·제출 게이트에서 참조되지 않음(challenges.ts:89, app.ts:123 외 Enforcement 없음).
   M1 기본값 'immediate'라 실질 동작에는 지장 없으나, 시간/순차 게이트는 미동작 — M2 전까지 추적.
3. **[M2 전제] HealthCheckWorker 멱등성 키**: `hc:{instanceId}:{n}:{state}`의 n이 메모리 카운터라
   재시작 시 원장 키 충돌(workers/healthcheck.ts:307-317, 미변경). 워커 미배선 상태라 M1 무영향이나
   M2 통합 전 tickTs 기반 키(computeDefenseTickEvents 방식)로 교체 필요. 엔진↔워커 채점 모델
   (전이당 1 이벤트 vs 틱 누적)도 통합 시 통일 필요.
4. **[마이너] 원 리뷰에서 이월**: CompetitionMode에 'custom' 누락(shared/types.ts:32), FR-G3 동점
   체인(리더보드 여전히 총점→teamId), FR-R2 클라이언트 주도 갭 충전/FR-R3 SSE 폴백, NFR-7
   Prometheus 메트릭, 이벤트 defaultLocale의 웹 로케일 미반영, FR-P3 import, FR-U3 캡틴 자동 위임,
   FR-J14 NFC 정규화(spec상 M1.5 지연).
5. **[관찰] 수정 라운드 신규 마이너**: (a) 웹 클라이언트가 List*Response를 로컬 정의
   (client.ts:28-55) — shared/types.ts:451-480에 동일 DTO가 이미 승격됨, import로 통일 권장(드리프트 위험).
   (b) AuthContext가 세션 토큰을 localStorage에 저장(AuthContext.tsx:24-26) — XSS 노출면이나 서버가
   httpOnly 쿠키 WS 인증도 받으므로 수용 가능(문서화 권장). (c) submitFlag의 teamTotal이 제출마다
   전체 SUM — M1 규모에선 충분, NFR-1 부하 테스트에서 Redis 집계 대체 검토.

## TRADE-OFFS (재검증 관점)

| 선택 | 결과 | 잔여 리스크 |
|---|---|---|
| 클라이언트 언랩(서버 래핑 유지) | 서버 테스트 보존, 웹 6메서드 수정 | 래핑 DTO가 shared+web 양쪽에 정의됨(드리프트 위험) — shared import로 통일하면 해소 |
| 테스트 컨테이너 재사용 모드(teardown 제거) | 동시 실행 경합 제거, 빠른 재실행 | DB 상태 누적(이전 실행 데이터 잔존) — 랜덤 슬러그/이메일로 격리하므로 관측된 실패 없음 |
| 익명 WS 허용 | 공개 관전(FR-K6) 충족 | 익명 제출은 ack 'unauthorized'로 방어 — 양호 |

## REFERENCES (재검증)

- web/src/api/client.ts:169-268 — 언랩 6메서드
- web/src/api/contract.test.ts — 실서버 계약 테스트 17건
- server/src/index.ts:67-137,184-213 — WS 멤버십 신원 + 리더보드 내구성 와이어링
- server/src/realtime/ws.ts:48,142-144,193,350-351,550-558 — 쿠키명 정렬/마스킹/익명/admin 게이팅
- server/src/api/submissions.ts:225-246,286-317,509-519 — 규칙 subject 보강/배칭/힌트 배칭
- server/src/api/events.ts:329-336,370,433 — deepMergeConfig + onEventWentLive
- server/src/api/mappers.ts:100-118 — mapChallengeForPlayer(참가자 뷰 숨김)
- server/test/global-setup.ts:74-103,184-198 — 해시+테이블 실존 검사, advisory lock
- server/test/ws-submit.test.ts — C2 테스트 6건
