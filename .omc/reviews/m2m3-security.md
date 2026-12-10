# M2 (Attack & Defense) + M3 (King of the Hill) 보안 리뷰

**Reviewer:** m2m3-security-review · **Date:** 2026-12-10 · **Scope:** services.ts, hills.ts, index.ts(워커 와이어링), engines/attackdefense.ts, engines/koth.ts, workers/healthcheck.ts, providers/docker.ts+probe.ts, AttackDefensePage/KingOfTheHillPage + 컴포넌트, deploy/
**Risk Level:** HIGH (CRITICAL 0 · HIGH 2 · MEDIUM 5 · LOW 5)
**Verdict:** APPROVE_WITH_CHANGES — 아키텍처·인증·격리·XSS·시크릿 관점은 통과. 채점 무결성(ADR-004) 관련 HIGH 2건 수정 머지 전 필수.

## HIGH

### H-1. A&D 공격 채점이 공격자 자유도 기반 — basePoints 임의 설정 + 증거 검증/승인 큐 부재
- **Location:** `server/src/api/services.ts:249-256` (attackSchema), `:774` (basePoints = 요청값), `:817-827` (자동 채점)
- **Exploitability:** 원격, 인증된 팀 멤버 1명. 이벤트 상태 게이트(live/published)만 통과하면 됨.
- **Blast Radius:** 리더보드/대회 결과 전체. `pointsDelta = floor(basePoints × attackWeight)`에서 basePoints를 공격자가 1~100000 자유 선택, payload(공격 증거)는 어떤 검증도 없이(정규식/정적 자동검증 없음, FR-A3 수동 승인 큐 없음) 즉시 점수 확정. 무제한 제출(전역 IP당 300/분만 적용).
- **Scenario:** 팀 A 멤버가 `POST /api/events/demo/services/{svc}/attacks` `{idempotencyKey:"k1", payload:"x", basePoints:100000}` 반복 → 제출당 +100000점. 검증 없는 자동 승인.
- **Fix:** basePoints를 이벤트/서비스 설정(운영자 소유)에서 파생 — 요청 스키마에서 제거하거나 서버 상수로 클램프:
  ```ts
  // services.ts attackSchema
  const attackSchema = z.object({
    idempotencyKey: z.string().min(1).max(200),
    payload: z.string().min(1).max(5000),
    // basePoints 제거 — 이벤트 설정에서 결정
  });
  // 채점 시:
  const basePoints = adConfig?.basePointsPerAttack ?? DEFAULT_ATTACK_BASE_POINTS;
  ```
  추가로 FR-A3 검증 경로 구현: 이벤트 설정에 공격 검증 규칙(regex/static) 추가 또는 FR-A12 관리자 승인 큐(pending → 승인 시점 점수 확정) 도입.

### H-2. 방어 점수가 '상태 전이'당 1틱만 지급 — 재시작/서비스 churn으로 무한 그라인딩
- **Location:** `server/src/workers/healthcheck.ts:290-298` (전이에서만 emitScore), `server/src/index.ts:251-296` (onScore → 틱 이벤트 1개), `server/src/api/services.ts:597-698` (restart, 기본 unlimited, 팀당 레이트리밋 없음)
- **Exploitability:** 원격, 팀 멤버. FR-A2는 "헬스 성공 시 방어 점수 **누적**(초당 점수율 × 가중치)"인데 구현은 결정적 up/down 전이당 `floor(defenseRatePerSec × checkIntervalSec × defenseWeight)`(기본 30점) 1회만 지급.
- **Blast Radius:** 점수 무한 팜. `POST .../restart`(기본 정책 unlimited) 또는 DELETE+POST 사이클마다 새 up 전이 → +30점/사이클. DELETE+재생성은 새 serviceId → 새 원장 키(`ad_def:{serviceId}:{tickTs}`)라 dedup 차단 ineffective.
- **Scenario:** 팀 B가 2분마다 재시작 반복 → 시간당 ~900점, 무한 누적. 정상 운영 팀(서비스 켜놓고 방치)은 전이 1회분만 획득 — 그라인딩 팀이 오히려 벌 점수 큼.
- **Fix:** 체크 틱마다 연속 지급 — onStateChange(모든 전이) 또는 별도 틱 루프에서 매 체크마다 `computeDefenseTickEvents` 호출(엔진 키가 틱 경계 정렬이라 중복 지급 없음). 동시에 restart 팀당 레이트리밋 + 기본 `restartPolicy: 'limited'`(maxRestarts 유한) 권장.

## MEDIUM

