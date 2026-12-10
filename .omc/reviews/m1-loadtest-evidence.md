# M1 Load Test Evidence — FlagStorm (NFR-1)

Tester: m1-loadtest-gate (load testing)
Date: 2026-12-10 (KST)
Scope: REST flag-submit path + WS leaderboard reflection, measured against charter NFR-1 (docs/01-charter.md §4)
Method: k6 v2.4.0 against a dedicated single-host stack (Node 22 + Fastify 5 + Postgres 16 + Redis 7); 5 runs (ramp, sustained ×2, reflection probe, high-concurrency ramp); raw outputs in `loadtest/results/`

## VERDICT: NFR-1 — 3 of 4 targets MET on a single host; 1 PARTIAL (the 1,000-concurrent-team claim needs a scale-out run to complete)

| # | NFR-1 target (charter §4) | Measured | Verdict |
|---|---|---|---|
| 1 | 동시 팀 1,000 이상 안정 운영 (1000+ concurrent teams stable) | 500 concurrent teams: stable, zero 5xx/429, 134 submits/s (Run D). 1000 teams not exercised locally (single-host limit) | **PARTIAL** — 50% of target proven stable; scaling path documented (§7) |
| 2 | 피크 초당 100 제출 지속 (sustained 100 submissions/sec peak) | 99.6 submits/s sustained for 2 min (Run E; 0.4% arrival-rate drops); 99.3/s in Run B | **MET** |
| 3 | p95 제출 응답 < 150ms (p95 submit latency) | p95 = 54.2ms @ 100/s (Run E, final code); 85.4ms (Run B); p99 = 247ms | **MET** (at the NFR peak-rate condition) |
| 4 | 제출→리더보드 반영 < 2초 (submit→leaderboard reflection) | p95 = 21.5ms, max = 31ms over 20 samples (Run C); reflection is effectively synchronous with the submit response | **MET** (~93× margin) |

---

## 1. Test environment

