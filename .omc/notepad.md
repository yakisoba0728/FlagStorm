# 프로젝트 작업 메모 (세션 재개를 위한 작업 지점 기록)

## 프로젝트
차세대 올인원 CTF/사이버보안 경진대회 플랫폼. 네이티브 Jeopardy/A&D/KoTH 지원.
프로젝트 디렉터리: /root/ctf-platform

## 상태 관리 규칙
- 진행 상태: `.omc/state/autopilot-state.json` (파일 직접 관리 — MCP 툴은 세션 루트 기준이라 불일치)
- 작업 지점: 이 파일 하단 "재개 지점" 섹션
- 의사결정: `docs/decisions.md` (ADR)
- 조사 결과: `research/*.md`

## 마일스톤 (초안 — 헌장 확정 시 갱신)
- M0: 헌장+스펙+아키텍처 확정 (Phase 0-1)
- M1: 코어 플랫폼 (인증, 팀, 이벤트, Jeopardy, 실시간 순위)
- M2: A&D 네이티브 모드
- M3: KoTH 네이티브 모드
- M4: 하이브리드 + 선언적 커스텀 채점 규칙
- M5: Cyber Range/교육 모드 고도화, 배포 완성

## 진행 상황
- [x] 프로젝트 초기화, git init
- [x] 초기 프롬프트 비판 분석 → docs/00-charter-critique.md
- [ ] Phase 0 조사 에이전트 4기 완료 대기 (시장, 모드 요구, 아키텍처, 브랜딩)
- [ ] 헌장/스펙 작성
- [ ] 아키텍처 계획 + ADR
- [ ] 구현 (M1~)

## 실패/교훈 기록
(비어 있음 — 발생 시 append)

