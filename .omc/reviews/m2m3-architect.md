# M2 (Attack & Defense) + M3 (King of the Hill) — 아키텍처 리뷰

> 리뷰어: architect (독립, READ-ONLY) · 날짜: 2026-12-10
> 근거 문서: docs/01-charter.md §4·§5, docs/02-spec.md FR-A1..A14 / FR-K1..K11 / §7, docs/03-data-model.md §1.7-1.10 / §3, docs/decisions.md ADR-004
> 검증: 서버 테스트 588/588 통과 (33 파일, `npm run test -w server`, 2026-12-10 21:55 실행). KoTH 홀딩 크레딧 결함은 엔진 알고리즘 재현 시뮬레이션으로 실증 (아래 Finding 2).

## VERDICT: REQUEST_CHANGES

구조는 건전하고(엔진 순수 함수 + 원장 파이프라인 + 플러그인 일관성), 테스트는 green이다.
그러나 두 모드의 **채점 정확성**에 CRITICAL 결함 2건이 있다 — 헌장 원칙 3 "채점은 제품이다"와
NFR-2(채점 정확성)에 대한 직접 위반이다. 지정된 결함 3건(Finding 1-3)을 수정하기 전까지
M2/M3 완료 선언은 게이트 미충족이다. 수정 범위는 좁다(아키텍처 재작업 아님).

---

## 1. 커버리지 매트릭스 (FR → 상태 → 근거)

### Attack & Defense (FR-A1..A14)

| FR | 상태 | 근거 (file:line) |
|---|---|---|
| FR-A1 서비스=(이름,프로토콜,포트,헬스체크) | 구현 | services.ts:234-241 (createServiceSchema), schema.ts:282-308 |
| FR-A2 헬스체크 HTTP/TCP + 방어점수 누적 | **부분** | 헬스체크 설정·주기 와이어링 존재(index.ts:246-247)이나 방어 점수가 상태 **전이당 1회**만 발생 — 틱당 누적이 아님 (Finding 1) |
| FR-A3 공격 채점 (자동 검증 또는 수동 승인) | **부분** | 공격 제출 즉시 채점(services.ts:742-885). payload 자동검증(정규식/정적)도 수동 승인 큐도 없음 (Finding 4) |
| FR-A4 공격 대상 귀속 튜플 | 부분 | 튜플은 subject에 기록(attackdefense.ts:308-315). 대상팀 확인/자동 검증 게이트 없음 — 점수 즉시 확정 |
| FR-A5 다운타임 페널티 옵션 | 부분 | 엔진+와이어링 존재(attackdefense.ts:200-223, index.ts:281). 그러나 down 전이당 1회 — 다운 중 틱당 페널티 아님 (Finding 1 동루트) |
| FR-A6 재시작 규칙 (무제한/횟수제한/자동) | 부분 | 수동 재시작 3정책 구현(services.ts:597-698). 'auto'는 수동 재시작 게이트일 뿐 — 실패 시 **자동 재시작 메커니즘 부재** |
| FR-A7 인스턴스 라이프사이클 (지연생성/TTL/리셋) | 부분 | 지연생성(services.ts:427-459)·리셋(services.ts:654-657, providers/index.ts:218-248) 구현. **TtlReclaimWorker가 index.ts에서 미시동** — 아이들 TTL 회수가 실제로 동작 안 함 (Finding 6) |
| FR-A8 팀 간 네트워크 격리 + 호스트 라우팅 | 부분 | 팀별 docker 네트워크(docker.ts ensureNetwork), publicHost=프로바이더 엔드포인트(services.ts:449-453). `{team}.{eventDomain}` 호스트 라우팅 미구현(docker.ts:97-132, host:port 엔드포인트) |
| FR-A9 A&D 리더보드 (공격+방어 분리, 실시간) | 구현 | realtime/helpers.ts:39-43 (버킷 매핑), LeaderboardTable.tsx:24-27 (공격/방어 컬럼), WS 증분 반영 |
| FR-A10 K-of-N (2-of-3) 플래키 대응 | 부분 | 엔진 구현(attackdefense.ts:79-117), 워커 사용(index.ts:236-237). "모호한 케이스 로그 보존" — flaky 상태가 메모리에만 존재, onStateChange 미와이어로 미영속 (Finding 7) |
| FR-A11 자사 서비스 플래그 정책 | 부분 | evaluateOwnServiceFlag 구현(attackdefense.ts:342-356), 하드코딩 'half_points'로 와이어링(services.ts:169,775-786). **이벤트 설정 가능 안 함** (스펙: "이벤트 설정으로 거부/부분 점수 선택") |
| FR-A12 증거 분쟁 관리자 큐 | **누락** | 공격 payload(증거)가 어디에도 영속되지 않음 — 채점 후 폐기(services.ts:842-869, 감사로그 after에 payload 없음) |
| FR-A13 재시작 시 틱 재개/부분틱 비례/레이트 조이너 정규화 | **거의 누락** | normalizeServiceCount 존재(attackdefense.ts:261-264)하나 어떤 채점 경로에서도 **미사용**. 이벤트 경계 부분 틱 비례 채점 없음 |
| FR-A14 SLA 기반 방어 점수 옵션 | **누락** | 스펙 §8이 M2에 매핑. 엔진/설정 어디에도 SLA 계산 없음 (AttackDefenseEventConfig에 필드 부재, types.ts:170-181) |