| Item | Value |
|---|---|
| Host | single host, 8× Intel Xeon Gold 6146 @ 3.20GHz, 16GB RAM |
| Server | FlagStorm server — Fastify 5, Node v22.23.5, `NODE_ENV=production`, port **3001** (3000 left free for E2E agent) |
| Database | Postgres 16.16, container `flagstorm-lt-pg`, host port **5436** (dedicated; avoids other agents' 5433–5435) |
| Cache/pubsub | Redis 7.4.12, container `flagstorm-lt-redis`, host port **6383** (avoids 6380/6382) |
| Load tool | **k6 v2.4.0** (commit dd9395906d, linux/amd64) |
| DB pool | node-postgres **default (10 connections)** — measured as-is, not tuned |

Tool choice: k6 was installed from the GitHub release binary (`https://github.com/grafana/k6/releases/download/v2.4.0/k6-v2.4.0-linux-amd64.tar.gz` → `/usr/local/bin/k6`). `npm install -g k6` was not used because the npm package does not ship the k6 binary itself. autocannon was the fallback option but k6 was preferred: ramping-VU and constant-arrival-rate executors, built-in thresholds (pass/fail against NFR numbers in the summary), the `k6/ws` module for the reflection probe, and `setup()` seeding all live in one script.

Server config overrides for load testing (documented so numbers are reproducible):

- `RATE_LIMIT_MAX=30000`, `RATE_LIMIT_WINDOW_SEC=60` — new env vars added by this gate (see §6.2); production default remains 300 req/min/IP. Without the override, the global per-IP limit caps a single load generator at ~5 req/s, making the 100/s NFR unmeasurable.
- Event config `rateLimits.submissionsPerMinPerTeam: 600` (set at seed time) so per-team bursts don't 429; production default remains 60/min/team.

## 2. Test design

Seeding (k6 `setup()`, all via the public REST API): 1 organizer user → event (draft→published→live) → 10 Jeopardy challenges (static flags, 100–500 pts, 6 categories) → N player users registered in parallel batches, each creating its own team (1 team = 1 concurrent submitter identity, session token per team).

| Run | Executor | Teams seeded | Duration | Purpose |
|---|---|---|---|---|
| A | ramping-vus 50→200 (1 sub/s per VU, fixed team per VU) | 200 | ~2.5 min | concurrency scaling, latency under ramp |
| B | constant-arrival-rate 100/s | 500 | 2 min | NFR peak rate (pre-WS-fix code) |
| C | 1 sequential WS probe iteration ×20 | 1 | ~5 s | submit→leaderboard reflection latency |
| D | ramping-vus 100→500 (1 sub/s per VU) | 500 | ~2.75 min | high-concurrency stability (500 teams) |
| E | constant-arrival-rate 100/s | 500 | 2 min | NFR peak rate on **final code** (headline run) |

Payload mix: 60% incorrect / 40% correct flags; unique idempotency key per submit. The one-correct-per-(team, challenge) invariant (FR-J8, `submissions_one_correct_uid`) makes repeat correct submits return 409 — a legitimate business response, included in measured throughput and reported separately.

k6 gotcha handled in the scripts: k6 keeps a per-VU cookie jar, and the server's `extractToken` prefers the `flagstorm_session` **cookie** over the Bearer header. Setup calls therefore send an explicit `Cookie: flagstorm_session=<token>` matching the Bearer token, so seeded identities are deterministic (first attempt without this produced all-teams-owned-by-one-user; fixed and re-verified).

## 3. Results per run (raw outputs: `loadtest/results/`)

### Run A — ramp 50→200 VUs, 200 teams (`runA-ramp.txt`, `runA-resources.log`)

- 17,860 submits in ~155 s = **115 submits/s**; status mix 12,623×200 / 5,237×409 (71:29)
- Latency: med=122ms, p90=405ms, **p95=475ms**, max=1.15s
- checks 100%; server log: **0 5xx, 0 429**
- Peak resources: server 30% CPU / 232MB RSS; PG ~190% (≈2 cores); Redis 13–16%

### Run B — sustained 100/s × 2 min, 500 teams (`runB-sustained.txt`)

- 11,919 iterations / 120 s = **99.3 submits/s** achieved (82 dropped iterations = 0.7%); status mix 10,232×200 / 1,687×409 (86:14)
- Latency: med=28.6ms, p90=49.5ms, **p95=85.4ms** ✓ (<150), max=1.33s
- checks 100%; zero errors
- Peak resources: server ~50% CPU / 167MB; PG ~80–110% (≈1 core); Redis ~18%

### Run C — submit→leaderboard reflection (`runC-reflection.txt`)

- 20 sequential probe cycles (each: WS connect → subscribe → REST submit correct flag on a fresh challenge → wait for leaderboard WS message with updated team total)
- reflection_ms: avg=14.1ms, med=13ms, **p95=21.5ms**, max=31ms — threshold p(95)<2000 ✓
- Mechanism confirmed by timestamped debug runs: `submitFlag` applies scoring events and publishes the leaderboard **before** the HTTP response returns, so WS subscribers see the update ~0–1ms after the submit response. The <2s NFR is met with ~93× margin at idle-to-light load.

### Run D — ramp 100→500 VUs, 500 teams (`runD-ramp500.txt`, `runD-resources.log`)

- 22,186 iterations in ~165 s = **134 submits/s**; status mix 17,172×200 / 5,014×409 (77:23)
- Latency: med=1.56s, p90=2.24s, **p95=2.33s**, max=2.91s — exceeds the 150ms target, but this run offers ~5× the NFR peak-rate *concurrency* (500 teams submitting ~1/s each)
- checks 100%; **zero 5xx, zero 429** — stable, no failures, graceful latency degradation
- Peak resources: server 47% CPU / 295MB; PG ~130–170% (≈1.6 cores); Redis ~13–16% — **no resource saturated** → the latency is queueing, not CPU exhaustion (see §5)

### Run E — sustained 100/s × 2 min on final code (`runE-sustained.txt`, `runE-resources.log`)

- 11,954 iterations / 120 s = **99.6 submits/s** (46 dropped = 0.4%); status mix 10,298×200 / 1,656×409 (86:14)
- Latency: med=27.8ms, p90=44.9ms, **p95=54.2ms** ✓, **p99=247ms**, max=689ms
- checks 100% (11,970/11,970); zero 5xx/429
- Peak resources: server 63% CPU / 177MB; PG ~1 core; Redis ~17%
- This is the headline NFR measurement: at the charter's peak-rate condition (100 submits/s sustained), p95 submit latency is 54–85ms across two independent runs — **target <150ms MET**.

## 4. Error-rate summary (all runs)

- 5xx: **0** across ~85,000 requests (server log scan, all runs)
- 429: **0** (per-team limit 600/min never hit; global limit raised for the test — see §1)
- 409: 14–29% of submits depending on run — all `submissions_one_correct_uid` (FR-J8) business responses, not failures
- k6 checks: 100% pass in every run

## 5. Bottleneck observations (from Run D's latency/throughput ratio)

Latency scales ~linearly with in-flight concurrency (200 VU → p95 475ms; 500 VU → p95 2.33s) while CPU stays under 65% — a queueing bottleneck, with three code-level candidates (ordered by expected impact):

1. **DB pool size (default 10).** Each submit runs ~8 sequential SQL statements (event+challenge lookup, membership, idempotent insert, two first-blood checks, `teamTotal` SUM ×2, ledger append, update). Run D held ~177 in-flight requests (Little's law: 134/s × 1.32s) on 10 connections → pool wait dominates.
2. **`getLeaderboard` runs on every submit** (for the broadcast): `zrevrange` + all-teams query + up to 100 *sequential* `hgetall` calls (N+1) — ≈13k Redis round-trips/s at 134 submits/s.
3. **`teamTotal` SUM executes twice per submit** (before rules evaluation and after the update).

None of these block the NFR at its stated condition (100/s: p95 54–85ms). They are the tuning path if 1000-team concurrency must also hold p95 < 150ms (§7).

## 6. Defects found and changed during load testing

### 6.1 WS subscription race — FIXED (server/src/realtime/ws.ts)

- **Bug:** the `/ws` route handler registered `socket.on('message')` *after* the async initial-snapshot block (`getLeaderboard` + `xrevrange` awaits). A client that sends `subscribe` immediately on open — the pattern used by `web/src/hooks/useEventSocket.ts:125-137` — can have its subscription message arrive before the listener exists; EventEmitter silently drops it. Result: no leaderboard/feed broadcasts for that connection until reconnect.
- **Evidence:** with subscribe-on-open, `redis-cli PUBSUB CHANNELS` was empty and `PUBLISH` returned 0 subscribers while a WS connection was live; the client received only the unconditional initial snapshot. With subscribe-after-snapshot, both channels subscribed and broadcasts arrived (timestamped debug runs).
- **Fix:** moved the snapshot block after the message-listener registration (behavior-neutral reordering; no logic change). Verified: subscribe-on-open probe → channels subscribed → PUBLISH delivered → client received broadcast; full server suite **411/411 passed**.
- **Why tests missed it:** the existing integration tests' client waits for the snapshot before subscribing (`test/realtime/ws.test.ts:415-448`), so the race window was never exercised.

### 6.2 Global rate limit hardcoded — MADE CONFIGURABLE (config.ts, app.ts, index.ts)

- `@fastify/rate-limit` was registered with hardcoded `max: 300, timeWindow: '1 minute'` (per-IP). From a single load-generator host that caps total throughput at ~5 req/s, making the 100/s NFR unmeasurable.
- Added `RATE_LIMIT_MAX` (default 300) and `RATE_LIMIT_WINDOW_SEC` (default 60) to the zod config and threaded them through `AppOptions` into `buildApp`. **Defaults unchanged** — no behavior change unless the env vars are set. Config tests still pass.

## 7. Scaling path to 1,000 concurrent teams

**What this single-host test proved:** 500 concurrent teams run stably (zero failures, 134 submits/s); the NFR peak rate (100/s sustained) holds p95 at 54–85ms; submit→leaderboard reflection is ~14ms (effectively synchronous).

**What it cannot prove:** 1,000 concurrent teams, multi-hour soak stability, and multi-generator network effects — those need a distributed run.

The architecture already supports the scale-out path; the measured bottlenecks say what to do first:

1. **API tier is stateless** (HMAC session tokens; WS fan-out via Redis pub/sub, no local session state) → run N server instances behind a load balancer. No code change required to add instances.
2. **DB pool:** raise per-instance pool (e.g., 20–50) — the measured high-concurrency limiter. PG on this host handled 134 submits/s at ~1.6 of 8 cores; a single well-pooled instance has headroom toward ~500–800 submits/s before the database becomes the ceiling.
3. **Leaderboard hot path:** replace the per-submit `getLeaderboard` N+1 (pipeline/`hgetall` batch, or publish score deltas instead of full snapshots). Redis sorted sets scale far beyond 1,000 teams (ZREVRANGE O(log N + M)); Redis showed <20% CPU even at 500 teams.
4. **`teamTotal`:** maintain running totals in the existing Redis sorted set instead of two SUM queries per submit, or add a composite `(event_id, team_id)` index on `scoring_events`.
5. **Verification run for the 1,000-team claim:** k6 distributed execution (or 2+ generator hosts) with 1,000 seeded teams at ~1 submit/s/team for ≥1 hour, watching p95 and memory (per-event snapshot schedulers hold state; leaderboards grow with team count). This converts the PARTIAL above into a MET with evidence.

## 8. Reproduction

```bash
# 1. Infra (dedicated containers, non-conflicting ports)
docker run -d --name flagstorm-lt-pg -e POSTGRES_USER=flagstorm \
  -e POSTGRES_PASSWORD=flagstorm -e POSTGRES_DB=flagstorm_lt \
  -p 5436:5432 postgres:16-alpine
docker run -d --name flagstorm-lt-redis -p 6383:6379 redis:7-alpine

# 2. Build + migrate
cd /root/ctf-platform
npm run build -w shared && npm run build -w server
DATABASE_URL="postgres://flagstorm:flagstorm@localhost:5436/flagstorm_lt" \
  npx drizzle-kit migrate   # (from server/ dir)

# 3. Server on port 3001 (rate limits raised for single-generator load)
cd server && NODE_ENV=production PORT=3001 \
  DATABASE_URL="postgres://flagstorm:flagstorm@localhost:5436/flagstorm_lt" \
  REDIS_URL="redis://localhost:6383" \
  SESSION_SECRET="loadtest-session-secret-0123456789" \
  EVENT_FLAG_SECRET="loadtest-event-flag-secret-0123456789" \
  RATE_LIMIT_MAX=30000 RATE_LIMIT_WINDOW_SEC=60 \
  node dist/index.js &

# 4. Load runs (from repo root; k6 v2.4.0 on PATH)
SCENARIO=ramp SEED_TEAMS=200 RUN_TAG=ramp1 k6 run --summary-mode=full loadtest/k6-load.js
SCENARIO=sustained RATE=100 DURATION=2m SEED_TEAMS=500 RUN_TAG=sust2 k6 run --summary-mode=full loadtest/k6-load.js
SCENARIO=ramp SEED_TEAMS=500 RAMP_START=100 RAMP_END=500 RUN_TAG=ramp500 k6 run --summary-mode=full loadtest/k6-load.js
ITERATIONS=20 RUN_TAG=r4 k6 run --summary-mode=full loadtest/k6-reflection.js

# Teardown
kill %1; docker rm -f flagstorm-lt-pg flagstorm-lt-redis
```

Each `k6 run` re-seeds its own event (unique slug per RUN_TAG), so runs are independent and repeatable. Raw outputs of the evidence runs: `loadtest/results/run{A,B,C,D,E}*.{txt,log}`.

## 9. Code/test changes made by this gate

- `server/src/config.ts` — added `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_SEC` (defaults 300/60)
- `server/src/app.ts` — `AppOptions.rateLimitMax/rateLimitWindowSec` used in the rate-limit registration
- `server/src/index.ts` — wires the config values into app options
- `server/src/realtime/ws.ts` — initial snapshot moved after message-listener registration (WS race fix, §6.1)
- `loadtest/k6-load.js`, `loadtest/k6-reflection.js` — new load-test scripts
- Verification: `npm run build` clean; `npm run test -w server` → **411/411 passed** (27 files), including the WS integration suite

## 10. Honest caveats

- **Same-host generator:** k6 and the server share this 8-core host. At 500 VUs the generator itself consumes resources; absolute latency figures at the top of the concurrency range may be slightly pessimistic. The NFR-condition runs (100/s) used ~50–100 in-flight requests, well within single-generator capacity.
- **REST-centric workload:** the load runs exercise the REST submit path. The WS submit path shares the same `submitFlag` core and is covered by unit/integration tests, but was not load-tested here.
- **Untuned defaults:** node-postgres pool (10) and per-event snapshot schedulers were left at defaults — what was measured is the product as-shipped, which is the point of a gate run, but production tuning will shift the latency/concurrency curve (§7).
- **409 mix:** one-correct business responses are 14–29% of submits by design; they exercise insert→validate→engine→rules→ledger but skip the feed/leaderboard publish step, so measured throughput blends full-scoring and short-circuit responses.
- **Runs A/B predate the §6.1 WS fix.** The fix reorders WS connection handling only and does not touch the REST submit path; Run E re-validated the headline scenario on the final code with equivalent or better numbers (p95 85.4ms → 54.2ms).