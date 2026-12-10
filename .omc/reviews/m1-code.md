# M1 Code Review — FlagStorm (code quality & maintainability)

Reviewer: code-reviewer (independent, read-only)
Date: 2026-12-10
Scope: server/src, web/src, shared/src — integration seams emphasized (app.ts/index.ts wiring, submitFlag flow, WS onSubmit, cross-stream contracts)
Method: full read of all server/web/shared source + test scan; `tsc --noEmit` on all 3 workspaces; full test run (server 387 / web 57 / shared 13 = 457 passed). Note: files were being edited by stream agents during review; findings re-verified against latest state at 20:05 KST.

## VERDICT: REQUEST_CHANGES

2 critical, 7 major, 12 minor findings. The per-stream code is individually strong (pure engines, DI seams, real-infra tests), but the seams where streams meet are broken in ways no per-stream test can catch: the web client and server disagree on every list-response shape, the WebSocket is unreachable from the web app (cookie-name mismatch), and the rules overlay writes orphaned ledger events.

---

## CRITICAL

### C1. Web client ↔ server response-shape mismatch (all list endpoints + /auth/me)
- Files: web/src/api/client.ts:123-196 vs server/src/api/events.ts:244, server/src/api/challenges.ts:242-268, server/src/api/teams.ts:201, server/src/api/announcements.ts:76, server/src/api/auth.ts:282
- Problem: server returns wrapped objects (`{events:[...]}`, `{challenges:[...]}`, `{teams:[...]}`, `{announcements:[...]}`, `{user:...}`) but client.ts types the same calls as bare `Event[]`, `Challenge[]`, `Team[]`, `Announcement[]`, `User` and casts `parsed as T` with zero runtime validation. Runtime effects:
  - EventBoardPage.tsx:45 `for (const challenge of challenges)` iterates a non-iterable object → TypeError → page crash (no error boundary in App.tsx).
  - HomePage.tsx:104-113 `events.length` is undefined → event list silently renders nothing.
  - AdminPage.tsx:110,208 challenge/announcement lists always empty.
  - AuthContext.tsx:33-35 stores `{user:{...}}` as `User` → header shows empty username (Layout.tsx `user.displayName`), I18nBridge locale relay broken.
- Root cause: shared/src/types.ts defines request DTOs but no list-response DTOs; the two streams guessed different shapes.
- Fix: add `ListEventsResponse`/`ListChallengesResponse`/`ListTeamsResponse`/`ListAnnouncementsResponse`/`MeResponse` to shared/src/types.ts, unwrap in client.ts (`res.events` etc.), and add a contract test hitting a real `buildApp` instance (see M7).

### C2. WebSocket unreachable from the web app (auth cookie contract mismatch)
- Files: server/src/realtime/ws.ts:179 (looks for cookie named `token` or `?token=`), server/src/api/auth.ts:26 (`SESSION_COOKIE = 'flagstorm_session'`), web/src/hooks/useEventSocket.ts:24-30 (builds `/ws?event=...` with no token)
- Problem: the server sets its session cookie as `flagstorm_session`, but the WS gateway only reads a cookie named `token` or a `?token=` query param. The web client sends neither. Every WS connection from the app gets HTTP 401 before upgrade → `useEventSocket` reconnects forever with backoff → live leaderboard/feed never work in the integrated product. The login response even carries `token` (AuthResponse) which the web never stores or uses for WS.
- Fix (pick one): (a) ws.ts extractToken accepts `flagstorm_session` (reuse SESSION_COOKIE from api/auth.ts); or (b) AuthContext stores `res.token` and useEventSocket appends `?token=`. Option (a) is smaller; document the choice in ws.ts header.

## MAJOR

### M1. Rules overlay events are orphaned and self-collide on idempotency key
- Files: server/src/api/submissions.ts:225-238 (subject lacks eventId/teamId/uniqueRef), server/src/engines/rules.ts:181-183
- Problem: `effectToDraft` reads `subject.eventId` / `subject.teamId` (documented as caller-filled contract fields) but submitFlag's subject only carries `{category, points, teamSlug, challengeSlug}`. eventId falls back to `''`, teamId to `null`. Consequences: (1) RULE_EFFECT rows have eventId='' → excluded from every event's fold/replay (`replay()` filters by eventId); (2) teamId=null → skipped by leaderboard.applyScoringEvent (leaderboard.ts:75); (3) idempotency key degenerates to `rule:{ruleId}::` — identical for every firing of the same rule → after the first firing all later firings are deduped forever. The rule overlay is effectively non-functional on the main scoring path. Note submitFlag does pass eventId/teamId in `context` (submissions.ts:233-236) but rules.ts only reads context for timeWindow evaluation.
- Fix: put `eventId`, `teamId`, and a per-trigger `uniqueRef` (e.g. `submission.id`) into the subject in submitFlag, or change effectToDraft to read `context.eventId/context.teamId` with subject as override. Also honor `rulesResult.notifications` — currently discarded entirely (submissions.ts:241 uses only `.events`), so `notify` effects never reach feed/announcement.