### King of the Hill (FR-K1..K11)

| FR | 상태 | 근거 (file:line) |
|---|---|---|
| FR-K1 언덕 정의 (조건, 동시 소유자) | 부분 | service_healthy/flag_submit 조건 구현(hills.ts:169-178, koth.ts:72-115). maxOwners 수락(hills.ts:504)하나 >1은 first-come 단일 소유로 동작 — 문서화된 한계(hills.ts:18-20, hill_states 단일 컬럼 schema.ts:332-340) |
| FR-K2 홀딩 점수 초당 누적 | **부분+결함** | 엔진+60초 틱 와이어링 존재(index.ts:300-314). 그러나 정렬되지 않은 틱 + lastCreditedAt:null로 홀딩 점수 **결합별 과소 크레딧** (Finding 2) |
| FR-K3 캡처 토큰 TTL 보너스 | 부분 | 토큰 발급+만료 보너스 구현(hills.ts:790-841, accrueKothCaptureTokens hills.ts:386-424). 그러나 만료 시 **팀이 여전히 언덕을 보유하는지 확인 안 함** — "TTL 내 유지 시 보너스" 미충족 (Finding 5) |
| FR-K4 언덕 로테이션 | 부분 | computeRotationEvents 구현(koth.ts:510-541)하나 **런타임 경로에서 미호출**. accrueKothHoldPoints가 로테이션 활성 언덕으로 필터링 안 함 (hills.ts:74-77이 호출자 책임이라 문서화) |
| FR-K5 KoTH 리더보드 + 실시간 소유권 | 구현 | 버킷 realtime/helpers.ts:44-46, koth 컬럼 LeaderboardTable.tsx:28-30. 소유권 표시는 10초 폴링+캡처 후 즉시 refetch(KingOfTheHillPage.tsx:37-43,68-71). 언덕 WS 푸시 없음(문서화된 한계) |
| FR-K6 관전 모드 | 부분 | 언덕 GET 엔드포인트 공개(hills.ts:541-566, requireAuth 없음). KoTH 페이지 비로그인 접근 가능. WatchPage에 언덕 상태 미통합 |
| FR-K7 토큰 팀 바인딩 | 구현(자명) | validateTokenOwnership(koth.ts:296-298) 발급 시 호출(hills.ts:803). 토큰 **제출식 캡처 엔드포인트 없음** — 캡처 시 자동 발급 (설계 노트) |
| FR-K8 홀더 AFK 자동 해제 | 부분 | evaluateAutoRelease 구현(koth.ts:343-356)하나 **어떤 워커 경로에도 미와이어** (엔진+문서만 존재) |
| FR-K9 킹 파일 손상 처리 | 부분/누락 | evaluateKingFileState+computeCorruptedIntervalEvents 구현(koth.ts:384-465)하나 미와이어 — 킹 파일 워커 부재. DB 기반 KoTH에 파일 개념 없음 (함수는 추상적) |
| FR-K10 언덕별 체크 인터벌 | 부분 | 전역 고정 60초 틱(index.ts:310). hillConfigSchema에 인터벌 필드 없음(hills.ts:181-191) — 스펙은 언덕별 설정 요구 |
| FR-K11 품질 티어 스코어링 | **누락** | 스펙 §8이 M3에 매핑. KothEventConfig에 scoringModel 필드 없음(types.ts:183-192), 티어 로직 없음 |

