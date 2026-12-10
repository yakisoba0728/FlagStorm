# 의사결정 기록 (ADR)

형식: 결정 / 근거 / 거부한 대안 / 되돌리기 어려움(Reversibility).

---

## ADR-001: 제품명 = FlagStorm, 라이선스 = Apache-2.0

- **결정**: 제품명 **FlagStorm** (한글 표기: 플래그스톰). 라이선스 **Apache-2.0**.
- **근거**:
  - 이름: 충돌 검증 결과 — `HexArena`는 활성 게임 제품(hexarena.io, 2019~, 유료 멤버십)과
    충돌(에이전트 1차 조사의 "충돌 없음" 결론은 재검증에서 반박됨). `FlagStorm`은 제품급
    충돌 없음(무관한 YouTube #flagstorm 해시태그, 자그마한 CS 서버명만 발견).
    CTF의 핵심 요소(flag) + 경기의 역동성(storm) 표현, 한국어 발음 자연스러움,
    기업 도입에도 무리 없는 전문성.
  - 라이선스: Apache-2.0은 명시적 특허 부여(대형 기업 셀프호스팅 리스크 감소),
    copyleft 마찰 최소, CTFd/rCTF 등 동 카테고리 선례와 일치.
    SaaS 재판매 방어는 특허 부여 + 별도 상표 등록으로 확보.
- **거부한 대안**:
  - HexArena: 활성 제품 충돌 (게임/소프트웨어 클래스 9·41 중복).
  - PwnGround: "pwn" 속어가 기업 대상 브랜드로는 부적합. 단, 훈련/연습 모드
    서브브랜드로 재사용 여지 유지 (PwnGround Range 등).
  - AGPL-3.0: SaaS 재판매 방어는 강하나 초기 도입 마찰이 큼 — 차선책으로 유지.
- **되돌리기 어려움**: 중 (이름은 문서/코드 전역에 스며들지만 리네임 비용은 통제 가능.
  상표는 출시 전 KIPO/USPTO 최종 클리어런스 필요 — 미해결 액션 항목).
- **미해결 액션**: 출시 전 상표 최종 검색(KIPO, USPTO) — 로컬 작업 범위 밖, 기록만 유지.

## ADR-002: 저장소/프로젝트 구조

- **결정**: 모노레포 `/root/ctf-platform` 내 `server/`(백엔드), `web/`(프론트엔드),
  `docs/`, `research/`, `deploy/`, `.omc/`(작업 상태).
- **근거**: 올인원 제품 — 단일 저장소가 운영자 온보딩·버전 정합성에도 유리.
- **되돌리기 어려움**: 낮음.

(후속 ADR은 마일스톤별로 추가: 기술 스택, 데이터 모델, 채점 엔진 구조 등)
## ADR-003: 기술 스택

- **결정**: TypeScript 전 구간.
  - Backend: Node.js **22 LTS**(로컬 설치본 기준, engines `>=22`; Node 26 LTS는
    업그레이드 경로로 문서화), **Fastify 5**, **Drizzle ORM**, **Zod**,
    **PostgreSQL 16+**(시스템 오브 레코드) + **Redis 7+**(핫 상태/퍼브리시브).
  - Frontend: **React 19 + Vite + TypeScript**, TanStack Query, WebSocket(`ws` 기반
    클라이언트 또는 네이티브 WebSocket + 재연결 로직).
  - 테스트: **Vitest**(유닛/통합) + **fast-check**(채점 속성 테스트) +
    **Playwright**(E2E) + **k6**(부하).
  - 프록시: **Caddy**(단일 호스트, 와일드카드 TLS 자동).
- **근거**: 아키텍처 조사(`research/03-architecture-patterns.md`)의 스택 추천 수락 +
  로컬 환경 검증(Node 22.23.5 설치 확인). 한 언어로 백엔드/프론트/테스트 커버 →
  소규모 팀 유지보수성. Drizzle+Zod는 타입 안전성(스키마→런타임 검증 일관성).
- **거부한 대안**: Go 백엔드(프론트와 언어 이원화), Python(타입화 약함),
  Socket.IO(클라이언트 런타임 과중 — 네이티브 WS로 충분), MongoDB(이벤트 소싱
  무결성에 관계형 DB 우위), nginx(와일드카드 DNS 패턴 수동 설정).
- **되돌리기 어려움**: 중 (ORM/프레임워크 선택은 마이그레이션 비용 존재 — 신중히).

## ADR-004: 채점 아키텍처 = 이벤트 소싱 원장 + 하이브리드 엔진

- **결정**: 모든 점수 변화를 `ScoringEvent` append-only 원장에 기록.
  점수 = 이벤트 폴드(fold). 모드별 네이티브 채점 엔진(Jeopardy/A&D/KoTH)이
  공통 `ScoringEngine` 인터페이스 뒤에서 동작 + 선언적 JSON 규칙 오버레이.
  멱등성 키로 재시도/리플레이 안전. 리더보드는 Redis sorted set 증분 +
  Postgres 스냅샷.
- **근거**: 조사 03의 핵심 통찰 — " dominant risk는 스루풋이 아니라 동시성/재시도
  하의 채점 정확성". 원장 폴드로 단조성·멱등성·리플레이·동점 처리를 한 메커니즘으로 해결.
- **거부한 대안**: 가변 점수 컬럼(드리프트, 감사 불가), 순수 선언적 규칙
  (감쇠/공격 로직 표현력 부족), 순수 하드코딩(이벤트마다 코드 변경).
- **되돌리기 어려움**: 높음 (채점 코어 — 가장 신중한 설계 대상).

## ADR-005: Training XP = 클라이언트 선언 outcome 신뢰 (게이미피케이션 계층)

- **결정**: 학습 진행 XP(FR-T1/T2/T5)는 클라이언트 선언 `outcome`
  (attempt/solve/reveal)을 신뢰한다 — 검증된 제출 행(verified submission)을
  요구하지 않는다. XP는 경쟁 리더보드에 공급되지 않는 게이미피케이션 계층이며,
  남용 차단은 서버측 가드로 수행한다: 이벤트 스코핑(eventSlug 필수 +
  이벤트 스코프 문제 조회), 상태 게이트(published/live), 학습 경로
  멤버십, 사용자당 레이트 리밋(기본 60/분). XP 상한은 상태 머신이 보장한다 —
  문제당 진행 행은 solve 전이에서 XP 1회 + reveal 전이에서 XP 1회만 지급하고
  재전송/replay는 무급(복합 PK upsert 멱등). 따라서 사용자별 이벤트 XP는
  경로 구성의 문제 XP 합으로 유한하다.
- **근거**: FR-T1은 "순위/랭킹 없이" 진행 추적을, FR-T2는 "점수 영향 없음"
  연습 시도를 규정한다 — 채점 무결성(ADR-004 원장)이 요구되는 경쟁 점수와
  무게가 다르다. 무거운 검증(제출 증거 요구)은 XP 그라인딩 위험 대비 이득이
  작다 (pre-launch simplicity — 거부한 대안은 아래 참조).
- **거부한 대안**: (a) 검증된 제출 행 요구 — 채점 파이프라인 결합도 증가,
  연습 흐름(제출 없는 시도)을 제한. (b) 이벤트당 사용자별 집계 XP 캡 —
  상태 머신 1회 지급이 사실상 상한을 제공하므로 중복 메커니즘. XP가 경쟁
  리더보드에 공급되기 시작하면(예: training 모드 집계 포함) 재검토.
- **되돌리기 어려움**: 낮음 — XP 지급은 단조 게이지이며 검증 강화로 확장해도
  기존 진행 행에 소급 영향 없음.

## 백로그 & 범위 결정 (M2-M5, 2026-12-10)

### 창립자 결정 (M2/M3 리뷰 오픈 퀘스천)
- **Q1 — 공격 검증 범위 (FR-A3/A12)**: M2 범위 = 자동 채점 + static/regex 증거 검증(`attackEvidenceRegex`) + 증거 영속. 수동 승인 큐(FR-A12 분쟁) → **M4+ 백로그** (미구현).
- **Q2 — 방어 채점 모델 (FR-A14)**: FR-A2 초당 요율 모델이 구현됨. FR-A14 SLA 기반 방어 점수 → **백로그 (유보)**.
- **Q3 — KoTH 소유권 (maxOwners)**: 선점 단일 소유자가 의도된 M3 동작. `maxOwners > 1` 멀티소유자 → **M4+ 백로그**.

### 백로그 (유보 기능)
- FR-J13: solve 기반 decay (Jeopardy)
- FR-J14: NFC 정규화 / 멀티플래그 (Jeopardy)
- FR-A12: 공격 승인/분쟁 큐 (Q1 참조)
- FR-A14: SLA 기반 방어 점수 (Q2 참조)
- FR-K11: KoTH 품질 티어
- KoTH 멀티소유자 (maxOwners > 1) (Q3 참조)
- 웹훅 전달 구현 (M4+)
- tinypool / vitest 5 업그레이드 (dev-only)

### M2-M5 완료 요약 (검증됨)
- **M2 (Attack & Defense)**: 방어 점수 매 틱 accrual(`scoreEveryTick`), 공격 증거 검증+영속, lastCheckOk/lastCheckAt 배선, 팀별 rate limit, 프로브 SSRF 수정(redirect manual).
- **M3 (King of the Hill)**: 에폭 정렬 홀딩 티커(~50% unter-credit 해소), 토큰 보너스 소유권 검사, TtlReclaimWorker, rotation/auto-release/king file 배선, 이벤트 종료 워커 게이팅.
- **M4 (Hybrid)**: 페이즈 API + 상태머신 + 스케줄러 워커, 규칙 시뮬레이터, 헬스체크→규칙 트리거 배선, 페이즈 리더보드(시간창 폴드), PhaseEditor/RulesEditor UI, 하이브리드 E2E.
- **M5 (Cyber Range + Training)**: 신규 테이블 5개 + specSnapshot, RANGE_* 채점 이벤트 타입, cyberRange/training 설정, 프로바이더 snapshotInstance, range/training 라우트+UI, 업타임 보너스 워커.
- **검증**: 빌드 green (shared+server+web), 서버 테스트 690/690, 웹 152/152, shared 13/13, E2E 6/6, 마이그레이션 0000→0001→0002 적용.
