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