---

## 2. Findings (우선순위)

### CRITICAL

**Finding 1 — A&D 방어 점수가 상태 전이당 1회만 지급 (FR-A2 위반, 채점 과소)**
- 근거: HealthCheckWorker는 결정적 상태 **전이**에서만 onScore를 방출한다
  (workers/healthcheck.ts:290-298 — `up && last!=='up'` / `down && last!=='down'`).
  index.ts:251-296의 onScore 핸들러는 전이마다 computeDefenseTickEvents를 **1회** 호출한다.
- 결과: 1시간 연속 정상 SERVICE는 방어 점수 1틱분(Floor(rate×interval×weight))만 획득.
  FR-A2는 "초당 점수율 × 가중치" **누적**을 명시 — rate=1, interval=30이면 1시간 업타임에
  3600점이어야 하나 30점(120배 과소). FR-A5 다운타임 페널티도 동일 원인(전이당 1회).
- 수정(소규모, 스키마 변경 없음): A&D 이벤트마다 틱 루프 추가 — KoTH의 setInterval과 동일 패턴.
  매 체크 주기마다 실행 중인 모든 서비스에 computeDefenseTickEvents를 호출하면 엔진의
  틱 정렬 멱등 키(`ad_def:{serviceId}:{tickTs}`, attackdefense.ts:186)가 중복을 이미 차단.
  services.ts 헤더 와이어링 가이드(105-109행)가 이 접근을 명시적으로 권유하나 index.ts가 미실천.
  전이 기반 onScore는 즉시 피드백으로 유지 가능(같은 키이므로 중복 지급 없음).

**Finding 2 — KoTH 홀딩 점수, 정렬되지 않은 60초 틱 + lastCreditedAt:null로 결합별 과소 크레딧 (FR-K2 위반)**
- 근거: index.ts:303-310 — `setInterval(..., 60_000)`는 이벤트 라이브 전이 시각의 위상(phase)에서
  시작하며 **에폭 60초 경계에 정렬되지 않는다**. accrueKothHoldPoints는 lastCreditedAt: null
  (hills.ts:371) — 매 틱 heldSince부터 전 창 재계산.
- 메커니즘: 각 60초 홀딩 창은 "마지막 창"으로 **처음** 방출될 때의 경유 시간(부분)으로 동결된다.
  이후 재계산은 같은 멱등 키(`koth_hold:{hill}:{team}:{tick}:{batchStartTick}`, koth.ts:201)로
  dedup되어 전체 60초로 갱신되지 않는다.
- 실증(엔진 알고리즘 재현 시뮬레이션, 600초 홀딩, rate=1):
  - 위상 0초 → 600 크레딧 (100%), 위상 10초 → 100 (17%), 위상 20초 → 200 (33%),
    위상 30초 → 300 (50%), 위상 40초 → 400 (67%), 위상 50초 → 500 (83%).
  - **평균 약 50% 과소 크레딧, 캡처/워커 시작 위상에 의존한 결정적 편향.**
