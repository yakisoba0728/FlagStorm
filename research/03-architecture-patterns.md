# 03 — Architecture Patterns Research
## Next-Generation CTF Competition Platform

Research target: a deployable CTF platform natively supporting Jeopardy, Attack & Defense,
King of the Hill, hybrid, and cyber-range modes, sized for ~2000 concurrent teams,
deployable as single-host docker-compose or scaled-out horizontally.
Date: 2026-12-10. Status: decision-ready.

---

## 1. Design Drivers

| # | Driver | Implication |
|---|--------|-------------|
| D1 | 5 competition modes, extensible | Scoring must be pluggable, not hardcoded to one mode |
| D2 | ~2000 concurrent teams | Event-driven scoring; no per-request full-table scoring |
| D3 | Single-host compose AND scaled-out | Same codebase; infrastructure differences behind adapters |
| D4 | Untrusted challenge author code + untrusted participant traffic | Isolation boundary must separate the two trust domains |
| D5 | Small autonomous team, long-term maintenance | Boring, well-documented tech; strong typing; few moving parts |
| D6 | Score correctness is the product | Event-sourced, idempotent, replayable scoring ledger |

---

## 2. Decision Summary Table

| Area | Decision | Rationale | Rejected alternatives |
|------|----------|-----------|----------------------|
| Instance isolation | Pluggable `RunnerProvider`; default **Docker** (optionally gVisor runtime), local process provider for dev | Balance of isolation, ops simplicity, ecosystem | Firecracker/Kata default (overkill ops); bare process sandbox (weak isolation for prod) |
| Instance model | **Per-team instances** for dynamic modes; shared for static jeopardy services | Fairness, reset semantics, blast-radius control | Fully shared instances (score gaming, noisy neighbors) |
| Provisioning | **Lazy create on first access** + idle TTL reclamation + explicit reset | Cold-start cost only paid when used; bounded resource use | Pre-provision all 2000 teams at event start (waste, slow start) |
| Team networking | Per-team bridge networks; host-based routing `*.ctf.example.com` | Works single-host and scaled-out identically | Port-offset scheme only (doesn't scale past one host) |
| Realtime transport | **WebSocket** (primary), SSE acceptable fallback | Bidirectional needed for live scoreboard + submissions over same channel | SSE-only (no submit channel); polling (latency, load) |
| Event bus | **Redis pub/sub** for multi-node fan-out; Postgres for durable log | Sub-ms fan-out, single dependency already needed for cache/sorted sets | Postgres LISTEN/NOTIFY (payload limits, no persistence, connection fan-out cost at 2000 teams) |
| Leaderboard | **Incremental** aggregation in Redis sorted sets; Postgres snapshots for durability/recovery | O(log n) updates; instant leaderboard at 2000 teams | Precomputed full recompute per event (O(n) per event, too slow at peak) |
| Data store | **PostgreSQL** (system of record) + JSONB for rule config; Redis for hot state | Relational integrity for submissions/scores; JSONB flexibility for scoring rules | Document store (weak for event-sourced scoring invariants); two DBs of each kind |
| Scoring engine | **Hybrid**: native engine per mode behind common interface + declarative JSON rule overlay | Native engines handle mode quirks; overlay handles per-event tweaks without code | Pure declarative (loses decay/attack logic expressiveness); pure hardcoded (every event needs a code change) |
| Scoring consistency | **Event-sourced ledger**: score = fold(events); idempotency key per event | Score never goes backwards incorrectly; full replay/audit | Mutable score columns (drift, no audit) |
| Flag validation | Static + regex + **dynamic per-team flags via HMAC**; dedup unique index; per-team rate limits | Prevents flag sharing, duplicate submissions, brute force | Single global flag string per challenge (trivially shareable) |
| Backend stack | **TypeScript on Node.js 26 LTS**, Fastify 5, Drizzle ORM, Zod | One language front-to-back for a small team; strong typing; huge ecosystem | Go (two languages with TS frontend); Python (weaker typing story, slower) |
| Frontend stack | **React 19 + Vite + TypeScript**, TanStack Query for server state | Ecosystem maturity, hiring/handover ease | SvelteKit (good but smaller ecosystem); Vue (fine but team-facing choice matters less than React's pool) |
| Reverse proxy | **Caddy** single-host; **Traefik** scaled-out (Docker/K8s providers) | Automatic wildcard TLS; dynamic upstream discovery for scale-out | nginx (manual config for per-event DNS patterns); HAProxy (less flexible routing) |
| Load testing | **k6 v2** (TypeScript scripts) | Same language as app; good WS support; realistic thresholds | Locust (Python, second language); JMeter (XML-heavy, dated DX) |

---

## 3. Challenge Instance Isolation

### 3.1 The two trust domains

Isolation requirements differ by who produced the code and who touches it:

1. **Author code** (challenge containers, scoring scripts): semi-trusted, run on the
   organizer's infrastructure. Threat: buggy or malicious authors crashing neighbors,
   escaping containers, resource exhaustion. Isolation needs: strong process/container
   boundaries, resource caps, read-only rootfs where possible.
2. **Participant traffic** (HTTP, raw TCP, DNS from 2000 teams against live services):
   untrusted by definition. Threat: floods, malformed input, exploits against the
   challenge service itself. Isolation needs: network segmentation between teams,
   rate limiting at the edge, restart-on-crash.

Firecracker microVMs and Kata Containers address both domains with hardware-level
isolation, but they add real operational cost (nested虚拟化 support, slower cold starts,
more complex image pipelines, harder debugging) that most CTF deployments do not need.
gVisor (runsc) sits between: userspace kernel interception, near-native startup,
stronger isolation than runc, drop-in via Docker runtime config.

### 3.2 Recommendation: provider abstraction, Docker default

Define a narrow provider interface so the isolation mechanism is an implementation
detail, not an architectural commitment:

```typescript
interface RunnerProvider {
  // Lifecycle
  createInstance(spec: InstanceSpec): Promise<InstanceHandle>;
  getInstance(id: string): Promise<InstanceHandle | null>;
  destroyInstance(id: string): Promise<void>;
  // Introspection
  healthCheck(id: string): Promise<InstanceStatus>;
  listInstances(filter: InstanceFilter): Promise<InstanceHandle[]>;
  // Reclamation
  reapIdle(idleThan: Duration): Promise<string[]>; // returns reaped ids
}

interface InstanceSpec {
  eventSlug: string;
  teamId: string | null;          // null = shared instance
  challengeSlug: string;
  image: string;                  // author-provided image or ref
  env?: Record<string, string>;   // e.g. per-team flag material
  ports: PortMapping[];
  resources: { cpuShares?: number; memMb: number; diskMb: number };
  isolation?: 'default' | 'hardened'; // provider-specific mapping
}
```

Built-in providers:

| Provider | Backing tech | Use | Isolation strength |
|----------|--------------|-----|--------------------|
| `docker` (default) | Docker Engine API via containers; `runsc` selectable for `isolation: 'hardened'` | Production single-host and cluster nodes | Container (namespaces+cgroups); gVisor for hardened |
| `local` | Child processes + optional `nsjail`/`bubblewrap` if present; resource caps via cgroups v2 | Dev/test without Docker; CI | Process-level; fine for smoke tests, not for prod |
| `firecracker` (future) | MicroVMs | Multi-tenant SaaS tier, hostile-author events | VM-level; add when demand appears |

The `local` provider matters more than it sounds: it lets the whole scoring pipeline,
API, and frontend be tested in CI without a Docker daemon, and lets organizers run a
20-team workshop event on a laptop. Both providers must satisfy the same contract
tests (section 10).

Rejected for default: **Firecracker/Kata** — strongest isolation but 3-10x cold-start
penalty and significantly more ops surface than a small team should carry by default;
kept as a pluggable future option. **Raw process sandboxing as the default** — weak
boundary for untrusted author code (a single `fork` bomb or ptrace escape defeats it),
acceptable only for the dev provider.

### 3.3 Resource caps and failure policy

Every instance gets hard caps (CPU shares, memory, PID count, disk quota) set by the
provider from `InstanceSpec.resources`. Crash policy: restart-on-exit with exponential
backoff, capped at N restarts, then mark instance `degraded` and page organizers via
the admin channel. This keeps one crashing challenge from cascading.

---

## 4. Dynamic Instance Provisioning

### 4.1 Instance topology per mode

| Mode | Instance model | Rationale |
|------|----------------|-----------|
| Jeopardy (static) | **Shared** service per challenge | Flags are static or per-team derivable; no state to protect |
| Jeopardy (dynamic/stateful) | Per-team instance | Player state must not collide |
| Attack & Defense | **Per-team** instance of each target service | Teams attack/defend their own instance; fair comparison |
| King of the Hill | Per-hill shared service + per-team claiming state | One hill service, ownership tracked in scoring layer |
| Cyber-range | Per-team topology (multiple linked instances) | Range semantics require a private subnet per team |

### 4.2 Lifecycle

States: `pending → creating → running → (idle) → stopped → destroyed`, plus
`degraded` and `resetting`.

- **Create on first access (lazy):** instance is created when a team first hits the
  challenge's service URL or calls the provision endpoint. Optional pre-warm list for
  events that need instant availability.
- **Idle reclamation:** a sweeper (every 60s) stops instances idle longer than
  `idleTtlSeconds` (default 30 min, per-event configurable); a second sweep destroys
  stopped instances after `destroyTtlSeconds` (default 4 h). State is persisted so
  wake-from-stopped restores env/config but may lose in-instance state — the platform
  must treat instance state as ephemeral and put durable state in the DB.
- **Reset:** explicit admin or per-team action that destroys and recreates the instance
  from the same spec, preserving the team's score history. Reset is itself an audit event.
- **Capacity guard:** at 2000 teams, worst case is 2000 concurrent instances per dynamic
  challenge. Budget with `memMb` caps; the provisioning layer enforces a per-event
  instance quota and queues creates when the host is saturated.

### 4.3 Network segmentation and addressing

**Single host:** per-team Docker bridge networks (`ctf-{event}-{teamslug}`), instances
attached to their team network; published ports via a deterministic scheme
`(basePort + teamIndex * portsPerTeam + serviceIndex)`. Works, but doesn't survive
multi-host.

**Scaled-out (recommended for the product):** host-based routing. Wildcard DNS
`*.{eventDomain}` (e.g. `*.ctf2027.example.com`) pointed at the ingress; the proxy
(Caddy/Traefik) routes `{teamslug}.{eventDomain}` to the right upstream via a lookup
the platform exposes (Traefik's dynamic file/provider, or Caddy's `reverse_proxy` with
a `lookup` + custom resolver, or a small routing sidecar). The routing table lives in
Redis/Postgres and is served to the proxy over its native discovery mechanism.

This gives teams clean URLs like:

```
https://web.acme.ctf2027.example.com
https://pwn.acme.ctf2027.example.com
```

and makes single-host and scaled-out deployments indistinguishable to participants.
Rejected: **port-offset-only scheme** — breaks the moment you add a second host;
**path-prefix routing** (`/t/acme/web`) — breaks challenge services that assume root
paths and generate absolute links.

Cross-team isolation rule: instances on the same team network can talk to each other
(cyber-range linking); instances on different team networks cannot initiate traffic to
each other (enforced by Docker network membership; for scaled-out, network policies or
per-node networks).

---

## 5. Real-Time Scoring Pipeline

### 5.1 Pipeline shape

```
submission → flag validation → scoring event (durable append) → aggregator → fan-out
     │                                                              │
     └── dedup check (unique index)                        Redis pub/sub → WS/SSE → clients
```

Step by step:

1. **Submit** (`POST /api/teams/{team}/submissions`): authenticated, rate-limited.
2. **Validate**: challenge flag rules (section 8). Rejections return 422 with reason;
   they are *not* scoring events (but are audit-logged).
3. **Emit scoring event**: appended to `scoring_events` (Postgres, system of record)
   with a client-supplied-or-server-generated idempotency key. This is the single
   source of truth; everything downstream is a projection.
4. **Aggregate**: the scoring consumer folds the event into per-team totals in Redis
   (sorted sets for rank, hashes for detail) — see 5.3.
5. **Fan-out**: aggregation result published on Redis channels
   (`scores:{eventSlug}`, `team:{teamId}`); WebSocket servers subscribed to those
   channels push deltas to connected browsers.

### 5.2 WebSocket vs SSE; Redis vs Postgres NOTIFY

**WebSocket wins** because the platform needs bidirectional traffic on one connection
(submit flag, request instance reset, receive live score deltas). SSE would force a
separate POST channel and double the connection management. SSE remains a documented
fallback for embedded/proxied environments. Library: `ws` on Fastify's HTTP server, or
`@fastify/websocket` — both mature; no need for Socket.IO (heavy client runtime,
not needed when you control both ends).

**Redis pub/sub over Postgres LISTEN/NOTIFY**: Postgres NOTIFY has a payload cap
(8000 bytes in older versions; fine but tight), no persistence, and fans out over a DB
connection per subscriber — at 2000 teams with multiple WS nodes that's a lot of DB
connections held open for transport-only traffic. Redis is already required for
aggregation state, so using it for fan-out adds zero new dependencies. If Redis is
down, the platform degrades to polling (leaderboard HTTP endpoint) — acceptable.

### 5.3 Leaderboard aggregation at scale

Two strategies, both implemented because they serve different needs:

- **Incremental (hot path, Redis):** each scoring event updates a Redis sorted set
  `leaderboard:{event}` (score = ZSET score) and a per-team detail hash. Leaderboard
  read = `ZREVRANGE` — O(log n + m). This is what the WebSocket clients see.
- **Snapshot (durable, Postgres):** every N seconds or M events, flush aggregates to
  `score_snapshots`; on Redis loss, rebuild hot state from the event log (fold) or the
  latest snapshot + subsequent events.

Why incremental over precomputed-full-recompute: at peak (10k submissions/10 min,
section 10) a full recompute per event is O(teams × challenges) and burns CPU that
scales linearly with event size; incremental is O(1) per event per affected team.

### 5.4 Consistency requirements

- **Score never goes backwards incorrectly:** guaranteed by event-sourcing — current
  score is a pure fold over the ordered event log, so "backwards" only happens via
  explicit events (`DECAY`, `ADMIN_ADJUSTMENT`), which are auditable.
- **Idempotent processing:** every scoring event carries a unique key
  `(team_id, challenge_id, idempotency_key)`; the aggregator dedups on insert.
  Retried submissions and replayed pub/sub messages are therefore safe.
- **Ordering:** per-team ordering by event sequence number assigned inside the Postgres
  transaction (sequence column or `id`); global ordering not required and not guaranteed.
- **Replay:** because events are the source of truth, `rebuild-projection` replays the
  log into any fresh store — used after schema changes or Redis loss.

---

## 6. Data Model Core

Relational (PostgreSQL) chosen over document stores because the domain is full of
invariants best enforced relationally: unique submissions per (team, challenge, flag),
foreign keys from submissions to challenges/teams, transactional event append + score
update. JSONB carries the genuinely variable parts (rule config, challenge metadata).

Core entities (columns abbreviated; full DDL is planner territory):

| Table | Key columns | Notes |
|-------|-------------|-------|
| `users` | id, email, display_name, password_hash, role | Roles: admin, author, player |
| `teams` | id, event_id, name, slug, invite_code | slug drives DNS |
| `team_members` | team_id, user_id, joined_at | M:N with roles within team |
| `events` | id, slug, name, mode config JSONB, start/end, settings JSONB | mode = jeopardy/ad/ koth/hybrid/range |
| `event_phases` | event_id, name, starts_at, ends_at | hybrid/range scheduling |
| `challenges` | id, event_id, slug, title, category, points, mode, config JSONB | config holds flag rules, service specs |
| `submissions` | id, team_id, challenge_id, flag_hash, result, created_at | unique (team, challenge, flag_hash-prefix) for dedup |
| `scoring_events` | id (bigserial), event_id, team_id, challenge_id, kind, payload JSONB, idempotency_key, seq | append-only ledger; unique idempotency_key |
| `services` | id, challenge_id, team_id (nullable=shared), provider_instance_id, url, status | the provisioned endpoints |
| `hills` | id, event_id, name, current_holder_team_id, since | KOTH state |
| `instances` | id, service_id, provider, provider_ref, state, created/destroyed | mirrors RunnerProvider state |
| `score_snapshots` | event_id, team_id, total, breakdown JSONB, taken_at | durability checkpoints |
| `audit_log` | id, actor, action, entity, entity_id, before/after JSONB, at | admin actions, resets, adjustments |

`scoring_events.payload` JSONB is where the declarative overlay results land (section 7),
keeping the ledger schema-stable while rule outputs vary per mode.

Rejected: **MongoDB/document store** — weaker transactional guarantees for the
submission dedup + event append pair, and the schema is stable enough that flexibility
buys little. **Separate time-series DB for scores** — volume (2000 teams × ~50
challenges × events) fits Postgres comfortably; one less system.

---

## 7. Scoring Engine Design

### 7.1 Hybrid: native engines + declarative overlay

Pure declarative rule systems (e.g. "if X then +Y points") cannot express Attack &
Defense decay or King-of-the-Hill ownership transitions well. Pure hardcoded engines
mean every event's special scoring needs a code change. Hybrid:

- **Native engines** implement a common interface per mode:

```typescript
interface ScoringEngine {
  readonly mode: CompetitionMode;
  onEvent(event: ScoringEvent, ctx: EngineContext): Promise<ScoreDelta[]>;
  // ScoreDelta: { teamId, challengeId|null, delta, reason, tiebreakKey? }
}
```

  Engines: `JeopardyEngine` (solve-once points, first-blood bonus),
  `AttackDefenseEngine` (flag points + vulnerability decay + service uptime scoring),
  `KothEngine` (holding time × rate, capture events), `CyberRangeEngine` (milestone
  checks). Hybrid events (e.g. jeopardy + range) compose engines: the event's mode config
  lists engine names and the deltas are merged.

- **Declarative overlay** runs after native engines and applies JSON-configured rules:

```json
{
  "rules": [
    { "id": "first-blood", "trigger": "challenge.first_solve",
      "condition": { "team.isFirst": true }, "effect": { "addPoints": 50, "tag": "first-blood" } },
    { "id": "late-solve-decay", "trigger": "challenge.solved",
      "condition": { "event.elapsedHours": { ">": 48 } },
      "effect": { "multiplyPoints": 0.75 } }
  ]
}
```

  Overlay rules are evaluated in config order; each emits its own scoring events into
  the same ledger, so overlay effects are auditable and replayable like native ones.

### 7.2 Idempotency, replay, audit

- Every engine consumes events by idempotency key; re-processing the same key is a no-op
  returning the original delta (stored with the event).
- **Replay** = re-fold the event log through engines; used for projection rebuilds and
  for "what would the score be if..." admin simulations (run against a copy of the log).
- Audit: every engine delta records `reason` (rule id or engine name), so any score
  change is explainable to a player asking "why do I have 340 points?".

### 7.3 Tie-breaking

Deterministic, declared in event config, evaluated in order:
1. Fewer total submissions (efficiency).
2. Earliest timestamp on the tied score milestone.
3. Alphabetical team slug (last resort, never expected to fire).

Tie-breaking is computed at projection time from the event log, not stored as a mutable
field, so it stays consistent under replay.

---

## 8. Anti-Cheat and Flag Validation

### 8.1 Flag schemes

| Scheme | Mechanism | Use |
|--------|-----------|-----|
| Static | exact string match | simple jeopardy |
| Regex | pattern match (author-configured, sandboxed regex engine, length-capped) | format-varied flags |
| Dynamic per-team | `flag = HMAC-SHA256(eventSecret, teamId + ":" + challengeSlug)` rendered into the team's instance env or shown per-team | shared-service modes; prevents flag sharing between teams |

Dynamic flags are the default recommendation for any mode with shared infrastructure:
two teams sharing a service cannot trade flags because each team's flag differs.
The validation path computes the expected flag(s) server-side and compares in constant
time.

### 8.2 Submission hygiene

- **Dedup:** unique index on `(team_id, challenge_id, flag_hash)` where flag_hash is
  SHA-256 of the submitted flag — duplicate solves are rejected without scoring events
  (still audit-logged).
- **Rate limiting:** per-team token bucket on the submission endpoint (default
  30/min, per-event configurable); excess returns 429, not a scoring event.
- **Timing analysis:** flag submissions arriving < 60 s after challenge reveal, or
  solve sequences physically impossible given challenge dependencies, are tagged
  `suspect_timing` in the audit log and optionally held for admin review (configurable
  per event: auto-accept vs hold). This catches scripted/brute-force solvers without
  blocking legitimate fast teams.
- **Regex safety:** author regexes run with a length cap and a bounded engine (e.g.
  `re2`-style linear time) to avoid catastrophic backtracking DoS from author config.

---

## 9. Tech Stack Recommendation

| Layer | Pick | Justification | Alternatives considered |
|-------|------|---------------|------------------------|
| Runtime | Node.js 26 LTS (Active LTS from 2026-10-28) | Long support runway (to 2029); native WS performance adequate at our scale; same language as frontend | Bun (too young for long-term prod bet), Deno (smaller ecosystem) |
| Backend framework | **Fastify 5** + TypeScript strict | Fast, low-overhead, first-class schema validation, plugin ecosystem fits the adapter design (providers, engines) | NestJS (heavier abstraction than a small team needs), Express (typing/async ergonomics weaker), Hapi (slower momentum) |
| Validation/typing | Zod (or Valibuz) at every boundary | Parse-don't-validate at API edges; types flow to frontend via shared package | hand-rolled types (drift) |
| ORM | **Drizzle ORM** | SQL-first (matches the relational data model), typed schema, good Postgres/JSONB support, lightweight | Prisma (codegen step, heavier runtime), TypeORM (older, heavier) |
| Database | **PostgreSQL 18** | System of record; JSONB for rules; LISTEN/NOTIFY available as fallback transport | MySQL 8 (weaker JSONB/feature fit), MongoDB (section 6) |
| Cache/hot state | **Redis 8** | Sorted-set leaderboards, pub/sub fan-out, instance routing table, rate-limit counters | Memcached (no pub/sub/sorted sets), in-process only (breaks scaled-out) |
| Frontend | **React 19 + Vite + TypeScript** | Largest ecosystem for dashboards/realtime UIs; TanStack Query for WS-backed server state | SvelteKit, Vue 3 — all viable; React chosen for ecosystem/handover, not superiority |
| Realtime client | native `WebSocket` + small reconnect wrapper | Avoid Socket.IO client weight | Socket.IO (extra runtime, not needed) |
| Reverse proxy / TLS | **Caddy 2** (single-host, automatic wildcard TLS via DNS challenge), **Traefik 3** (scaled-out, Docker/K8s discovery) | Wildcard `*.{eventDomain}` routing is a hard requirement (section 4.3); both do it natively | nginx (manual cert + config for wildcard patterns), HAProxy |
| Containers/orchestration | docker-compose (single host) → Kubernetes or Docker Swarm (scaled-out) | Same image works in both; Traefik provider covers both | bare metal systemd (fine but loses compose story) |
| Monorepo tooling | pnpm workspaces + Turborepo (optional) | shared `packages/types` between backend/frontend keeps event/rule types in one place | separate repos (type drift) |

Language choice rationale (D5): one strongly-typed language across backend, frontend,
and k6 load scripts means the small team context-switches once. Go would be a defensible
backend choice (single binary, great concurrency) but splits the team's language surface
with a TS frontend; Python (FastAPI) is fine but weaker on end-to-end typing. Node 26
LTS + Fastify keeps everything in one typed world with mature realtime support.

---

## 10. Testing Strategy

### 10.1 Unit — property tests for the scoring engine

The scoring engine is the highest-risk component; test it with property-based tests
(fast-check) asserting invariants that must hold for *any* event sequence:

- **Monotonicity under no-decay rules:** score never decreases when only positive
  point events are emitted.
- **Idempotency:** applying the same event twice yields the same total as once.
- **Replay equivalence:** fold(events) == fold(shuffled-but-sequenced(events)) for
  commutative rule sets; for ordered rules, fold is deterministic given seq order.
- **Overlay purity:** declarative rules never mutate the input event, only emit deltas.
- **Tie-break determinism:** equal scores always resolve identically regardless of
  insertion order into the projection.

### 10.2 Integration — API + real dependencies

- Testcontainers (or docker-compose test profile) for Postgres + Redis; exercise the
  full submit → validate → event → aggregate → WS-push path.
- Contract tests for **both** RunnerProviders (section 3): the same suite runs against
  `local` and `docker` providers, asserting create/health/reap/destroy semantics.
- Scoring-engine integration: each mode engine tested with golden event sequences and
  expected leaderboards (fixture-driven, easy for authors to extend).

### 10.3 E2E — browser

- Playwright: team registration → challenge solve → live leaderboard update → admin
  actions (reset, flag adjustment) → audit log visibility. One happy path per mode.
- Run against the `local` provider in CI (fast, no Docker daemon needed in the test
  runner if the provider abstraction holds); against `docker` in nightly.

### 10.4 Load testing — k6 v2, TypeScript scripts

Targets for the stated scale (2000 teams, peak 10k flag submissions over a 10-minute
window ≈ 17 submits/s sustained, burst 5x):

| Metric | Target |
|--------|--------|
| Submission endpoint p95 | < 150 ms |
| End-to-end submit → leaderboard visible | p95 < 2 s |
| WebSocket fan-out delivery | p95 < 1 s after event commit |
| Leaderboard read (2000 teams) | p95 < 300 ms |
| Sustained throughput | 100 submissions/s (10x headroom over peak estimate) |
| Instance churn | 50 creates/min without queue starvation |

k6 scenarios: steady-state (browsing + WS connections held open for 2000 virtual
teams), spike (burst of 500 concurrent submissions), churn (create/reap cycle).
Thresholds above encoded as k6 `thresholds` so CI fails the build on regression.

---

## 11. Single-Host vs Scaled-Out: Same Codebase

The architecture must not fork for scale. Concretely:

- **Stateless app servers:** all state in Postgres/Redis; WS servers are stateless
  subscribers — add nodes freely behind Traefik.
- **Provider swap is config:** `runner.provider=docker|local|firecracker` in event
  settings; no code change.
- **Proxy swap is config:** Caddy file for single host; Traefik for cluster; the
  wildcard-DNS routing contract (section 4.3) is identical.
- **Single-host sizing guidance:** 2000 teams of mostly-shared jeopardy fits a 16 vCPU
  / 64 GB host; per-team-instance events (A&D, range) need the quota math from 4.2 and
  likely 2-4 hosts or a small cluster.

---

## 12. Risks and Open Questions

| Risk / question | Mitigation / next step |
|-----------------|------------------------|
| Redis single point for hot state | Snapshot rebuild path (5.3); consider Redis Sentinel/Cluster only when scaled-out demand is real |
| Wildcard DNS + TLS automation varies by DNS provider | Validate Caddy DNS challenges for the event's actual DNS host early |
| Author-submitted images may be huge/slow | Pre-event image review + pull-through cache; quota on image size |
| Scoring rule overlay expressiveness ceiling | Keep overlay small (conditions/effects above); escalate to a native engine when a rule needs state the overlay can't see |
| Cyber-range topology definition language not yet specified | Flag for the mode-requirements research (parallel workstream) — the data model above assumes a `topology` JSONB field on challenge config |
| k6 targets are estimates until measured | Run baseline load test after the first working submission pipeline, before mode completion |

---

## 13. References to Prior Research

- This document assumes mode semantics from `02-mode-requirements.md` (parallel
  workstream) and market positioning from `01-market-research.md` where cited.
- Version facts verified 2026-12-10: PostgreSQL 18 is the current stable major
  (19.0 shipped 2026-11-19); Node 26 entered Active LTS 2026-10-28; k6 v2.3.0 is the
  current major (k6 2.0 GA May 2026).
