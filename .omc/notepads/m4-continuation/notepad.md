# M4 Continuation (T5–T9) Notepad — 2026-12-10

## 구현 완료 파일
- server/src/api/phases.ts (신규): 페이즈 API 5종 + performPhaseTransition 공유 실행기
- server/src/workers/phase-scheduler.ts (신규): 자동 전이 워커 (만기 판정 + 재조회 멱등)
- server/src/api/rules.ts (신규): POST /rules/simulate 순수 평가
- server/src/workers/healthcheck.ts: onRuleTrigger 콜백 + HealthRuleTriggerInfo
- server/src/workers/index.ts: PhaseSchedulerWorker 등록 + createHealthRuleTriggerHandler
- server/src/realtime/leaderboard.ts: PhaseLeaderboardExtras + publishPhaseLeaderboard
- server/src/realtime/ws.ts: 초기 스냅샷에 active 페이즈 메시지 (phaseId)
- server/src/realtime/types.ts + redis-publisher.ts: publishLeaderboard phaseId 선택 인자 (인접 파일, 보고됨)
- server/test/hybrid-flow.test.ts (신규): 18 테스트
- server/test/engines/property.test.ts: P6 (순서 무관성) + P7 (폴드 순수성) 확장
- web/src/api/phasesClient.ts, rulesClient.ts (신규)
- web/src/components/PhaseEditor.tsx, RulesEditor.tsx + 테스트 (신규)
- web/src/pages/AdminPage.tsx, LeaderboardPage.tsx 확장

## 교훈 (다음 에이전트용)
1. **avvio "Root plugin has already booted"**: buildTestApp은 앱이 ready 상태라
   이후 app.register 불가. 신규 라우트 테스트는 ready 이전 등록이 필요 —
   hybrid-flow.test.ts의 buildPhasesTestApp 패턴 참고 (hills.test.ts와 동일 원칙).
2. **초안 이벤트의 멱등 키는 전역 공유 DB에서 충돌**: fake 규칙 평가자의 기본 키
   (`fake-rule:0`)가 테스트 간 DB 공유 시 dedup됨. 테스트별 고유 키 주입 필수.
3. **anonymous GET /events/:slug는 draft 이벤트 404** (NFR-6): 테스트에서 이벤트 id는
   POST 응답에서 수집해야 함.
4. **i18n 키 폴백**: t()는 리소스 키 없으면 키 문자열 반환 — 컴포넌트 테스트는
   폴백 문자열로 단정 가능 (ko/en 리소스 추가 전에도 테스트 가능).
5. **병렬 작업 주의**: 22:05 이후 hills.ts/services.ts가 타 에이전트(m2/m3)에 의해
   수정됨 — services.ts(670) `reply` 미정의, hills.ts(610) eq(string|null) 타입 오류.
   내 파일과 무관하나 웹/서버 빌드를 막으므로 오너에게 전달 필요.

## Wave 2 통합 필요 (공유 파일 — 내 소유 아님)
- app.ts: registerPhasesRoutes/registerRulesRoutes 추가 (구체 코드는 보고서 참조)
- server/src/index.ts: 워커 와이어링 (phaseScheduler deps + createHealthRuleTriggerHandler)
- ko.ts/en.ts: 'phase.*'/'rule.*'/leaderboard 탭 키 (보고서에 전체 매핑)
- events.ts: 로컬 scoringRuleSchema를 shared scoringRuleInputSchema로 교체
  (현재 priority/limits/emit_trigger가 PATCH에서 유실됨)
- hills.ts: hill_captured/released 규칙 트리거 배선 (보고서에 구체 코드)