# review-testing learnings (Testing/QA dimension, 2026-12-11)

## 테스트 인프라 토폴로지 (세 겹)
1. **공유 통합 인프라** (vitest global-setup 보장): `flagstorm-a-pg` 5433 / `flagstorm-a-redis` 6380 — `test/infra.ts`의 TEST_DATABASE_URL/TEST_REDIS_URL. 마이그레이션 해시 기반 self-heal + advisory lock 직렬화.
2. **E2E 인프라** (수동 기동): `flagstorm-e2e-pg` 5437 / `flagstorm-e2e-redis` 6384. 서버는 호스트 프로세스 `node server/dist/index.js` (:3000), 웹은 vite dev (:5173). **서버 재시작 시 환경변수 인라인으로 전달** (서브셸 파이프 export는 바깥 셸에 유실됨 — 이번 세션에서 겪은 함정).
3. 과거 b/c 스트림 전용 컨테이너(5434/5435, 6382)는 수동 기동 예정이라 미기동 시 스위트 전체가 조용히 skip → 사어화. **이번 리뷰에서 기본값을 공유 인프라로 재지정** (FLAGSTORM_B_PG_URL/FLAGSTORM_C_* 오버라이드 유지).

## 도메인 테스트 계약 (소스 변경 반영 완료)
- **KoTH 홀딩 크레딧**: `computeHoldPointsEvents`는 endAligned(60초 에폭 경계)까지 크레딧 — 부분 창은 다음 배치로 이연(유실 아님). 테스트는 (a) 에폭 정렬 now 주입(`alignedNow()` 헬퍼, hills.test.ts) 또는 (b) `rate × floor((endAligned − start)/1000)` 수식 단정(koth.test.ts P2 속성)으로 기술. 호출자는 지급 정수초로 lastCreditedAt 전진.
- **HealthCheckWorker**: `start()`가 즉시틱(동기 `void this.tick()`) + H-2 재진입 가드(`ticking`) → 수동 `runOnce`는 조용히 스킵될 수 있음. **결정적 구동 = 가짜 타이머 + setInterval 진행** (workers/healthcheck.test.ts 패턴). hybrid-flow T7도 이 패턴으로 전환.
- **DockerProvider 기본 클라이언트 경로**: 단위 테스트는 전부 피그 주입(`opts.docker`)이라 기본 경로(import('dockerode') 클래스 → 인스턴스화 누락) 결함을 놓침. `vi.mock('dockerode')` + opts 없는 생성으로 기본 경로를 직접 검증하는 테스트 패턴 도입 (docker.test.ts 말미). 결함은 세션 중 소스 에이전트가 수정 완료.

## Playwright 함정
- `role=status`는 접근성 이름이 author 전용(콘텐츠 아님) → `getByRole('status', { name })`으로 토스트를 못 잡음. **`.filter({ hasText })` 사용.** 관리자 페이지는 status 영역 2개(토스트 + StatsDashboard 라이브 영역)라 strict mode 위반 주의.
- **E2E 동시 실행 금지**: 두 스위트가 `.omc/reviews/e2e-artifacts`를 공유해 trace/screenshot ENOENT 충돌 + 결과 오염. 전경 실행 1회로 판정.
- KoTH 홀딩 E2E는 60초 워커 틱 대기 — 폴링 간격 5/10/15초 + 120초 타임아웃이 현실적 (관측 16~32초).

## 검증 게이트 결과 (2026-12-11 01:45 KST 기준)
- shared 13/13 · server 776/776 (43 files) · web unit 188/188 (28 files) · E2E 11/11 (5 specs) · server build(tsc) 통과 · web lint 0 errors.

## 미해결 커버리지 갭 (소스 오너 권장사항으로 전달됨)
- FR-J14 NFC 정규화 미적용 (normalizeFlag은 trim/caseInsensitive만). FR-J10 hintRefundPolicy는 세션 중 소스 에이전트가 구현 진행 (HINT_REFUND 타입 추가 확인됨).
- FR-P2 웹훅: 스키마만 존재, 구현/테스트 없음. FR-R3 SSE 폴백: 미구현. FR-R2 재연결 갭 충전(seq): 클라이언트 미사용.
- FR-J6 문제 공개 게이트(시간/선행 풀이 조건): 힌트 revealAt만 검증됨. FR-J7 개인전 집계: 팀전만 검증. FR-K11 품질 티어: 미구현.
- 모드별 E2E: Jeopardy/A&D/KoTH/팀 + (추가됨) Hybrid/CyberRange/Training/관전 — 전 모드 브라우저 커버리지 확보. NFR-4 접근성: Modal 테스트 추가, 키보드 완주 E2E는 여전히 갭.

## 팔로업 라운드 (2026-12-11 02:00 KST경)
- 팀 리드 Engines 2차 통합 보고 수신 — koth/hills 갱신 요청은 이미 1차 라운드에 반영 완료됨 (endAligned 계약). 추가 보강: P2 속성 2건에 `Σ subject.seconds === 독립 공식` 장부 결합 단정 (리드 제안 `Σ d1.subject.seconds`를 오라클로 채택하되, 독립 공식 오라클 유지 + 양쪽 검증).
- providers/index.ts TS2352 3건(행 172/256/317) 해소 확인: `specToSnapshot()` 헬퍼 + 이중 캐스트(`as unknown as Record<string, unknown>`) — 인터페이스→Record 직접 캐스트 회피 패턴. server lint 0 errors.
- hybrid-flow T9 '제출 500'은 동시 소스 편집 중 일시 상태 — 재현 안 됨, 18/18 green 확인.
- **운영 패턴**: E2E 검증 전 (1) `npm run build -w server` (2) 실행 중 서버 pid의 environ에서 환경변수 캡처 (`tr '\0' '\n' < /proc/PID/environ`) (3) kill → `set -a; . envfile; set +a`로 재시작 (서브셸 파이프 export는 유실 — 함정 주의) (4) healthz 확인 후 E2E. 세션 시크릿 보존하면 기존 토큰 유효.
- 최종 게이트 (재시작 후): server 776/776 · web 189/189 · shared 13/13 · E2E 11/11 · build/lint 0 errors.