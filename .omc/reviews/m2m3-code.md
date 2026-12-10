# M2 (Attack & Defense) + M3 (King of the Hill) — Code Quality Review

Reviewer: code-reviewer (independent pass) · Date: 2026-12-10
Scope: server/src/api/{services,hills}.ts, server/src/index.ts, server/src/engines/{attackdefense,koth}.ts,
server/src/workers/healthcheck.ts, web/src/pages/{AttackDefense,KingOfTheHill}Page.tsx,
web/src/components/{AttackDefense*,KingOfTheHill*}.tsx, web/src/api/{services,hills}Client.ts,
server/test/{services,hills}.test.ts, web/src/components/KingOfTheHillCard.test.tsx

Evidence: tsc --noEmit clean (shared/server/web). Tests run and passing:
engines 109 (koth 68, attackdefense 41), workers 13, integration 26 (services 13 + hills 13,
real PG/Redis), web component 9. Drizzle empty-set behavior verified against
node_modules/drizzle-orm/pg-core/dialect.js buildUpdateSet.

## Verdict: REQUEST_CHANGES

Two HIGH-confidence HIGH findings block approval: A&D defense points accrue only on state
transitions (severe under-credit vs FR-A2), and the `service_healthy` capture path is dead in the
wired system (nothing ever sets `services.lastCheckOk`). Both are wiring gaps — engines and tests
are solid; the integration layer drops the connection.

## Findings

### HIGH

[H1] Defense points accrue per transition, not per health-check tick — FR-A2 under-credit
- Files: server/src/index.ts:251-296 (onScore wiring); server/src/workers/healthcheck.ts:290-298
- FR-A2 (docs/02-spec.md:51-52): "헬스 성공 시 방어 점수 누적(초당 점수율 × 가중치)". The engine
  computes per tick (computeDefenseTickEvents, key ad_def:{serviceId}:{tickTs}), but
  HealthCheckWorker emits onScore ONLY on deterministic transitions (state up/down with
  lastDecisive changed). A service healthy for 1h at 30s interval earns 1 tick event (30 pts at
  defaults) instead of 120 (3600 pts) — ~97% under-credit for stable services, distorting the
  A&D leaderboard. Confidence: HIGH.
- Fix: score per tick, not per transition. Either call computeDefenseTickEvents from
  onStateChange (every transition notification) or run a per-event interval aligned to
  checkIntervalSec; the tick-aligned idempotency key already dedups same-window repeats.
  services.ts header (lines 105-109) documents this exact option. Add an integration test that
  drives the worker twice in the same/different tick windows and asserts two AD_DEFENSE_POINTs.

[H2] `service_healthy` capture is dead in the wired system — nothing updates services.lastCheckOk
- Files: server/src/index.ts:233-297 (worker wired without onStateChange);
  server/src/api/hills.ts:694-722 (capture reads service.lastCheckOk); engines/koth.ts:83-85
- Grep confirms the only writes to services.status are the CRUD routes (services.ts:450, 564,
  673, 718); lastCheckOk/lastCheckAt are never written after insert. evaluateCapture then always
  returns 'service_check_unknown' (lastCheckOk === null), so service_healthy captures never
  succeed in production. hills.test.ts passes only because it sets lastCheckOk directly in the DB
  (test-only wiring, hills.test.ts:450-453). Confidence: HIGH.
- Fix: pass onStateChange in index.ts and map worker state → services row via the
  instances.refId → services.id reverse lookup: status ('running'/'unhealthy'), lastCheckAt,
  lastCheckOk. services.ts header (lines 100-102) documents this mapping. Add an integration test
  that runs the worker and asserts the services row reflects health state.

### MEDIUM

[M1] Empty PATCH body on hills → invalid SQL → 500
- File: server/src/api/hills.ts:581-596. With body {} both fields are undefined → updates = {} →
  Drizzle renders `UPDATE "hills" SET WHERE ...` (verified buildUpdateSet emits an empty SET list;
  hills has no onUpdateFn columns). services.ts guards this explicitly (services.ts:559-562) but
  hills.ts does not — sibling-module inconsistency. Confidence: HIGH.
- Fix: add the same `Object.keys(updates).length === 0` no-op guard as services.ts (or 400 on
  empty patch). Add an empty-PATCH case to hills.test.ts (currently untested).