### M-1. KoTH 캡처 토큰 보너스 — 만료 시점 소유권 미확인 (FR-K3 "TTL 내 유지 시 보너스" 미강제)
- **Location:** `server/src/api/hills.ts:386-424` (accrueKothCaptureTokens), `server/src/engines/koth.ts:262-288`
- **Scenario:** 토큰은 캡처 시 발급되지만 `computeCaptureTokenEvents`는 enabled+만료만 확인, 워커는 `hill_states.ownerTeamId === token.teamId`를 검증하지 않음. 팀 A가 언덕 캡처 → 즉시 팀 B에게 양보해도 A는 만료 시 `KOTH_CAPTURE_BONUS` 수령. 2개 담합 팀이 교대 캡처(재캡처 409 회피)하면 토큰당 보너스 무한 반복.
- **Fix:** accrueKothCaptureTokens에서 hill_states 조인 후 현재 소유팀과 토큰 팀 일치 토큰만 평가:
  ```ts
  // 소유권 확인 추가
  const [state] = await db.select().from(hillStates).where(eq(hillStates.hillId, hill.id));
  if (state?.ownerTeamId !== t.teamId) continue; // 미보유 토큰 보너스 SKIP
  ```

### M-2. M2/M3 참가자 라우트에 팀당 레이트리밋 없음 (공격/캡처/재시작)
- **Location:** `services.ts:742` (attacks), `hills.ts:618` (capture), `services.ts:597` (restart) — 전역 IP당 300/분만 적용. Jeopardy 제출은 팀당 60/분 Redis RL 있음(`submissions.ts:384-400`).
- **Scenario:** 다중 계정/IP로 팀당 의례를 훨씬 초과 스팸 → H-1/H-2 증폭 + 원장/피드 플러딩(가용성).
- **Fix:** 제출과 동일한 Redis 패턴 재사용 — `rl:{eventId}:{teamId}:attacks` / `:captures`, 이벤트 설정으로 상한 구성, 초과 시 429 + 감사 기록.

### M-3. 헬스체크 프로브 SSRF — 리다이렉트 추종 + boolean oracle
- **Location:** `server/src/providers/probe.ts:42` (`redirect: 'follow'`), `services.ts:181-191` (팀 제어 path/expectStatus/expectBody)
- **Scenario:** 팀 서비스(컨테이너 내 임의 코드)가 `302 Location: http://169.254.169.254/...` 등 내부 URL로 리다이렉트 → 서버 프로브가 추종. 팀은 expectBody/expectStatus로 내부 응답에 대한 pass/fail oracle 확보(클라우드 메타데이터/내부 서비스 reconnaissance). TCP 헬스체크 커스텀 포트는 서버 호스트 포트를 스캔하는 oracle기도 함(L-2).
- **Fix:** `redirect: 'manual'`(3xx는 expectStatus 일치 시만 ok) 또는 리다이렉트 대상 호스트를 원래 엔드포인트 호스트로 제한. 선택: 프로브 대상 IP가 link-local/private 대역이면 차단.

### M-4. service_healthy 캡처 조건이 프로덕션 와이어링에서 절대 성립 불가
- **Location:** `index.ts:233-297` (onStateChange 미와이어) → `services.lastCheckOk`/`lastCheckAt` 영구 NULL → `hills.ts:717-722` + `engines/koth.ts:83-84`에서 항상 `service_check_unknown` 미캡처.
- **Failure:** M3 service_healthy 언덕은 캡처 영구 실패(기능 시나리오 E2E에서 발견 필요). 보안 관점: 캡처 조건 검증 로직은 하나도 타지 않은 채 운영.
- **Fix:** HealthCheckWorker에 `onStateChange` 와이어링 추가 — `services.lastCheckOk/lastCheckAt/status` 갱신(up→running/true, down→unhealthy/false). services.ts 헤더 가이드의 선택 항목을 필수 와이어링으로 승격.

### M-5. drizzle-orm 0.36.4 — HIGH 권고 GHSA-gpj5-g38j-94v9 (SQL identifier 미이스케이프)
- **Location:** `node_modules/drizzle-orm` (<0.45.2), 수정: 0.45.4 (breaking change)
- **Exploitability in this codebase:** 낮음 — `sql` 템플릿 사용부는 값 파라미터화(`sql\`${services.id}::text = ${param}\``), 식별자 정적. 사용자 제어 식별자 경로 없음. 그럼에도 감사 HIGH 항목 해소 + 심층 방어로 업그레이드 권장.

## LOW

- **L-1. 공격 멱등성 키가 대상 서비스에 미스코프** — `services.ts:791,821` 키 `ad_atk:{teamId}:{clientKey}`에 serviceId 미포함. 같은 키로 다른 서비스 공격 시 200 재전송 응답이 새 대상을_claim_하지만 원장 이벤트는 기존 대상 참조(semantic 불일치, 중복 지급은 없음). Fix: 키에 serviceId 포함.
- **L-2. TCP 헬스체크 커스텀 포트가 서버 호스트를 프로브** — `probe.ts:63,88-92` `withPort()`가 `localhost:{팀포트}` 생성(호스트). 잘못된 헬스 신호 + 호스트 포트 스캔 oracle(노이즈 큼). Fix: 매핑된 컨테이너 포트 또는 팀 네트워크 내 컨테이너 DNS 프로브.
- **L-3. 공격 증거(payload) 미보존** — 공격 원문이 어디에도 영속되지 않음(서브미션 행 없음, 감사 로그/원장 subject에 payload 없음). FR-A12(증거 분쟁 큐)·A09(보안 이벤트 기록) 공백. Fix: 공격 제출을 submissions 테이블(kind='attack')에 영속하거나 감사 로그 after에 payload 저장.
- **L-4. 모드 워커가 이벤트 상태 미게이팅** — `accrueKothHoldPoints`/A&D 워커가 이벤트 status(live/scoring)와 무관하게 동작, 이벤트 종료(finished/archived) 후에도 홀딩/방어 점수 지속 누적(드립트). Fix: 이벤트 상태 확인 후 채점, 종료 시 워커 정지.
- **L-5. 세션 토큰 localStorage 이중 보관 + WS ?token= 쿼리** — `AuthContext.tsx:13-27`, `useEventSocket.ts:36-41`. 앱 로그 마스킹(`maskTokenInUrl`) 있음. 중간 프록시 유출 가능 + XSS 시 BLASTRadius 확장(현재 XSS 벡터 미발견). 수용 가능 — 장기적으로 단기 WS 티켓 권장.