### M2. WS submit authorization diverges from HTTP submit (membership never checked)
- Files: server/src/index.ts:134-136, server/src/api/auth.ts:46-63, server/src/api/submissions.ts:339-345
- Problem: the WS adapter resolves the team as `auth.teamId ?? meta.teamId`. But `signToken` issues payloads `{sub, role, iat, exp}` — never a `teamId` claim — so `auth.teamId` is always null for server-issued tokens, and every WS submission attributes to the client-supplied `meta.teamId` with no membership validation (the HTTP path requires `findUserTeamsInEvent`). Any authenticated user can submit flags as any team in any event over WS.
- Fix: in the WS adapter, verify the resolved teamId against the user's actual memberships (`findUserTeamsInEvent(db, auth.userId, event.id)`) before calling submitFlag; or include a teamId claim when the token is issued for a team-scoped session.

### M3. WS ack payload violates the shared WsAckMessage contract
- Files: server/src/index.ts:164-165 (`return { ok: true, submission: result }` where result is a full SubmitFlagResponse), server/src/realtime/ws.ts:666 (casts to `Submission`), shared/src/types.ts:603-609 (`submission?: Submission`)
- Problem: the ack's `submission` field carries `{submission, scoringEvents, teamScoreAfter, firstBlood}` instead of a `Submission`. Latent today (web uses REST for submits and ignores acks) but any WS-submit consumer coded against the shared contract breaks.
- Fix: return `result.submission` (the Submission entity), or extend WsAckMessage with a `result?: SubmitFlagResponse` field and keep `submission` for the entity.

### M4. Leaderboard recovery and snapshot paths are dead code
- Files: server/src/realtime/leaderboard.ts:160-177 (snapshot), :179-209 (restoreFromLedger) — grep confirms zero callers in src/
- Problem: ADR-004 promises "Redis sorted set 증분 + Postgres 스냅샷" and restart-safe recovery, but bootstrap (index.ts) never calls either. After a Redis flush/restart the leaderboard silently renders empty while the ledger still holds the truth; score_snapshots is never populated.
- Fix: on `start()`, call `restoreFromLedger(eventId)` for events in live/scoring state (or lazily on first getLeaderboard miss), and schedule a periodic `snapshot()` (e.g. every 60s per active event) via the existing worker registry pattern.

### M5. PATCH config semantics are lossy and inconsistent between the two streams
- Files: server/src/api/events.ts:327-330, server/src/api/challenges.ts:313-317
- Problem: events PATCH does `{...event.config, ...body.config}` — a shallow spread, so a nested patch (`{jeopardy:{firstBloodBonus:75}}`) replaces the whole `jeopardy` object; fields not in the patch silently revert to DEFAULT_EVENT_CONFIG via mergeEventConfig. challenges PATCH does `withChallengeConfigDefaults(body.config)` — replaces the ENTIRE config, dropping the existing flag/hints/decay unless resupplied. Two streams, two different (both lossy) merge strategies.
- Fix: deep-merge the patch into the existing config first (`deepMergeConfig(event.config, body.config)` from shared), then fill defaults. For challenges, merge `body.config` over the stored config before applying `withChallengeConfigDefaults`. Add a test for partial nested PATCH on both resources.

### M6. Public watch page vs authenticated server routes
- Files: web/src/pages/WatchPage.tsx:9-12 ("공개 — 비로그인 접근 가능"), server/src/api/events.ts:235,295 (requireAuth on all event routes), ws.ts preHandler (token required)
- Problem: the watch UX promises anonymous access, but every route it calls requires auth and the WS requires a token → anonymous visitors get 401 → the page renders "notFound" forever.
- Fix: either drop `requireAuth` from public read routes (GET event, GET leaderboard, GET announcements, WS read-only) or update the WatchPage doc/UX to state login is required. Decide one and align docs/02-spec.

