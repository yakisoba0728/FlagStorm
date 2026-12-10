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
- 2026-12-10 19:50 KST: Phase 0 거의 완료.
  - 완료: 프롬프트 비판 분석, 헌장 v1(docs/01-charter.md), 스펙(docs/02-spec.md),
    ADR-001(FlagStorm+Apache-2.0), ADR-002(모노레포). git 커밋됨.
  - 조사 완료: arch-research(research/03, 결정표 포함 499행), branding(research/04).
  - 진행 중: market-research, mode-requirements — 완료 시 research/01,02 확인하고
    스펙 보강 후 Phase 1(아키텍처 계획+스캐폴딩)으로 진행.
  - 다음 단계: M1 구현 시작 (스택: TS+Fastify+Drizzle+Postgres+Redis+React/Vite,
    로컬 Node 22 기준, 프로바이더 추상화 docker/local).