[M2] M2/M3 pages are orphaned — no navigation entry points
- Files: web/src/App.tsx:51-52 registers the routes, but grep across web/src finds zero links to
  /events/:slug/attack-defense or /events/:slug/king-of-the-hill (EventBoardPage, HomePage,
  WatchPage, Layout, AdminPage all checked). Users must know the URLs.
- Fix: add mode-conditional links (e.g., on EventBoardPage nav) when event.modes contains
  attack_defense / koth.

[M3] Mode workers never stop at event end — scoring continues after 'finished'
- Files: server/src/index.ts:217-315 (ensureDurable only starts workers; no stop on event
  finish); server/src/api/hills.ts:344-376 (accrueKothHoldPoints does not filter by event status).
- After live→scoring→finished, the KoTH ticker keeps appending KOTH_HOLD every 60s for existing
  holders and the A&D worker keeps emitting defense points on transitions. Leaderboards change
  after the event closed (ADR-004 lifecycle gap). Confidence: HIGH.
- Fix: gate accrual on event status ∈ {live, scoring}, and/or add an onEventFinished hook that
  stops workers/timers symmetric to onEventWentLive.

[M4] Engine features implemented + tested but not wired (spec coverage gaps)
- FR-K4 rotation: computeRotationEvents (engines/koth.ts:510-541) unused by any route/worker.
- FR-K8 auto-release: evaluateAutoRelease (koth.ts:343-356) unused; hills.ts header (63-70)
  describes the intended wiring but index.ts does not call it.
- FR-K9 king file: evaluateKingFileState/computeCorruptedIntervalEvents (koth.ts:384-465) unused.
- FR-A13 rate-joiner normalization: normalizeServiceCount (attackdefense.ts:261-264) unused in
  the onScore path (delta not scaled by service count).
- HillStatus 'paused' is in the shared enum but no route ever writes it (hills.ts sets only
  'active'/'retired').
- Fix: wire rotation + auto-release into the existing 60s KoTH tick (the hills.ts header already
  specifies how); decide whether king-file/SLA items are M4+ scope and record the decision, or
  wire them. Either add a pause API or drop 'paused' from usage to avoid dead enum state.

### LOW

[L1] Visible i18n bug: AttackDefenseCreateForm submit button renders the raw key
- File: web/src/components/AttackDefenseCreateForm.tsx:119 uses t('ad.create'); ad.create is an
  object ({heading}) in both ko.ts and en.ts, and createTranslator returns the key itself for
  non-string values (web/src/i18n/index.tsx:34). Button literally shows "ad.create".
  Confidence: HIGH. Fix: t('ad.create.heading') or add a string key (e.g., ad.createSubmit).

[L2] Unused import: assertEventWriter in server/src/api/services.ts:138 (auth uses custom
  assertCanManage). Dead import; remove.

[L3] RedisHealthHistoryStore grows unbounded + append race
- File: server/src/workers/healthcheck.ts:130-159. Unlike MemoryHealthHistoryStore (HISTORY_CAP=50),
  the Redis store never trims (hc:{instanceId} hash grows ~2880 fields/day/instance at 30s
  checks), and append is read-modify-write (hGetAll→hSet) so concurrent multi-node appends can
  collide on seq (last-write-wins loses an entry). Fix: INCR-based field names + trim old fields
  (HDEL), or apply the same cap.

[L4] Silent error swallowing in HealthCheckWorker
- File: server/src/workers/healthcheck.ts:258-259, 264-266 — bare catch with no logging.
  Documented fail-open, but a persistent provider failure is invisible (no logged signal).
  Fix: optional onError callback or debug-level log.

[L5] N+1 in GET /events/:slug/hills
- File: server/src/api/hills.ts:541-556 — selects hills, then hillWithState per row (1+N queries).
  Fix: single LEFT JOIN query (hill + hill_states + teams) like services.ts list route does.

[L6] computeAttackPointEvents defensive branch is dead/inconsistent
- File: server/src/engines/attackdefense.ts:297-318 — input.attack guarded for delta (NaN→0) but
  then dereferenced unconditionally (input.attack.submissionId), so the guard crashes on
  undefined instead of degrading. Fix: early-return [] when input.attack is absent.