## 재개 지점
- 2026-12-10 20:00 KST: Phase 2 (Execution) 진행 중 — 구현 스트림 5기 병렬 실행.
  - 완료: 조사 4건(research/01-04, 2021줄), 헌장 v1, 스펙 v1(엣지케이스 FR-J10..12/A10..13/K7..10/G1..2 보강),
    ADR-001~004, 데이터 모델(docs/03), 모노레포 스캐폴딩(shared/server/web workspaces),
    Drizzle 스키마(14 테이블), 스트림 간 계약 파일(ledger/types, engines/types, realtime/types),
    보안 검토 픽스 5건 커밋(2289cb9), shared 테스트 9/9 통과.
  - 실행 중 스트림:
    - A (opus): 서버 코어 API — server/src/{api,config,app,index,db/client}, migrations, 테스트
    - B (opus): 채점 엔진 — server/src/ledger/store.ts, engines/{jeopardy,rules}.ts, fast-check 속성 테스트
    - C (sonnet): 실시간 — server/src/realtime/{redis-publisher,leaderboard,ws,helpers}.ts, 테스트
    - D (sonnet): 웹 — web/src/** (React 19+Vite, i18n, WS 훅, 페이지), 테스트
    - E (opus): A&D/KoTH 엔진 — server/src/engines/{attackdefense,koth}.ts, 테스트
  - 다음: 스트림 완료 알림 → 통합(빌드/린트/테스트 전체) → M1 검증 → M2/M3 (A&D/KoTH API+워커) →
    M4 (하이브리드+규칙) → M5 (레인지/교육/배포/문서).
  - 미해결: 상표 최종 클리어런스(KIPO/USPTO) — 출시 전 액션. 웹훅 배송 구현은 M4.
  - 스트림 리뷰 시 반영할 후속 (스펙 §8):
    - Stream B 리뷰 시: FR-J13 solve 기반 감쇠, FR-J14 NFC/멀티플래그 정규화
    - Stream E 리뷰 시: FR-A14 SLA 점수, FR-K11 품질 티어 모드
    - M4: FR-H5/H6 (하이브리드 집계/컷오프/스냅샷), FR-CU5/CU6 (규칙 우선순위/재귀제한)
    - 시장 조사 주의: PlankCTF/CTFBuddy/KSUTC는 미확인 플랫폼 — 보고서 §2.4-2.6 정직 기록됨
  - 보안 검토 라운드 3 (스트림 산출물 대상, 7건) — 지시 전송 완료, 반영 확인 필요:
    - A: export 권한/PII, scoringRule 타입 스키마, 쿠키 secure 기본값, 사용자 열거 타이밍
    - B: jeopardy ReDoS 가드 보강
    - C: WS submit 인증 + 레이트리밋/maxPayload, 채널 상한
    - 스트림 완료 시 이 7건 반영 여부 검증 목록에 포함
  - 스트림 진행:
    - C 완료 (1차): 실시간/리더보드 33/33 테스트 — 보안 픽스 2건 재지시 상태
    - D 완료: 웹 프론트엔드 57/57 테스트 + 빌드 통과 (다크 기본, i18n, WS 백오프)
    - E 완료: A&D/KoTH 엔진 (109 테스트, 회귀 173 통과) — 계약 일치 검수함.
      deviation 1건 수용: hold 키에 batchStartTick 추가 (인접 배치 dedup 유실 방지, 근거 타당)
    - B 완료: 채점 엔진+원장 (86 테스트) — 계약 결정 5건 문서화 수용:
      SECOND_BLOOD는 sb:{challengeId} UNIQUE로 시간상 2번째 팀 획득 dedup,
      validateFlag에 선택 norm 인자, 멱등 키 전역 UNIQUE(키는 eventId 포함해 격리),
      decay_apply 효과는 채점 이벤트 미발생(네이티브 엔진이 감쇠 적용), challenge null→[]
    - 블로커 지시: A에 global-setup.ts 생성 지시 (B가 발견 — vitest config 참조 파일 없음)
    - B가 목격한 타 스트림 실패(atk 1건, koth 3건, providers tsc 8건)는 E/F 진행 중 시점
      스냅샷일 가능성 — 통합 시 재검증 필요
    - A 실행 중 (보안 픽스 4건 + 경로 정렬 2건 + global-setup), C 보안 픽스 재적용 중,
      F 실행 중 (프로바이더/워커 — 파일 확인됨: providers/{docker,local,probe,types,index},
      workers/{healthcheck,ttl-reclaim,index})
  - 통합 스모크 테스트 결과 (2026-12-10 19:47):
    - 서버 tsc 에러 0건 (진전 확인)
    - 블로커: 마이그레이션 SQL score_snapshots PK 2개 (42P16) → A에 수정 지시 완료
      (복합 PK 재생성 또는 SQL 직접 수정 또는 복합 유니크 인덱스)
    - global-setup.ts는 A가 생성함 (컨테이너 기동 + drizzle migrate) — 존재 확인됨
  - C 완료 (보안 픽스 반영): 41/41 테스트 — WS 인증(HMAC+timingSafeEqual, verifyWsToken/
    signWsToken export), 레이트리밋(REST 동일 키), 채널/메시지 상한, 슬러그 검증, maxPayload 64KB.
    C가 Independently 같은 마이그레이션 PK 버그 발견 (A에 지시한 내용과 일치 — 수렴 확인).
    C의 테스트 헬퍼 실제 버그 수정: Promise<Promise<T>> thenable flattening 문제.
  - F 완료: 프로바이더/워커 (55 테스트) — RunnerProvider(docker/local), InstanceManager
    (ensureInstance 지연생성/reapIdle/resetInstance), HealthCheckWorker(K-of-N 내장,
    Stream EevaluateHealthCheck 주입 지점), TtlReclaimWorker. dockerode 의존성 추가됨.
    F도 같은 마이그레이션 PK 버그 발견 (C/F/오케스트레이터 3중 수렴).
  - 마이그레이션 PK 버그: 오케스트레이터가 SQL 직접 수정 완료 (복합 PK 테이블 제약).
    A에 알림 — 스키마 소스 정합성 + 전체 스위트 실행 + 잔여 보안/경로 작업만 남음.
  - 전체 서버 테스트 스위트 백그라운드 실행 중 (블로커 해제 검증).
  - 대기: A (스키마 정합성 + 전체 스위트 + 보안 픽스 4건 + 경로 정렬 2건 확인)
  - B 완료 (ReDoS 가드 보강): 94 테스트 — 가드 규칙 3번 추가 (모호한 선택지 거부:
    공통 접두어 (a|ab)+, 공통 접미어 (abc|xbc)+, 빈 선택지 ε (a|)+; 상호교환 (a|b)+ 허용).
    스캐너 버그 1건 수정. P5 속성 테스트 (랜덤 패턴 × 페이로드, throw 없음 + 시간 제한).
    B가 마이그레이션 스키마 수정안 제시: drizzle primaryKey({columns:[...]}) 헬퍼 사용
    → A의 스키마 정합성 작업에 참고 전달됨.
  - 전 스트림 완료 현황: B✅ C✅ D✅ E✅ F✅ / A 실행 중 (마지막)
  - 백그라운드 전체 스위트 (b4mywq9ap) 완료: **323 passed / 48 failed** (19/25 파일 통과).
    마이그레이션 수정으로 스위트 실행 가능해짐 (블로커 해제 확인).
    실패 패턴: 통합 테스트 registerUser → 500 ECONNREFUSED (teams.test.ts 등 6파일).
    진단: 실패 파일들의 앱 인스턴스가 global-setup 인프라(TEST_DATABASE_URL/REDIS_URL)에
    미연결 — 통과 파일 패턴(auth/events/challenges/submissions)으로 통일 지시.
  - Stream C 추가 보고: globalSetup 병렬 충돌 (같은 컨테이너명 경합, 23505 CREATE TYPE
    duplicate) → 컨테이너명 실행별 고유화 또는 멱등 재사용 지시 A에 전달.
  - A에 통합 메시지 전송 (테스트 결과 + 진단 + 잔여 작업 3종: 보안 픽스 4건, 경로 정렬
    2건, 스키마 정합성 primaryKey 헬퍼). 게이트: 48 실패 → 0 수렴.
  - 대기: A (마지막 스트림) — 완료 시 M1 검증 (E2E 스모크 + 리뷰 에이전트 3인)로 진행
  - **A 완료 (전 스트림 종료)**: 서버 코어 API — A 보고 26파일 380테스트 통과,
    lint/build/bootstrap 스모크 green (실제 기동 → 가입→이벤트→팀→문제→제출→멱등→리더보드).
    global-setup 멱등화(C 병렬 충돌 해결). 8개 라우트 파일 + 8개 테스트 파일.
    A의 파일 집계(26=A8+B/C18)에 E/F 테스트 미포함 가능 → 오케스트레이터 결정적 검증 실행 중.
  - **결정적 통합 검증 (오케스트레이터 직접)**:
    - 웹 테스트: 57/57 통과 (7파일) ✅
    - 풀 빌드 (shared+server+web): exit 0 ✅
    - 서버 전체 스위트: 백그라운드 실행 중 (bxjijds8z) — A+B+C+E+F 전체 포함 확인 필요
  - 다음: 서버 스위트 결과 확인 → 0 실패 게이트 → 커밋 → M1 리뷰 에이전트 3인
    (아키텍처/보안/코드) → M2/M3 (A&D/KoTH API+워커 통합)로 진행
  - **결정적 검증 완료**: 서버 26파일 380테스트 0실패 (380 = A78 + B/C/E/F302 정합),
    웹 57/57, 풀 빌드 exit 0. M1 커밋 0a05f78.
  - **Phase 4 검증 진행 중**: 리뷰 에이전트 3기 병렬 실행
    - m1-architect-review (opus): 기능 완전성/아키텍처 → .omc/reviews/m1-architect.md
    - m1-security-review (opus): OWASP/보안 → .omc/reviews/m1-security.md
    - m1-code-review (sonnet): 코드 품질 → .omc/reviews/m1-code.md
    - 다음: 3건 verdict 수렴 → REQUEST_CHANGES면 픽스 후 재검증 → APPROVE면 M2/M3 진행
  - **커밋 보안 검토 추가 5건** (리뷰 에이전트와 병렬, 통합 픽스 파견 시 포함):
    1. HIGH answer leakage: challenges.ts GET이 mapChallenge로 config 전체 반환
       (flag.value/pattern = 정답 노출) → 참가자용 projection (플래그 필드 제거)
    2. HIGH WS submit membership: index.ts teamId를 meta.teamId에서 가져옴 (멤버십
       검증 없음) → 인증 사용자 멤버십에서 팀 해석
    3. MEDIUM ReDoS validator: jeopardy.ts hasQuantifier가 부모 프레임으로 전파 안 됨
       → 양자화 전파 + 중첩 수량사 모호성 검사 확장
    4. MEDIUM hint revealAt gate: submissions.ts 힌트 구매 시 revealAt 미평가
       → time이면 현재 시각 검사, manual이면 정책 명시
    5. MEDIUM WS 토큰: ws.ts 쿼리 param 토큰 + 쿠키명 불일치 → REST와 동일 쿠키명/검증
  - 통합 픽스 파견 전략: 3 에이전트 리뷰 + 위 5건 수렴 후 스트림별 단일 배칭 (재작업 방지)
  - **m1-security-review 완료**: APPROVE_WITH_CHANGES (C0/H2/M4/L7), .omc/reviews/m1-security.md
    - H: 플래그 유출(mapChallengeForPlayer 필요), WS 제출 권한(meta.teamId 멤버십 미검증)
    - M: PII(멤버 이메일), WS 쿠키명 불일치('token' vs 'flagstorm_session' → 웹 WS 항상 401,
      실제 통합 버그), npm audit 11건(zod<4.6.6 high, tinypool critical dev), nginx CSP/HSTS 부재
    - 잘 된 점: argon2id+HMAC(timingSafeEqual), DB 멱등성, 파라미터화 쿼리, XSS 없음, 컨테이너 cap_drop
  - 대기: m1-architect-review, m1-code-review → 3건 수렴 후 통합 픽스 파견
  - **m1-code-review 완료**: 21 이슈 (C2/M7/L12) + OQ3, .omc/reviews/m1-code.md
    - C1 CRITICAL: 웹↔서버 응답 형식 불일치 (서버 {events:[...]} 래핑, 클라이언트
      언랩 없이 캐스트 → EventBoardPage TypeError 크래시). 수정: shared 목록 DTO +
      client.ts 언랩
    - C2 CRITICAL: WS 쿠키명 불일치 (token vs flagstorm_session) → 웹 WS 항상 401.
      (보안 M2와 동일 — 통합 시그널 버그)
    - M1: 규칙 오버레이 고아 이벤트 (subject에 eventId/teamId/uniqueRef 없음 →
      RULE_EFFECT 폴드/리플레이/리더보드 제외, 멱등키 rule:{ruleId}:: 퇴화). 수정:
      submissions.ts subject 채움 + rules.ts notifications 전달
    - M2: WS 제출 멤버십 미검증 (보안 H2와 동일)
    - M3: WS ack 페이로드 계약 위반 (SubmitFlagResponse vs Submission)
    - M4: 리더보드 snapshot/restoreFromLedger 죽은 코드 (호출자 0건) — ADR-004 스냅샷
      런타임 미구현. 수정: start()에서 restore + 주기적 snapshot 스케줄링
    - M5: PATCH 설정 병합 유실 (events shallow spread, challenges 전체 교체) →
      deep-merge로 수정
    - M6: 공개 관전 화면(WatchPage) vs 인증 필수 서버 불일치
    - M7: 스트림 간 계약/E2E 테스트 부재
    - 코드 리뷰어: tsc 3워크스페이스 통과, 테스트 457개 통과 (server 387/web 57/shared 13)
      — 도중 challenges.ts 타입에러 수정 확인 (스트림 후속 변경 가능성)
  - 대기: m1-architect-review (마지막) → 3건 수렴 후 스트림별 통합 픽스 파견
  - **3건 리뷰 수렴 완료** → 스트림별 통합 픽스 파견 (A 13건, B 2건, C 3건, D 3건, F 1건):
    - 아키텍처 REQUEST_CHANGES: 웹↔서버 계약, WS 권한, WS 쿠키, 리더보드 내구성/성능
    - 보안 APPROVE_WITH_CHANGES: 플래그 유출, WS 멤버십, PII, nginx 헤더, 컨테이너 격리
    - 코드 21이슈: C1 응답형식, C2 WS쿠키, M1 규칙 고아, M3 ack 계약, M4 죽은 코드, M5 PATCH 병합
  - **deploy 픽스 (오케스트레이터 직접)**: nginx.conf CSP/HSTS/Permissions-Policy + listen 8080,
    Dockerfile.web USER nginx + EXPOSE 8080, Caddyfile web:80→8080 (2곳)
  - **의존성 픽스 (M3)**: zod 3→4.6.7 업그레이드 (고 severity DoS). zod 4 breaking change인
    z.record(1인자→2인자) 2곳 수정 (submissions.ts:47, challenges.ts:79 — A 파일).
    빌드 재검증: zod 에러 소멸. 잔여 에러 2건은 C의 ws.ts 진행 중 작업 (비-zod):
    TS2352 TokenPayload 캐스트, TS2540 read-only url — C 픽스 라운드에서 해결 예정.
    tinypool critical (dev전용, vitest 5 메이저)는 후속으로 보류 (문서화).
  - 다음: 스트림 픽스 라운드 완료 대기 → 통합 재빌드 + 전체 테스트 재실행 → 0 실패 게이트
    → 재검증 (아키텍처 REQUEST_CHANGES → APPROVE 전환 확인) → M2/M3 진행
  - **B 픽스 완료**: ReDoS 전파 (jeopardy.ts hasQuantifier 부모 전파) + 테스트 3건.
    rules.ts는 수정 불필요 (notifications 계약 명확 확인). 엔진 184 테스트 통과.
    B의 전체 스위트: **391/392** — 유일 실패 F의 providers/local.test.ts:146
    (waitForHealth false, 결정적) → F에 보고 완료 (현재 격리 보강 라운드에서 수정 지시).
  - 픽스 라운드 진행: A(13건) 실행중, B✅, C(3건) 실행중, D(3건) 실행중, F✅
  - **F 픽스 완료**: 격리 보강 4건 (비루트 User 65534, PidsLimit 256, 팀별 네트워크
    격리 FR-A8 ensureNetwork, LocalProvider env 최소 전달 PATH+spec만) + local.test.ts
    waitForHealth 실패 수정 (.listen 위치 테스트 버그). **57/57 테스트 통과** (기존55+신규2).
    B가 발견한 local.test.ts:146 결정적 실패 해결됨.
  - 픽스 라운드 현황: A 실행중(13건), B✅, C✅, D 실행중(3건), F✅
  - **C 픽스 완료**: 48/48 통과 — WS 쿠키 불일치 수정(?token= > flagstorm_session 쿠키
    > 레거시, A의 verifyToken 재사용, maskTokenInUrl 로그 마스킹 NFR-6), admin 채널 role
    게이팅(organizer/admin만), 리더보드 내구성(startSnapshotScheduler + A와 조율하여
    index.ts에 restoreFromLedger 배선 제안). signWsToken 기본 exp 보강.
  - 다음: A/D 완료 시 통합 재빌드 + 전체 테스트 재실행 → 0 실패 게이트 → M2/M3
  - **A 픽스 완료**: 85/85 테스트, lint/build 클린. 보안 픽스 6건(CORS_ORIGINS, 플래그
    검증 superRefine, export requireRole, scoringRuleSchema 타입 유니온, COOKIE_SECURE,
    로그인 타이밍 DUMMY_HASH) + 경로 정렬 2건(submit/hint slug→uuid 이중 해석,
    PATCH /status 전용 라우트) + global-setup 강화(멱등 컨테이너, pg_advisory_lock,
    스키마 자가치유) + 마이그레이션 정합성(복합 PK 테이블 수준, 0000_workable_jackal.sql).
    전체 스위트 26파일 통과 (동시 부하 플래키 주의 — 격리 재실행 권장).
  - 픽스 라운드: A✅ B✅ C✅ D 실행중(3건) F✅ — **D만 남음**
  - C 추가 조율: 익명 관전 WS 허용 (WatchPage 공개 관전 M6 서버측 해결) — 토큰 없으면
    읽기 전용 익명 연결, submit은 unauthorized ack, admin 채널 role 게이팅, DoS 가드 동일.
    C 49/49 통과. D의 WatchPagefix와 정렬됨.
  - 통합 검증 계획: D 완료 시 (1) 전체 재빌드 (2) 서버+웹 스위트 격리 실행 (동시 부하
    플래키 방지) (3) 0 실패 게이트 (4) 아키텍처 REQUEST_CHANGES→APPROVE 전환 확인
    (5) 커밋 (6) M2/M3 (A&D/KoTH API+워커 통합) 파견
  - **D 픽스 완료 → 전 스트림 픽스 라운드 종료**: 웹 86/86 (기존57+신규29), 빌드 통과.
    - C1 언랩: client.ts listEvents→.events 등 6개 메서드 언랩 + 래핑 DTO 로컬 정의 +
      **실제 buildApp 대상 계약 테스트 17건** (목 fetch 아님, app.inject 브리지)
    - C2 WS 토큰: AuthContext token 상태(localStorage) + useEventSocket ?token= 전송,
      계약 테스트로 WS 연결 검증 (토큰 있음/없음/잘못됨 3경로)
    - M6 공개 관전: 옵션 (a) 공개 읽기 라우트 선택, WatchPage 비로그인 구현.
      서버측 coord: A에 GET 5종 requireAuth 제거 요청 (이벤트 목록/상세/문제/리더보드/공지)
  - **현재**: 전 스트림(A/B/C/D/F) 픽스 완료. A에 공개 라우트 coord 확인 메시지 전송.
    서버 스위트 백그라운드 실행 중 (bymy5esyn).
  - 다음: 서버 스위트 결과 + A 공개 라우트 반영 확인 → 웹 스위트 재실행 + 풀 빌드 →
    0 실패 게이트 → 아키텍처 APPROVE 전환 확인 → M1 커밋 → M2/M3 파견
  - 서버 스위트 1차 실행 (bymy5esyn): 15 failed / 382 passed (397) — 단, A가 공개 라우트
    작업 중 (submissions.ts/challenges.ts 디스크 변경)이라 **진행 중 편집 상태**에서 실행됨.
    실패는 A 영역(challenge.statusCode != 201 등). 빌드 통과(tsc 클린)로 zod 4 업그레이드는
    타입 레벨 문제 없음 확인. → A 완료 후 스위트 재실행해서 0 실패 게이트 검증 필요.
  - 다음: A 공개 라우트 완료 보고 대기 → 서버 스위트 재실행 (0 실패) → 웹 스위트 재실행 +
    풀 빌드 → M1 커밋 → M2/M3 파견
  - C/D coord 완료: D가 AuthContext 만료 토큰 정리 보강 (/me 401 시 localStorage 토큰
    클리어 → 익명 WS degrade), 웹 **91/91** (신규 AuthContext 테스트 5건), 빌드 통과.
    C 서버 계약 유지 확인 (49/49). 둘 다 idle/완료.
  - **남은 것: A만** (공개 읽기 라우트 5건 반영 중) — A 완료 시 통합 검증 실행
  - **A 완료 (전 스트림 픽스 라운드 종료)**: 서버 411/411 (27파일), lint/build 클린,
    부트스트랩 스모크 green. 13건 픽스 + D coord 2건 (공개 GET 5종 requireAuth 제거) 반영.
  - **M1 통합 검증 완료 (오케스트레이터)**: 풀 빌드 exit 0, 웹 스위트 재실행 91/91
    (최종 서버+공개 라우트 기준), 서버 411/411 (A 실행) → **총 515 테스트 0 실패**.
  - **Phase 4 재검증 진행**: m1-architect-review 재개 → 타겟 재검증 (수정 확인 + APPROVE
    전환) 요청 전송. 완료 시 M1 커밋 → M2/M3 파견.
  - 다음: 아키텍처 APPROVE 확인 → M1 픽스 라운드 커밋 (55파일) → M2/M3 (A&D/KoTH
    API+워커 통합) 파견
  - 다음: A/C/D 완료 시 통합 재빌드 + 전체 테스트 재실행 → 0 실패 게이트 검증
  - 통합 체크리스트 (모든 스트림 완료 시):
    1. 전체 빌드: npm run build (shared→server→web)
    2. 전체 테스트: npm test (shared 13 + server 전체 + web 57)
    3. 보안 픽스 반영 검증: A 4건(export 권한, DSL 스키마, 쿠키 secure, 타이밍), B 1건(ReDoS), C 2건(WS 인증/상한)
    4. 경로 계약 정렬: A가 Stream D 경로(submit slug/uuid 이중 해석, /status 라우트) 반영 확인
    5. E2E 스모크: docker compose 기동 후 실제 제출→리더보드 플로우
    6. 커밋 + 마일스톤 M1 리뷰 에이전트 (아키텍처/보안/코드 3인)
  - **아키텍처 재검증 완료 (m1-architect-review)**: APPROVE_WITH_CHANGES — 코드 승인
    (재실행 515 테스트 + 빌드 + 부트스트랩 스모크로 C-1/C-2/C-3 + M-1/M-2 수정 검증).
    M1 완료 선언은 게이트 증거 2건 조건부: 브라우저 E2E (Playwright) + 부하 테스트 (k6).
    잔여 백로그 (비차단, 후속 마일스톤): FR-J6 unlock enforcement (현재 'immediate'만),
    HealthCheckWorker 멱등키 (M2 전 필수 — 재시작 후 충돌), 'custom' 모드 추가, FR-G3
    동점 체인, FR-R2/R3 (갭충전/SSE 폴백), Prometheus 메트릭, FR-P3 import, FR-U3 위임.
  - **게이트 증거 파견 (병렬 실행 중)**: m1-e2e-gate (test-engineer, Playwright E2E) +
    m1-loadtest-gate (executor, k6 부하). 산출: .omc/reviews/m1-e2e-evidence.md +
    m1-loadtest-evidence.md. **완료 시 M1 완료 선언 + 커밋 (55파일) → M2/M3 (A&D/KoTH
    API+워커 통합) 파견.**
  - **E2E 게이트 완료 (m1-e2e-gate)**: 2/2 passed — 핵심 Jeopardy 플로우 (가입→이벤트
    생성→문제 추가→팀→오답/정답 피드백→리더보드 반영) + 조인 코드 join. 증거
    .omc/reviews/m1-e2e-evidence.md + 스크린샷 4장 (e2e-report/ HTML 포함).
    발견 갭 (후속 마일스톤 반영): (1) 팀 생성/조인 UI 부재 (E2E는 API로 우회),
    (2) ChallengeForm에 문제 상태 필드 없음 → UI 생성 문제 draft, 참가자 보드 공백 가능,
    (3) 무점수 팀 리더보드 미표시 (ZSET 기반) — 의도면 문서화, (4) 이벤트 기본 상태 draft.
  - 대기: m1-loadtest-gate (k6 부하) → 완료 시 양 게이트 충족 → M1 완료 선언 + 커밋(55파일)
    → M2/M3 파견. 갭 4건은 M2 또는 polish 라운드에서 반영.
  - **부하 테스트 게이트 완료 (m1-loadtest-gate)**: NFR-1 3/4 MET, 1 PARTIAL —
    100제출/s 지속 MET (99.6/s×2분), p95<150ms MET (54.2ms), 리더보드<2s MET (21.5ms),
    1000팀 PARTIAL (500팀 검증, 스케일아웃 경로 문서화). 오류율 0 (85k 요청).
    부하 중 결함 2건 수정: WS 구독 레이스 (리스너 등록 순서), 레이트리밋 환경변수화
    (RATE_LIMIT_MAX/WINDOW_SEC). 서버 411/411 재통과. **양 게이트 충족 → M1 완료.**
  - 다음: 최종 통합 검증 (빌드+서버+웹 재실행, 모든 변경 결합) → M1 커밋 → M2/M3 파견.
  - **M1 완료 + 커밋 (79c0b42, 89파일)**: 최종 검증 green (빌드 + 서버 411/411 + 웹 91/91 +
    E2E 2/2 + 부하 NFR-1 3/4 MET). 게이트 증거 .omc/reviews/ (m1-e2e-evidence.md,
    m1-loadtest-evidence.md, screenshots/, loadtest/).
  - **M2/M3 파견 (병렬)**: m2-ad-mode (A&D: services API + 공격 제출 + 헬스체크 워커 배선 +
    A&D 웹 페이지), m3-koth-mode (KoTH: hills API + 캡처/홀딩 + TTL 토큰 + KoTH 웹 페이지).
    공유 파일(app.ts/App.tsx/i18n)은 오케스트레이터가 통합 — 스트림은 모드별 파일 소유.
    엔진(E: attackdefense/koth)/워커(F: healthcheck/ttl)는 완료 상태 → 배선에 집중.
  - **커밋 보안 검토 2건 (M1 코드, MEDIUM) — M2/M3 통합 시 반영**:
    1. events.ts 공개 읽기 권한: 비인증 GET /events가 draft 포함 전체 반환 + mapEvent
       전체 필드(scoringRules/createdBy/eventDomain) 노출. 수정: 비인증은
       published/live/scoring/finished만, GET /events/:slug는 draft면 404,
       공개용 축소 필드 projection (id/slug/name/description/status/modes/일정/locale).
    2. docker.ts ensureNetwork: catch-all이 모든 오류 삼킴 (멱등 의도하나 실제 실패도 통과).
       수정: 'already exists'(409)만 성공 처리, 나머지 rethrow (fail-closed),
       seenNetworks는 성공 확인 후 추가, destroy 시 마지막 인스턴스면 네트워크 제거.
  - **M3 KoTH 완료**: 서버 437/437 (29파일, hills 13건), 웹 100/100 (10파일), 빌드 green.
    파일: server/src/api/hills.ts (라우트 플러그인 + 워커 헬퍼 accrueKothHoldPoints/
    accrueKothCaptureTokens), web hillsClient.ts + KingOfTheHillPage.tsx + 컴포넌트 2종.
    와이어링 보고: (a) app.ts hillsRoutes 등록, (b) App.tsx 라우트
    events/:slug/king-of-the-hill, (c) ko/en 'koth.*' 키, (d) index.ts 60초 워커 틱.
    유예: 웹 페이지 레벨 테스트 (컴포넌트 테스트로 커버).
  - 다음: M2 A&D 완료 대기 → M2+M3 공유 파일 통합 (app.ts/App.tsx/i18n/index.ts) +
    보안 픽스 2건 (events.ts 권한, docker.ts fail-closed) → 전체 검증 → M2/M3 커밋.
  - **M2 A&D 완료**: 서버 437/437, 웹 100/100. services.ts (라우트 플러그인) + AttackDefense*
    웹 + servicesClient.ts. 와이어링 보고: app.ts servicesRoutes 등록, App.tsx 라우트
    events/:slug/attack-defense, i18n 'ad.*' 38키, index.ts 헬스체크 워커 배선.
    전체 빌드 GREEN 확인 (M2의 hills.ts 실패 주장은 오래된 정보 — 현재 클린).
  - **사용자 지침 수령 (최대 병렬화·자율 실행)**: 토큰 절약/에이전트 수 제한 우선시 금지,
    최대 병렬화 + 중복 검증 + 동적 에이전트 조직 + 자체 진화. 즉시 반영.
  - **Wave 1 파견 (4 병렬 에이전트)**:
    - m2m3-integration: 공유 파일 통합 (app.ts/App.tsx/i18n/index.ts) — services+hills
      라우트 등록, AttackDefense/KingOfTheHill 페이지 라우트, ad.*/koth.* i18n, 워커 배선
    - security-fixes: events.ts 공개 읽기 권한 + docker.ts ensureNetwork fail-closed
    - m4-plan: 하이브리드+커스텀 규칙 설계 문서 (docs/04-m4-plan.md)
    - m5-plan: 사이버 레인지+교육+배포+문서 설계 문서 (docs/05-m5-plan.md)
    파일 소유권 분리 (통합: 공유 파일 / 보안: events+docker / 계획: docs/) — 충돌 없음.
  - 다음: Wave 1 완료 → M2/M3 중복 검증 (아키텍처/보안/코드/성능/UI/테스트 커버리지
    복수 에이전트) → M2/M3 커밋 → M4/M5 구현 파견 (계획 문서 기반).
  - **M4/M5 설계 완료 + 구현 파견 (병렬 4 에이전트)**:
    - docs/04-m4-plan.md (548줄): 하이브리드=페이즈 오케스트레이터, 4종 집계, 규칙 엔진
      확장 (priority/emit_trigger/깊이3/사이클감지/limits), phases+phase_snapshots, T1~T9.
    - docs/05-m5-plan.md (550줄): 사이버 레인지(버전드 템플릿+기존 라이프사이클 재사용),
      교육 모드(challenge 파이프라인 재사용), 배포 강화(볼륨 픽스: /var/run/docker.sock),
      5개 테이블. **중요 발견: docker-compose 서버에 볼륨 없음 → DockerProvider 데몬 접근 불가.**
    - 실행 중: m2m3-integration, security-fixes, m4-foundation (M4 T1~T4),
      m5-implementation (M5 독립: cyberRange 엔진/M5 웹/배포픽스/운영문서 — 공유 파일
      변경은 Wave 2 통합용 제안으로 수령).
  - Wave 2 (대기): M2/M3 중복 검증 + M4 T5~T9 + M5 공유 파일 통합 (스키마/docker/wiring).
  - **Wave 1 완료분**: m2m3-integration ✅ (M2/M3 공유 파일 통합 — app.ts 라우트 등록,
    index.ts 워커 배선 [A&D HealthCheckWorker + KoTH 60초 틱], App.tsx 라우트, i18n
    ad.*/koth.* 61키, 서버 513/513, 웹 100/100, 빌드 green), security-fixes ✅ (events.ts
    공개 읽기 권한 + docker.ts fail-closed, 전체 444/446), m4-foundation ✅ (M4 T1~T4).
  - **M2/M3 중복 검증 파견 (3 리뷰어, m5/m4 구현과 병렬)**: m2m3-architect-review (기능/
    요구사항/아키텍처), m2m3-security-review (보안/격리/운영), m2m3-code-review (코드품질/
    테스트/성능/UI). 산출: .omc/reviews/m2m3-{architect,security,code}.md.
  - 실행 중 5 에이전트: m5-implementation, m4-continuation, + M2/M3 리뷰어 3인.
  - 다음: M2/M3 검증 verdict 수렴 (픽스 파견) + m5/m4 완료 → M4/M5 검증 + Wave 2 공유
    파일 통합 (M5 schema/docker/wiring, M4 app.ts/index.ts/i18n 제안 반영) → M2~M5 커밋.  - **부하 테스트 게이트 완료 (m1-loadtest-gate)**: NFR-1 4개 중 3개 MET, 1개 PARTIAL
    (1000팀 — 로컬 단일 호스트로 500팀 안정 검증: 에러 0, 134제출/s; 1000팀은 스케일아웃
    실행 필요 — 경로 문서화). 핵심 수치: 지속 100제출/s × 2분 성공 (99.6/s), p95=54.2ms
    (<150ms 목표), 제출→리더보드 반영 p95=21.5ms (<2s 목표, 사실상 동기 반영).
    증거: .omc/reviews/m1-loadtest-evidence.md + loadtest/results/ (원시 출력 5건) +
    loadtest/k6-load.js, k6-reflection.js (재현 가능). 도구: k6 v2.4.0 (GitHub 바이너리).
    부수 수정 2건: (1) **WS 구독 레이스 버그 수정** — ws.ts 메시지 리스너가 초기 스냅샷
    (async) 뒤에 등록되어 onopen 즉시 subscribe 보내는 클라이언트 (useEventSocket 패턴)의
    구독이 조용히 유실됨 → 스냅샷 블록을 리스너 등록 뒤로 이동. 기존 테스트는 스냅샷
    대기를 먼저 해서 이 레이스를 놓쳤음. 서버 테스트 411/411 통과.
    (2) 전역 레이트 리밋 하드코딩(300/분·IP) → RATE_LIMIT_MAX/WINDOW_SEC 환경변수 추가
    (기본값 불변) — 단일 생성기로 100/s 측정을 위해 필요.
    교훈: k6는 VU별 쿠키 저리를 자동 유지 — 서버가 쿠키를 Bearer보다 우선하면 시드
    신원이 흐트러짐 (명시적 Cookie 헤더로 고정). 병렬 등록 후 팀 생성 시 반드시 확인.
    상태: 서버(3001) + 컨테이너(flagstorm-lt-pg:5436, flagstorm-lt-redis:6383) 기동
    유지 중 — 검토 후 `docker rm -f`로 정리 가능. **양 게이트(E2E+부하) 충족 → M1
    완료 선언 가능.**

