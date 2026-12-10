# M1 브라우저 E2E 증거 (FlagStorm)

- 날짜: 2026-12-10 (KST)
- 환경: Node v22.23.5, Playwright 1.65.2 (chromium headless), Vite 6.4.6 dev 서버, Fastify 서버(빌드된 `server/dist`)
- 인프라: 전용 컨테이너 `flagstorm-e2e-pg` (Postgres 16, 호스트 5437), `flagstorm-e2e-redis` (Redis 7, 호스트 6384)
  - 5436/6383은 다른 스트림 에이전트가 사용 중이어서 비충돌 포트를 선택함
- 테스트 위치: `web/e2e/jeopardy-flow.spec.ts` (+ `web/playwright.config.ts`, `web/package.json`에 `test:e2e` 스크립트 추가)
- 결과: **2 passed / 0 failed** (최종 실행 로그: `.omc/reviews/e2e-run.log`, HTML 리포트: `.omc/reviews/e2e-report/index.html`)

```
Running 2 tests using 1 worker

  ✓  1 [chromium] › e2e/jeopardy-flow.spec.ts:56:1 › core Jeopardy flow: register → login → event → challenge → team → solve → leaderboard (2.5s)
  ✓  2 [chromium] › e2e/jeopardy-flow.spec.ts:177:1 › a second user can join an existing team with the join code (1.7s)

  2 passed (5.0s)
```

## 테스트된 동작 (단계별 결과)

### 테스트 1 — 핵심 Jeopardy 플로우 (`jeopardy-flow.spec.ts:56`)

