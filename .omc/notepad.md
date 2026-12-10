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
  - 통합 체크리스트 (모든 스트림 완료 시):
    1. 전체 빌드: npm run build (shared→server→web)
    2. 전체 테스트: npm test (shared 13 + server 전체 + web 57)
    3. 보안 픽스 반영 검증: A 4건(export 권한, DSL 스키마, 쿠키 secure, 타이밍), B 1건(ReDoS), C 2건(WS 인증/상한)
    4. 경로 계약 정렬: A가 Stream D 경로(submit slug/uuid 이중 해석, /status 라우트) 반영 확인
    5. E2E 스모크: docker compose 기동 후 실제 제출→리더보드 플로우
    6. 커밋 + 마일스톤 M1 리뷰 에이전트 (아키텍처/보안/코드 3인)