## 관찰 (문제 없음 — 검증 완료)

- **Authz/IDOR:** 모든 M2/M3 쓰기 라우트 requireAuth + 소유권 검증(서비스: assertCanManage=organizer/admin/이벤트생성자/소유팀, 언덕: assertEventWriter, 캡처: 팀 멤버십). 조회는 모두 이벤트 스코프(findServiceByParam/findHill) → IDOR 없음.
- **원장 멱등성:** `ledger/store.ts` UNIQUE(idempotency_key)+ON CONFLICT DO NOTHING — 동시 중복 공격/캡처도 이중 지급 불가. 결정적 키(ad_atk/ad_def/koth_hold/koth_tok) 설계 올바음.
- **프로토타입 오염:** `deepMergeConfig`가 __proto__/constructor/prototype 스킵(shared/src/types.ts:869-895) + zod가 미지정 키 스트립.
- **XSS:** web 소스에 dangerouslySetInnerHTML/innerHTML 없음, MarkdownLite는 React 요소 생성, CSP 설정(API: app.ts:171 `default-src 'self'`, 웹: nginx.conf 종합 CSP). 서비스명/언덕 설명/공격 근거 모두 React 이스케이프 경유.
- **시크릿:** 하드코딩 시크릿 스캔 결과 없음. 시크릿은 zod 검증 환경변수(SESSION_SECRET/EVENT_FLAG_SECRET min 16). M2/M3 응답/로그에 플래그 노출 없음.
- **컨테이너 격리(NFR-3):** DockerProvider — cap_drop ALL, non-root(65534), PidsLimit 256, ReadonlyRootfs, Memory/MemorySwap/CpuShares 쿼터, 팀별 격리 네트워크(fail-closed). 양호.
- **CSRF:** 세션 쿠키 sameSite=lax + CORS 명시적 오리진만 credentials 허용 — cross-site 상태 변경 차단. 충분.
- **인증:** argon2id, 타이밍 안전 비교, 더미해시(사용자 열거 완화), 로그인 전용 레이트리밋(10/분), HMAC-SHA256 세션 토큰 + 만료 검증.

## OWASP Top 10 커버리지

| OWASP | 상태 | 근거 |
|---|---|---|
| A01 Access Control | PASS | 전 라우트 인증+소유권, 이벤트 스코프 조회 |
| A02 Crypto Failures | PASS | argon2id/HMAC-SHA256, 시크릿 환경변수, Caddy TLS |
| A03 Injection | PARTIAL | SQL 파라미터화/zod/오염 방지 OK — H-1(채점 입력), M-3(SSRF), M-5(의존성) |
| A04 Insecure Design | PARTIAL | H-1/H-2/M-1 채점 설계 공백(FR-A3/A2/K3) |
| A05 Misconfiguration | PASS | 보안 헤더/CSP/비루트 컨테이너 — L-5, docker.sock 트레이드오프 문서화됨 |
| A06 Vulnerable Components | PARTIAL | M-5 drizzle HIGH 권고(현재 코드base Exploitability 낮음) |
| A07 Auth Failures | PASS | 해싱/세션/토큰 검증 모두 양호 |
| A08 Integrity Failures | PARTIAL | 원장 append-only+멱등 OK — M-1/M-2 무결성 구멍 |
| A09 Logging Failures | PARTIAL | 감사 로그 전 액션 기록 OK — L-3 공격 증거 미보존 |
| A10 SSRF | PARTIAL | M-3 프로브 리다이렉트 추종 |

## 수정 우선순위

1. H-1 (basePoints 서버 결정 + 공격 검증/승인 큐) — 머지 블로커
2. H-2 (방어 점수 틱 단위 누적 + 재시작 제한) — 머지 블로커
3. M-1 (토큰 보너스 소유권 확인), M-4 (lastCheckOk 와이어링) — M3 E2E 전
4. M-2 (팀당 레이트리밋), M-3 (프로브 리다이렉트), M-5 (drizzle 업그레이드) — 1스프린트 내
5. L-1~L-5 — 백로그