- hills.ts:41-43이 이미 해결책을 문서화("워커 틱을 60초 에폭 경계에 정렬")하나 index.ts가 미실천.
- 수정(소규모): 초기 지연을 에폭 경계에 정렬 —
  `const delay = 60_000 - (Date.now() % 60_000); setTimeout(() => { tick(); setInterval(tick, 60_000); }, delay);`
  시뮬레이션 검증: 정렬 틱 + heldSince 임의 시각 → 크레딧 비율 1.00 (편향 제거).
  대안: lastCreditedAt을 Redis 핫 상태(`koth:{eventId}:hill:{hillId}` 해시, data-model §2)에 영속 —
  스키마 변경 없이 노 드리프트 주석(koth.ts:159-163)이 설계한 경로.

### MAJOR

**Finding 3 — services.lastCheckAt/lastCheckOk가 프로덕션에서 기록되지 않음 (관측성 + service_healthy 캡처 죽은 경로)**
- 근거: 스키마에 컬럼 존재(schema.ts:299-300), 매퍼가 반환(mappers.ts:215-216),
  KoTH service_healthy 캡처가 lastCheckOk를 **읽는다**(hills.ts:720).
  그러나쓰는 코드 경로가 **전무** — grep 결과 읽기(hills.ts:720, engines)와 �핑만 존재.
  index.ts의 워커 구성은 onStateChange를 전달하지 않는다(index.ts:233-297).
- 결과: (a) A&D 페이지 헬스 인디케이터가 항상 "Unknown"(AttackDefenseServiceCard.tsx healthOf),
  (b) 프로덕션에서 service_healthy 언덕은 항상 `service_check_unknown`으로 미캡처
  (hills.test.ts:421-459는 lastCheckOk를 DB에 직접 심어 통과 — 프로덕션 경로와 다름).
- 수정: 워커에 onStateChange 와이어링 — 인스턴스→서비스 역참조(instances.refId) 후
  `lastCheckAt: change.at, lastCheckOk: (up→true / down→false / flaky→보존), status: (up→running / down→unhealthy)` 갱신.
  Finding 1의 틱 루프가 이 필드를 읽으므로 두 수정은 함께 필요.

**Finding 4 — 공격 증거(payload) 미영속 + 검증 부재 (FR-A3 부분, FR-A12 누락)**
- 근거: 공격 핸들러는 body.payload를 검증·저장하지 않는다(services.ts:742-885).
  computeAttackPointEvents의 subject에 payload 필드 없음(attackdefense.ts:297-318).
  감사로그 after에 basePoints/weight/pointsAwarded만(services.ts:856-869).
- 결과: FR-A3 "자동 검증(정규식/정적) 또는 수동 승인(운영자 큐)" 어느 것도 없음 — 모든 비어있지
  않은 payload가 즉시 점수. FR-A12 "제출 아티팩트 + 체커 로그 보존" 미충족 — 분쟁 시 재현 불가.
- 수정(최소): 공격 채점 이벤트를 submissions 테이블이 아니라 원장 subject에 payload 스냅샷 보존
  (스키마 동결 제약 우회), 또는 attack 전용 경량 영속 테이블. 검증은 v1에서 "수동 승인 큐"보다
  자동 검증(정규식)이 저렴 — 이벤트 설정에 옵션 필드 추가로 진행.

**Finding 5 — 캡처 토큰 보너스가 "TTL 내 소유 유지" 조건 미확인 (FR-K3)**
- 근거: accrueKothCaptureTokens(hills.ts:386-424)는 만료된 토큰에 대해 hill_states 소유권을
  조회하지 않는다. computeCaptureTokenEvents의 전제가 "호출자 책임: hill_states.ownerTeamId로
  검증"(koth.ts:249-252)이라 문서화하나 호출자가 검증 안 함.
- 결과: 팀이 캡처→토큰 발급→다음 분에 언덕을 잃어도 만료 시 KOTH_CAPTURE_BONUS 수령.
  FR-K3 "TTL 내 유지 시 보너스" 위반.
