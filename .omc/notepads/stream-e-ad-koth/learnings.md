# Stream E 학습 노트 — A&D/KoTH 엔진 (2026-12-10)

## 키 설계 결정 (브리프에서 약간 deviation)
- `computeHoldPointsEvents` 키: 브리프 형식 `koth_hold:{hillId}:{teamId}:{windowStartTick}`
  에 **배치 시작 세그먼트를 추가** — `koth_hold:{hillId}:{teamId}:{windowStartTick}:{batchStartTick}`.
  이유: 인접 크레딧 배치가 같은 60초 정렬 창을 공유할 수 있음(크레딧 시점이 창 경계에
  정렬되지 않으면, 예: 이벤트 시작이 분 경계가 아닐 때 60초 인터벌 워커). 창 키만 쓰면
  인접 배치 크레딧이 원장 dedup으로 유실됨. 재시도(같은 시작 시각)는 동일 키 → 멱등 유지.
- 노 드리프트: 구간 마지막 창이 서브초 나머지를 흡수 → `Σ delta === rate × 총 정수초` 항등식.
  호출자는 lastCreditedAt을 `시작 + 지급 정수초`로 갱신해야 서브초 잔여 보존.

## 테스트 함정
- `fc.date()` 기본 범위는 Date 한계(연 ±275760)까지 — ms 더하면 오버플로 → Invalid Date.
  속성 테스트는 min/max로 현실 범위(2020~2035) 제한 필요.
- fast-check 3.23 옵션명은 `noInvalidDate` (단수). `noInvalidDates`는 타입 에러
  (런타임에는 무시되어 조용히 invalid date 생성 가능).

## 계약 메모
- evaluateHealthCheck의 config(HealthCheckConfig) 파라미터는 체크 타입별 플래키
  조정용 확장 지점 — v1 상태 머신은 K-of-N(2/3)만 사용, result.ok 소비.
- KOTH_CAPTURE_BONUS는 "토큰 만료 후 동일 팀 소유권 유지" 시 부여(브리프 기준).
  소유권 검증은 호출자 책임(validateTokenOwnership 제공, FR-K7).
- 데이터 모델 §3 무결성 규칙 3(음수 허용 타입 목록)에 AD_DOWNTIME_PENALTY 미기재 —
  페널티 초안은 음수 delta가 명세(P1). Stream B/A가 fold 시 타입 매핑에 반영 필요할 수 있음.

## 리뷰 학습 (2026-12-11, review-engines)
- 전 엔진에 NaN/Invalid Date 방어가 불일관했음 — 이번 리뷰에서 통일: 비유한 숫자 →
  문서화된 폴백(0 또는 중립값), Invalid Date → 예외 대신 빈 배열/'invalid' 문자열.
- hybrid.ts 비교기 교훈: Date.parse는 파싱 실패 시 NaN 반환 — 정렬 비교기에 그대로
  쓰면 comparator가 NaN을 반환해 정렬 비결정성이 됨. 파싱 헬퍼로 유한값 보장 필요.
- KoTH 풀이-재계산 패턴(lastCreditedAt: null)은 에폭 정렬 틱(index.ts alignMs)일
  때만 무손실 — 중간 창 발화 시 부분 창이 첫 방출 초스로 동결됨(이후 풀 창 delta가
  같은 키로 dedup되어 유실). 증분 패턴(lastCreditedAt 갱신)은 둘 다 안전.
- rules.ts 소스에 리터럴 NUL 바이트(pairKey 구분자 \u0000)가 있어 `file`이
  'data'로 분류하고 grep이 binary 취급 → 출력 없으면 `grep -a` 사용.
- 동시 테스트 실행 중 파일 편집이 잡히면 변환 에러/함수 미정의 실패가 transient로
  발생 — 실패 분류 전 파일 mtime 확인 필요.

## 2차 웨이브 학습 (2026-12-11, 팀 리드 발견 5건 통합)
- M1 (틱 드리프트 내성): 홀딩 크레딧 종료를 창 경계(floor 60s)로 정렬하면 창 delta가
  실행 시점과 분리됨 — 비정렬 틱에도 동결/유실 없음. 대가는 ≤59초 크레딧 지연.
  호출자는 lastCreditedAt을 원시 경과초가 아니라 **엔진 지급 정수초(Σ subject.seconds)**로
  advance해야 갭 없이 이어감 (원시 값 사용 시 미크레딧 구간 영구 스킵).
- M2 (소수 페널티): 틱당 1점 미만 페널티는 floor만 하면 조용히 0 — 입력
  carriedPenaltyFraction + 출력 subject.penaltyCarry 라운드트립으로 호출자 측 누적.
  순수 함수 유지하면서 장기 요율 보존 (1/분×30초 → delta 0/−1/0/−1 검증).
- M4 (NaN 전파): `NaN <= 0`은 false — 폴백 조건에 `Number.isFinite`를 명시해야
  비유한 phaseMax/total이 NaN을 결과로 안김. 비교기는 ?? 대신 유한 가드 필요
  (NaN ?? 0은 NaN 통과).
- 계약 변경 시 테스트 소유자와의 coord 패턴: 엔진 변경 → 실패한 테스트 기대값을
  정밀 계산(시나리오별 새 수치) → 보고. 직접 편집 안 함 (test/는 review-testing 소유).

## 후속 갭 학습 (2026-12-11, NFC/게이트)
- NFC 정규화 순서: trim → lowercase → **NFC(마지막)** — NFC를 마지막에 적용해야
  출력이 NFC 안정적(멱등)이 된다. NFC-우선 순서는 lowercase가 분해를 도입해
  멱등성 깰 수 있음. fc.string() 속성 테스트로 유니코드 멱등성 검증 가능.
- 공개 게이트(FR-J6) 엔진 귀속 판단: 순수 판정(가시성)은 엔진, 강제(라우트)는 api.
  evaluateChallengeGate는 {open, reason} 반환 (모듈 관행 — evaluateCapture와 동일).
  폴백 철학: 설정 오류(invalid params)는 fail-open(문제 숨김보다 표시), 계약 위반
  (unknown type)은 fail-closed(보수적).
- M1 계약이 테스트 Owner에 의해 반영됨 확인 (koth.test.ts 68→69: 에폭 비정렬
  종료 테스트 신규 추가) — 보고한 계약spec이 실제 테스트 갱신에 쓰였음.