[L7] Tautological token invariant check
- File: server/src/api/hills.ts:803-807 — validateTokenOwnership({teamId: token.teamId}, teamId)
  can never fail: token.teamId was assigned from teamId two lines above. Fix: validate against a
  real persisted token source or drop the check.

[L8] Capture route has no transaction boundary / concurrency guard
- File: server/src/api/hills.ts:731-848 — two concurrent captures by different teams can
  interleave (evaluate → upsert → token write → ledger); capturedCount can double-increment and
  one team's token write can be lost (read-modify-write on hill.config). Ledger dedup bounds the
  scoring damage; impact is bounded drift. Fix: wrap in a transaction or use a conditional update
  (WHERE owner_team_id = <expected previous>).

[L9] KoTH tick can publish the leaderboard twice per minute
- Files: server/src/index.ts:303-310 — hold accrual and token accrual each run
  persistAndPublishKothEvents → publishLeaderboard when drafts exist. Minor redundant WS traffic;
  consider a single merged tick (one accrual pass, one publish).

[L10] A11y nits (NFR-4)
- web/src/components/KingOfTheHillCard.tsx:110 — flag input aria-label reuses the button label
  ("언덕 점령"/"Capture hill"); screen reader hears "Capture hill edit box". Use a dedicated label
  (e.g., captureFlagPlaceholder).
- web/src/components/AttackSubmitForm.tsx:36 — evidence textarea cleared immediately on submit;
  on failure the user's text is lost (error banner shows, input empty).
- A&D page leaderboard region updates every 5s with no aria-live; KoTH capture status has one.
  Consider aria-live="polite" on the A&D leaderboard section for parity.

## Open Questions (low-confidence — surfaced, not blocking)

[Q1] FR-A3 mentions manual approval of attacks (operator queue) and FR-A12 an evidence dispute
queue; neither exists in the attacks route (auto-score only). Scope decision for M4+ unclear —
confirm whether these are deferred by design or missing. (Confidence: LOW that this is in M2 scope.)

[Q2] FR-A14 SLA-based defense scoring is spec'd as an event option; only the FR-A2 per-second
model is implemented. Likely deferred — confirm. (Confidence: LOW.)

[Q3] KoTH maxOwners > 1 is accepted at creation but the schema enforces single owner (documented
in hills.ts:18-20). Confirm first-come single-owner is the intended M3 behavior rather than a
spec gap. (Confidence: MEDIUM it is a known limitation, documented.)

## Top 5 strengths

1. Pure-function engines with deterministic, boundary-aligned idempotency keys (tick/window/
   token) — strong ADR-004 compliance; replay-safe by construction.
2. Property tests (P1-P4: no-drift hold totals, rotation window mapping, exception-free capture
   evaluation) go beyond example-based testing for the scoring core.
3. Integration tests use real PG/Redis + real LedgerStore with targeted fakes (provider/engine/
   leaderboard) — not tautological; they verify idempotent replay, settlement math (130s → 130
   pts), and gate status codes.
4. Consistent M1 pattern adoption: plugin-factory routes, zod validation, audit logging,
   deep-merge partial patches, page-level TanStack Query; M2 even guards the empty-patch case
   (services.ts:559-562) that M3 missed.
5. Complete ko/en i18n for all new strings and bounded-growth discipline (MAX_STORED_TOKENS=50,
   HISTORY_CAP, one publish per callback batch).

## Top 5 weaknesses

1. Worker wiring drops two essential connections: per-tick defense scoring (H1) and health state
   → services.lastCheckOk (H2) — both documented in the files' own header guides but not
   implemented in index.ts.
2. Event lifecycle is start-only: workers/timers never stop or gate on event status (M3).
3. Several spec'd engine features (rotation, auto-release, king file, service-count
   normalization) are implemented and tested but never consumed (M4).
4. M2/M3 pages have no navigation entry points from the rest of the app (M2).
5. Minor robustness gaps in hills.ts: unguarded empty PATCH (M1), no transaction on capture (L8),
   tautological invariant check (L7).

## Recommendation

REQUEST_CHANGES — fix H1 (per-tick defense scoring) and H2 (health state → services row) before
merge; M1-M4 should follow in the same pass. Engines and tests are in good shape and provide a
solid base to wire against.
