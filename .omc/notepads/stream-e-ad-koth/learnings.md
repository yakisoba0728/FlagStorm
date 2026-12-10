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