| # | 단계 | 경로 | 결과 |
|---|------|------|------|
| 1 | 회원가입 (이메일/비밀번호/표시이름/로케일) | UI `/register` | PASS |
| 2 | 로그아웃 후 재로그인 | UI 헤더 + `/login` | PASS |
| 3 | 이벤트 생성 (Jeopardy 모드 기본 체크, 슬러그 자동 생성 `e2e-jeopardy-<run>`) | UI 모달 | PASS |
| 4 | 문제 추가 (static flag `FLAG{e2e_first_blood}`, 100점, misc) | 관리자 UI `/admin/events/<slug>` | PASS |
| 5 | 이벤트 상태 draft → published 전이 | 관리자 UI 셀렉트 | PASS |
| 6 | 팀 생성 (`E2E Alpha`, joinCode 8자 대문자 영숫자) | **API** (앱에 팀 UI 없음 — 아래 갭 #1) | PASS |
| 7 | 오답 제출 → `Incorrect flag. Try again` 피드백 | UI 문제 모달 | PASS |
| 8 | 정답 제출 → `First blood! +100 pts` 피드백 | UI 문제 모달 | PASS |
| 9 | 모달 닫은 뒤 카드가 `Solved`로 갱신 | UI 보드 | PASS |
| 10 | 리더보드에 팀 점수 반영 (rank 1, total 100, jeopardy 100, 내 팀 행 하이라이트 `data-my-team`) | UI `/events/<slug>/leaderboard` | PASS |

### 테스트 2 — 조인 코드Join (`jeopardy-flow.spec.ts:177`)

| # | 단계 | 경로 | 결과 |
|---|------|------|------|
| 1 | 두 번째 사용자(주최자) 회원가입 | UI | PASS |
| 2 | 이벤트 생성 + status → published 전이 | API | PASS |
| 3 | 팀 생성 (`Beta Squad`) — 생성자는 captain으로 자동 멤버 | API | PASS |
| 4 | 격리 컨텍스트의 세 번째 사용자가 조인 코드로 Join (소문자 전송 → 서버 정규화 검증), role `member` | API | PASS |
| 5 | 팀 멤버 수 2 확인 | API `GET /teams` | PASS |
| 6 | Joiner가 UI에서 문제 풀이 → `First blood! +50 pts` | UI | PASS |
| 7 | Joiner 리더보드에 팀+점수(50) 표시, 내 팀 하이라이트 | UI | PASS |

## 스크린샷 (증거)

모두 `.omc/reviews/screenshots/`에 저장:

1. `01-event-board-with-challenges.png` — 이벤트 보드: Published/Jeopardy 배지, Misc 카테고리, "Welcome to FlagStorm" 카드(100 pts, Unsolved, solved by 0)
2. `02-challenge-modal-solved.png` — 문제 모달: 설명, 힌트 없음, 플래그 입력(`FLAG{e2e_first_blood}`)과 제출 버튼, 성공 피드백
3. `03-leaderboard-with-score.png` — 리더보드: rank 1 / E2E Alpha / total 100 / jeopardy 100 / bonus 0, 내 팀 행 하이라이트, "Live" WS 상태
4. `04-joined-team-leaderboard.png` — Joiner 관점 리더보드: Beta Squad / total 50, 내 팀 하이라이트

## 재현 명령

```bash
# 0. 의존성 (최초 1회)
npm install                                  # 워크스페이스 설치 (playwright, @playwright/test는 web devDeps에 추가됨)
cd web && npx playwright install --with-deps chromium && cd ..

# 1. 인프라 (전용 컨테이너 — 기존 5433~5435/6380~6383과 비충돌)
docker run -d --name flagstorm-e2e-pg \
  -e POSTGRES_USER=flagstorm -e POSTGRES_PASSWORD=flagstorm -e POSTGRES_DB=flagstorm \
  -p 5437:5432 postgres:16-alpine
docker run -d --name flagstorm-e2e-redis -p 6384:6379 redis:7-alpine

# 2. 빌드 + 마이그레이션
npm run build
(cd server && DATABASE_URL=postgres://flagstorm:flagstorm@localhost:5437/flagstorm npx drizzle-kit migrate)

# 3. 서버 (포트 3000)
cd server && \
PORT=3000 HOST=0.0.0.0 \
DATABASE_URL=postgres://flagstorm:flagstorm@localhost:5437/flagstorm \
REDIS_URL=redis://localhost:6384 \
SESSION_SECRET=e2e-session-secret-0123456789abcdef \
EVENT_FLAG_SECRET=e2e-event-flag-secret-0123456789abcdef \
CORS_ORIGINS=http://localhost:5173 \
NODE_ENV=development \
node dist/index.js

# 4. 웹 (포트 5173) — vite dev 사용
#    이유: vite.config.ts의 프록시(/api, /ws → 3000)는 server.proxy에만 정의되어
#    있고 preview.proxy가 없어서 `vite preview`로는 API가 동작하지 않음
cd web && npx vite --port 5173 --strictPort

# 5. E2E 실행 (별도 터미널)
cd web && npx playwright test        # 또는: npm run test:e2e -w web
```

단위 테스트 회귀 확인: `npm run test -w web` → 9 files / 91 tests passed (E2E 추가 후 재실행).
타입 체크: `npm run lint -w web` (tsc --noEmit, `e2e/`·`playwright.config.ts` 포함하도록 tsconfig include 확장).

## 발견한 갭/버그 (E2E 중 관측 — 우회하지 않고 기록)

1. **팀 생성/조인 UI 부재 (Medium)** — `web/src/api/client.ts`에 `createTeam`/`joinTeam` 클라이언트는 있으나
   어떤 컴포넌트에서도 쓰이지 않는다(팀 생성/조인 화면 없음). E2E는 API로 팀을 생성/조인하고
   나머지 플로우(이벤트·문제·제출·리더보드)는 실제 UI로 검증했다.
2. **문제 상태(status) 미노출 (Medium)** — `ChallengeForm`에 상태 필드가 없어 UI로 만든 문제는
   `draft`로 저장된다. 서버는 비-작성자에게 `published` 문제만 노출하므로(`server/src/api/challenges.ts`),
   순수 참가자가 UI로 만들어진 문제만 있는 이벤트를 보면 보드가 비어 보인다.
   이번 플로우에서는 이벤트 생성자=작성자라 organizers 뷰에서 문제visible — 참가자 관점 결함으로 기록.
3. **무점수 팀은 리더보드 미표시 (Low)** — 리더보드는 Redis ZSET(채점 이벤트 발생 팀) 기반이라
   점수가 0인 팀은 행이 없다(`server/src/realtime/leaderboard.ts` `getLeaderboard`).
   "No scores yet" 빈 상태는 존재하지만, 팀 등록만으로 행이 생기지는 않는다. 제품 의도이면 문서화 권장.
4. **이벤트 생성 기본 상태 draft (정보)** — API/UI로 이벤트를 만들어도 제출 게이트(`live`/`published`만 허용)를
   통과하려면 상태 전이가 필요하다. 테스트 1은 관리자 UI 셀렉트로, 테스트 2는 `PATCH /events/:slug/status`로 수행.

## 산출물

- 테스트: `web/e2e/jeopardy-flow.spec.ts`, 설정: `web/playwright.config.ts`
- 실행 로그: `.omc/reviews/e2e-run.log`, HTML 리포트: `.omc/reviews/e2e-report/index.html`
- 스크린샷: `.omc/reviews/screenshots/01..04-*.png`
- 실패 시 디버그 아티팩트(트레이스/스냅샷)는 실패 재현 시에만 `.omc/reviews/e2e-artifacts/`에 생성됨 (최종 실행은 통과라 비어 있음)