### M7. No cross-stream contract or end-to-end tests
- Files: web/src/api/client.test.ts (hand-rolled fetch mocks), server/test/* (fakes + real PG/Redis, never the web client)
- Problem: web tests mock `fetch` with bodies authored from the client's own assumptions; server tests exercise the API with fakes/real DB but never against the web client's expectations. C1, C2, M3 are exactly the seam bugs this gap lets through — 457 tests pass while the integrated app's home page renders empty and WS never connects.
- Fix: add a contract test layer: boot `buildApp` with real infra (test/infra.ts already provides PG/Redis) and assert the actual JSON shapes the web client consumes (or generate client DTO types from the server responses). A single Playwright smoke test (home → event board → submit) would have caught C1/C2.

## MINOR

### N1. Rate-limit bucket split between HTTP and WS paths
- server/src/api/submissions.ts:349 (`rl:{eventId}:{teamId}:submits`) vs server/src/realtime/ws.ts:644-645 (`identity = auth.teamId ?? auth.userId`; also falls back to event slug when unresolved). Same team gets two independent buckets over the two transports (WS uses userId because no teamId claim exists — see M2), so the configured `submissionsPerMinPerTeam` is effectively doubled/inconsistent. Fix: resolve a canonical team identity for both paths.

### N2. Scoring writes are not transactional
- server/src/api/submissions.ts:240-265 — ledger.append (e) happens before the submission result UPDATE (f); a crash between them leaves the submission row 'pending'/0 points while the ledger is already scored. The 23505 conflict path (257-264) throws AFTER ledger events exist. Deterministic keys (flag:{team}:{challenge}) prevent double points, but row-vs-ledger divergence persists. Fix: run append+update in one transaction (extend LedgerStoreLike to accept a tx executor), or update the submission row first and append after.

### N3. Hint purchase bypasses the jeopardy engine and duplicates its logic
- server/src/api/submissions.ts:425-439 hand-builds the HINT_COST draft instead of calling engines/jeopardy.ts:509-536 `computeHintPurchaseEvents` (which exists and is exported). Drift already visible: engine normalizes `-0`→`0`, route uses `-Math.abs(cost)` (yields -0 for cost 0). Also sets `result:'correct'` for a purchase — a semantic stretch of SubmissionResult. Fix: call the engine function; document the result-value convention for non-flag kinds.

### N4. K-of-N health logic duplicated between workers and engines
- server/src/workers/healthcheck.ts:29-49,57-84 (HealthState, HEALTH_CHECK_DEFAULT_K/N, defaultEvaluateHealth) duplicates server/src/engines/attackdefense.ts:27-36,79-117 (same types/constants/algorithm). Both copies are tested, so they can drift silently. Fix: import the engine's function/constants in the worker (same package — the "don't import Stream B" rationale no longer applies post-merge), keeping the injectable seam.

### N5. foldScoringEvents has no default bucket for unknown event types
- server/src/ledger/store.ts:67-76 — `BUCKET_BY_TYPE[event.type]` is undefined for an unrecognized type (the column is `text`, no DB enum), so `breakdown[undefined] += delta` violates the documented invariant `total = Σ buckets`. The mirror implementation realtime/helpers.ts:54-55 defaults unknown types to 'bonus'. Fix: add the same neutral default in foldScoringEvents so the two mappings agree.

### N6. WS submit error taxonomy collapses HTTP semantics
- server/src/index.ts:165-173 — every error from submitFlag (409 event-status gate, 409 duplicate, 403) becomes `code:'submission_failed'`, while the same adapter emits fine-grained codes (not_found/bad_request/forbidden) for its own lookup failures. Fix: map `err.statusCode` to a code (409→conflict, 403→forbidden, …) in the catch.

### N7. LocalProvider deviates from the documented RunnerProvider error policy
- server/src/providers/types.ts:76-79 says createInstance/restartInstance failures return a status='error' handle, not throws. server/src/providers/local.ts:44-46 throws on missing command; :98,:120 throw on unknown id. DockerProvider complies. Fix: return error handles in LocalProvider for contract parity (callers like InstanceManager.wakeOrHeal branch on handle.status, not exceptions).

### N8. parseCpuShares dead branch
- server/src/providers/docker.ts:439-447 — `if (n < 1)` and the fall-through compute the identical `Math.round(n * 1024)`; the comment implies differentiated handling that the code doesn't have. Fix: collapse to one expression or implement the intended distinction.

### N9. HealthCheckWorker idempotency keys reset on restart
- server/src/workers/healthcheck.ts:307-317 — the per-instance transition counter is in-memory; after a restart, `hc:{instanceId}:{n}:{state}` keys can collide with pre-restart keys and be wrongly deduped by the ledger (silently lost score events). Fix: derive the counter segment from a persistent source (timestamp, DB sequence) instead of a memory counter.

### N10. AuthContext dead conditional
- web/src/auth/AuthContext.tsx:36-43 — the `if (err instanceof ApiError && err.status !== 401)` branch body is comment-only; both paths end at `setUser(null)`. Either implement the intended distinction (e.g. keep prior user on transient non-401 errors) or drop the condition.

### N11. Leaderboard read/publish amplification
- server/src/realtime/leaderboard.ts:134-145 — one HGETALL per entry (up to 100) per getLeaderboard call; pipeline them or use a single HMGET-style batch. server/src/api/submissions.ts:278-287 — re-fetches AND republishes the whole leaderboard once per scoring event (a 3-event solve = 3 full broadcasts). Fix: apply all events, then fetch+publish once.

### N12. Minor consistency polish
- server/src/api/challenges.ts:324-330 audit `after` logs only id/slug/points while events.ts logs full before/after — unify audit granularity.
- server/src/api/auth.ts:221 comment typo "cittext" → "CITEXT".
- server/src/index.ts:206-207 and realtime/redis-publisher.ts:25-27 use console.error while the app uses pino — acceptable pre-bootstrap / injectable-onError, but consider logging via the app logger once available.
- web/src/components/ChallengeForm.tsx:59 reuses `newIdempotencyKey()` as hint ids — works but conflates two concepts; a dedicated `newId()` would read better.

## OPEN QUESTIONS (low confidence — surfaced, not blocking)

- Q1 (LOW): workers/ and providers/ (createWorkers, DockerProvider, LocalProvider, InstanceManager, drizzleInstanceStore) have zero callers outside their own modules — intentionally deferred to M2/M3 (A&D/KoTH), or an oversight for M1? If M1 ships as-is, instance-lifecycle features are unexercised code.
- Q2 (LOW): `pointsAwarded` (submissions.ts:245-247) sums only positive FLAG_POINT_TYPES deltas, so decayed/negative rule deltas never appear in the submission even though they affect teamScoreAfter. Intended semantics?
- Q3 (LOW): WS `team` channel maps to the connection event's leaderboard+feed (ws.ts:207-209); the validated teamSlug is otherwise unused. Was per-team channel isolation intended?

## TOP 5 STRENGTHS

1. ADR-004 event-sourcing core is faithfully realized: append-only ledger with deterministic idempotency keys, pure fold/replay functions, fast-check property tests, and a documented no-drift KoTH batching model.
2. Clean DI seams: buildApp consumes narrow interfaces (JeopardyEngineLike, LedgerStoreLike, RulesEvaluator, RealtimePublisher, LeaderboardService); test fakes satisfy the real contracts, making streams independently verifiable.
3. Documentation discipline is excellent: every module header states design + ADR/FR references; comments capture decisions and rejected alternatives (ReDoS heuristics, SECOND_BLOOD dedup strategy, fail-open publisher policy with comment+log+bounded scope).
4. Defensive, pure engines: no-throw contract, NaN/invalid-input handling, timing-safe token comparison, dummy-hash timing uniformity, prototype-pollution-safe deepMergeConfig, ReDoS guard with documented limits.
5. Real-infrastructure integration tests (Docker PG/Redis, real argon2 round-trip, real WS gateway lifecycle incl. heartbeat/cleanup/maxPayload) plus graceful shutdown with drain deadline and idempotent stop().

## TOP 5 WEAKNESSES

1. No contract layer between streams: shared types cover requests but not responses; web client casts blindly (`parsed as T`), so shape drift (C1) is invisible to tsc and to per-stream tests.
2. The integration seams were never exercised end-to-end: WS auth (C2), WS ack shape (M3), and rules-overlay wiring (M1) each fail exactly where two streams met; 457 green tests coexist with a broken integrated app.
3. Authorization model is inconsistent across transports: HTTP requires team membership; WS accepts any client-asserted teamId (M2) because the token never carries one.
4. Recovery/persistence paths exist but are never invoked (M4: restoreFromLedger/snapshot; workers/providers unwired — see Q1), so ADR-004's durability promises are only half-implemented at runtime.
5. Update semantics are lossy in two different ways across resources (M5), with no tests covering partial nested PATCH.

## RECOMMENDATION

REQUEST_CHANGES — fix C1, C2, M1-M6 (and M7's contract tests to prevent regression) before M1 sign-off. The individual stream implementations are high quality; the gap is integration verification, which is cheap to add now (one contract-test layer) and expensive to retrofit after M2/M3 build on the same seams.