- **문서/제품 리뷰 (review-docs-product, 2026-12-11)**: docs/* + README 전수
  코드 대조 검증 완료. 주요 드리픽 수정: (1) 03-data-model — M4/M5 테이블 7종
  (phases/phase_snapshots/range_templates/training_progress/badges/user_badges/
  backup_snapshots) + instances.spec_snapshot 추가, Redis 키 표를 실제 구현
  (lb:bd/applied, feed:{eventSlug}, seq:, hc:{instanceId}, rt:채널)으로 갱신,
  scoring 타입 목록 보강(SECOND_BLOOD/RANGE_*). (2) operations — 메트릭 목록을
  실제(metrics.ts)와 일치, readyz 범위(DB/Redis만) 정정, METRICS_TOKEN 미구현
  표시, 복구 경로 /restore, backup.sh/offline-*.sh 참조, 스케일아웃 예시를 실제
  오버라이드 파일(scale+업스트림 열거)과 일치. (3) admin-guide — 역할 게이트
  실제 규칙(assertEventWriter), 미구현 설정 필드 백로그 표시(decayModel/
  hintRefundPolicy/ownServiceFlagPolicy/scoringModel), 엔드포인트 경로 정정
  (admin/adjust-score, restore, challenges/import), 페이즈 검증/쿼리 파라미터
  정정, 레인지 quiesce 훅 미존재 정정. (4) challenge-creator-guide — NFC/
  멀티플래그/프리픽스 미구현 표시, unlock 게이트 판정 미구현 표시, CSV 컬럼은
  클라이언트 매핑 6종만 지원(나머지 컬럼 무시), 응답 형식 정합. (5) spec — FR에
  (구현)/(백로그) 주석 16건. (6) decisions 백로그 12건 추가. (7) README — 개발
 Quickstart에 환경변수/export 절차 추가(기존엔 누락으로 기동 불가), 테스트
  인프라 자동 기동/포트 충돌 주의. (8) charter — Custom=규칙 오버레이 명시.
  교훈: 문서 드리픽은 "문서가 주장하는 필드명/경로/동작"을 코드에서 grep으로
  하나씩 확인할 때만 잡힌다 — 특히 설정 필드(저장은 되나 미소비: decayDefault/
  hintDefaultCost)와 엔드포인트 경로 계열이 반복 드리픽 원천.

- **문서 리뷰 2차 통합 (2026-12-11, 팀리드 전달 2건)**: (1) review-observability
  H-2 — operations.md §6.2 Grafana 'monitoring' 프로파일 주장이 실제 compose에
  없음(profiles 0 매치) 확인 → "번들 아님 + 수동 오버라이드 예시"로 정정. §2.2는
  compose 갱신(COOKIE_SECURE/CORS_ORIGINS/RATE_LIMIT_* FLAGSTORM_* 매핑 추가됨)에
  맞춰 서버변수-매핑 표 재작성. §4.2는 backup.sh 갱신(--clean --if-exists,
  redis-dump.rdb, MANIFEST)에 맞춰 산출물 표 + Redis 복구 절차 추가. (2) 추적
  매트릭스 — spec에 FR-J10/J11, FR-A4, FR-K6 주석 추가, creator-guide FR-J11
  문구 정정(소급 재계산 엔진 백로그), decisions.md에 "제품 완성도 갭 분류"
  절 추가((a) 구현 권고: J6/J7/J10 — (b) 백로그 유보: J11/J12/A4/A11/K1/K6/R3 —
  결정 필요: FR-G3). **신규 발견**: FR-G3 동점 체인 2단계 스펙("제출 수 최소")
  vs 구현("많을수록 우선", compareFRG3 subB-subA) 불일치 — 문서는 구현에
  정렬하고 결정 필요 항목으로 기록. 최종 teamId tie-break는 스펙에 없던
  구현 디테일 → 3개 문서(spec/creator-guide/data-model)에 반영.
