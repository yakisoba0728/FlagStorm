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
- 2026-12-10 19:35 KST: Phase 0 진행 중. 조사 에이전트 4기 백그라운드 실행
  (market-research, mode-requirements, arch-research, branding-research).
  완료 알림 오면 research/*.md 확인 → 헌장/스펙 통합 작성으로 진행.