- 수정: accrueKothCaptureTokens에서 hill_states 조회 후 `ownerTeamId === t.teamId`인 토큰만
  초안 생성 (또는 유지 조건 보너스/비유지 소액 보너스 분리 — 이벤트 설정으로).

**Finding 6 — TtlReclaimWorker 미시동 (FR-A7 아이들 TTL 회수 미동작)**
- 근거: workers/ttl-reclaim.ts 구현 완료, workers/index.ts:111-125의 createWorkers 레지스트리가
  ttlWorker를 포함하나 **index.ts는 createWorkers를 쓰지 않고** HealthCheckWorker를 직접 구성한다
  (index.ts:233-247). TtlReclaimWorker는 어디에서도 인스턴스화/시작되지 않는다(grep 확인).
- 결과: 인스턴스가 아이들 상태에 도달해도 정지/폐기되지 않음 — FR-A7 "아이들 TTL(기본 30분 정지/
  4시간 폐기)" 미동작. 또한 라우트가 touchInstance를 호출하지 않아 lastAccessedAt이 생성 시에만
  설정 providers/index.ts:161) — 회수를 와이어링해도 아이들 판정이 왜곡됨.
- 수정: index.ts에서 TtlReclaimWorker 인스턴스화 + 시작(shutdown 시 stop 추가),
  또는 createWorkers 레지스트리adopt(아래 Trade-offs). 서비스 접근 시 touchInstance 호출 지점 추가.

**Finding 7 — 마일스톤 게이트 증거 부족: A&D/KoTH 브라우저 E2E 부재 (헌장 §5)**
- 근거: web/e2e/에 jeopardy-flow.spec.ts만 존재. M2 게이트 "모드 E2E + 채점 리플레이 테스트",
  M3 게이트 "모드 E2E + 시간 기반 채점 테스트"의 E2E 증거가 없음.
  서버 측 통합/엔진 테스트는 충실(services 16건, hills 13건, 엔진 41+68건, fold 속성 테스트).
- 결과: API 테스트는 있으나 "실제 대회 시뮬레이션" E2E 증빙 부재 — 헌장 §5 완료 게이트 미충족.
- 수정: Playwright 시나리오 2종 추가 — A&D(서비스 생성→공격 제출→리더보드 반영) 및
  KoTH(언덕 생성→플래그 캡처→홀딩 점수 증가→리더보드). 시간 기반 채점은 가상 시계 주입 테스트로 보강.

### MINOR

**Finding 8 — 로테이션/자동 해제/킹 파일 엔진 함수가 런타임 미와이어 (FR-K4/K8/K9)**
- computeRotationEvents(koth.ts:510), evaluateAutoRelease(koth.ts:343),
  evaluateKingFileState(koth.ts:384) 모두 엔진+테스트만 존재, 프로덕션 경로 호출 없음(grep 확인).
- 수정: KoTH 틱 핸들러에서 (a) 로테이션 활성 언덕 필터, (b) 유예 초과 홀더 자동 해제
  (hills.ts:63-71이 절차 문서화), (c) 킹 파일 워커는 v1 범위 밖이면 문서에 명시적 이연 기록.

**Finding 9 — 스펙 매핑 기능 누락: FR-A14 (SLA), FR-K11 (품질 티어)**
- 스펙 §8이 두 기능을 각각 M2/M3에 매핑했으나 설정 필드·엔진 로직 모두 부재.
- 수정: AttackDefenseEventConfig에 slaWeight 옵션 + 엔진 SLA 계산(업틱 비율×가중치),
  KothEventConfig에 scoringModel:'hold'|'token'|'quality'|'hybrid' + 품질 티어 점수표.

**Finding 10 — A11 정책이 이벤트 설정 불가**
- DEFAULT_OWN_SERVICE_FLAG_POLICY='half_points' 하드코딩(services.ts:169). 스펙 FR-A11은
  "이벤트 설정으로 거부/부분 점수 선택" — AttackDefenseEventConfig에 ownServiceFlagPolicy 필드 추가.

**Finding 11 — maxOwners>1이 비기능**
- hills.ts:18-20이 문서화한 한계(스키마상 단일 소유). FR-K1 "동시 소유자 수" 요구와 불일치 —
  v1에서 의도적 단순화라면 ADR/문서에 명시적 결정 기록 권장.

**Finding 12 — 캡처 경합 시 capturedCount 과대 계상**
- hills.ts:770-788: 두 캡처가 동시 upsert하면 capturedCount가 +2 증가(둘 다 원자적 증가).
  멱등/정합성에는 무해하나 카운트 정확도 하락. 수정: 조건부 증가(소유권 변경 시에만) 또는
  직렬화(낙관적 락).

**Finding 13 — 테스트/계약 커버리지 격차**
- contract.test.ts가 services/hills 엔드포인트 미포함(웹 클라이언트 언랩 로직 미검증).
- App.test.tsx가 새 라우트(/attack-defense, /king-of-the-hill) 미테스트.
- i18n.test.tsx에 ko/en 키 패리티 테스트 없음(ad.*/koth.* 네임스페이스 양쪽 존재 확인하나
  자동 패리티 검증 부재 — 키 누락 시 폴백으로 침묵).

**Finding 14 — EventBoardPage에서 모드 페이지로 내비게이션 부재**
- EventBoardPage.tsx:83-88의 모드 칩은 표시 전용, 90-102의 내비게이션에 A&D/KoTH 링크 없음.
  참가자가 모드 페이지에 도달하려면 URL을 직접 입력해야 함 — UX-1 "모드별 진입" 미충족.
- 수정: 모드 칩을 링크로 변환 또는 내비게이션에 조건부 링크 추가.

**Finding 15 — 워커 와이어링 경로 이원화 (아키텍처 일관성)**
- workers/index.ts의 createWorkers 레지스트리(healthWorker+ttlWorker+instanceManager)과
  index.ts의 직접 구성(HealthCheckWorker만)이 공존 — 레지스트리가 사실상 죽은 코드.
- 수정: index.ts가 createWorkers를 쓰도록 통일(단, InstanceManager 중복 생성 주의 —
  레지스트리가 자체 매니저를 만드는 구조, workers/index.ts:104).

---

## 3. Root Cause

공통 뿌리는 **"엔진은 순수 함수로 잘 설계되었으나, 호출자(와이어링 계층)가 엔진이 설계된
호출 빈도·상태 영속 계약을 이행하지 않는다"**이다.

- 엔진은 틱당 채점(Finding 1), 창 단위 홀딩 크레딧(Finding 2), 소유권 검증 전이(Finding 5)를
  전제하고 주석에 계약까지 문서화했다 — 그러나 index.ts의 와이어링은 전이 기반(A&D)·
  위상 무관 setInterval(KoTH)·소유권 미확인(토큰)으로 계약 일부를 이행하지 않았다.
- 데이터 모델의 가변 상태 컬럼(lastCheckAt/lastCheckOk, Finding 3)은 스키마·맵퍼·소비자는
  존재하나 **쓰기 경로**가 와이어링에서 누락됐다.
- 이는 "채점은 제품이다"(헌장 원칙 3)라는 제품 원칙과 NFR-2(채점 정확성)가 와이어링 계층에서
  가장 먼저 침식되는 전형적 패턴이다. 엔진/스키마/테스트 설계는 건전하며, 와이어링만 교정하면
  결함이 해소된다 — 아키텍처 재작업 불필요.

## 4. Recommendations (우선순위)

1. **Finding 1+3 동시 수정** (A&D 방어 점수 틱 누적 + lastCheckOk 영속) — 낮은 Effort, 높은 영향.
   A&D 이벤트별 틱 루프 추가 + onStateChange로 서비스 행 갱신. 엔진 키가 이미 틱 정렬이라
   중복 지급 위험 없음.
2. **Finding 2 수정** (KoTH 틱 에폭 정렬) — 매우 낮은 Effort, 높은 영향. 초기 지연 정렬 한 줄로
   편향 제거(시뮬레이션 검증됨). 대안: Redis에 lastCreditedAt 영속.
3. **Finding 5 수정** (토큰 보너스 소유권 조건) — 낮은 Effort, 중간 영향. accrue 루프에
   hill_states 조회 추가.
4. **Finding 6 수정** (TtlReclaimWorker 시동) — 낮은 Effort, 중간 영향. 인스턴스 수명주기 완성.
5. **Finding 4** (공격 증거 보존 + 검증) — 중간 Effort, 중간 영향. v1은 원장 subject에 payload
   스냅샷 + 이벤트 설정 기반 선택 검증으로 충분.
6. **Finding 7** (모드 E2E 2종) — 중간 Effort, 높은 영향(게이트 증거). 헌장 §5 완료 요건.
7. Finding 8-15는 TRACK — 마일스톤 완료 블로커는 아니나 M4 하이브리드 착수 전 정리 권장
   (특히 Finding 15 와이어링 통일 — 하이브리드 페이즈 오케스트레이터가 동일 워커 수명주기에
   기대하므로).

## 5. Trade-offs

| 옵션 | Pros | Cons |
|---|---|---|
| A: 현행 유지 + 틱 루프/정렬만 추가 (Finding 1,2 최소 수정) | 작은 diff, 스키마 변경 없음, 전이 이벤트는 즉시 피드백으로 유지 | 두 개의 채점 트리거 경로(전이+틱) 공존 — 키 dedup에 의존, 이해 비용 |
| B: createWorkers 레지스트리로 와이어링 통일 (Finding 15 포함) | 워커 수명주기 일원화, M4 하이브리드가 재사용하기 쉬움 | index.ts 부트스트랩 재작업, InstanceManager 중복 생성 리스크(레지스트리가 자체 매니저 생성) |
| C: lastCreditedAt을 Redis 핫 상태에 영속 (Finding 2 대안) | 노 드리프트 주석(koth.ts:159-163)이 설계한 경로, 서브초 잔여분 완전 보존 | Redis=제2의 진실 원천 유입, 재시작 시 복원 로직 필요 — 에폭 정렬(옵션 A)이면 불필요 |
| D: 공격을 submissions 테이블에 영속 (Finding 4) | 기존 멱등 UNIQUE/인덱스 재사용, 분쟁 큐 구축 용이 | challengeId NOT NULL FK 우회 필요(서비스 대상 공격은 challenge 없음) — 스키마 변경 또는 nullable FK 마이그레이션 |

## 6. References

- server/src/index.ts:233-314 — M2/M3 워커 와이어링 (Finding 1,2,3,6 근거)
- server/src/workers/healthcheck.ts:290-298 — 전이 기반 onScore 방출 (Finding 1)
- server/src/engines/attackdefense.ts:163-227 — computeDefenseTickEvents 틱 키 설계
- server/src/engines/koth.ts:168-218 — computeHoldPointsEvents 창 배치/멱등 키 (Finding 2)
- server/src/api/hills.ts:344-424 — accrueKothHoldPoints/accrueKothCaptureTokens (Finding 2,5)
- server/src/api/services.ts:742-885 — 공격 제출 핸들러 (Finding 4)
- server/src/workers/ttl-reclaim.ts + workers/index.ts:96-149 — 미시동 TTL 워커 (Finding 6)
- server/src/db/schema.ts:282-340 — services/hills/hill_states 스키마
- server/test/hills.test.ts:421-459,530-564 — service_healthy 시드 의존, 단일 틱 테스트 (Finding 3,7)
- web/src/pages/EventBoardPage.tsx:83-102 — 모드 내비게이션 부재 (Finding 14)
