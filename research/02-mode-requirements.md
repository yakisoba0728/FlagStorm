# CTF Platform — Competition Mode Requirements

Document: `research/02-mode-requirements.md`
Date: 2026-12-10
Status: Draft for architecture review
Sources: real-world formats researched via web (DEF CON CTF finals rules, iCTF,
RuCTF, Maple Bacon A/D primer, CTF7/CtfZone/PicoCTF/HTB platform docs, OWASP
CTF-in-a-Box flag-handling design notes, MDPI psychometric study of CTF scoring).

This document derives functional requirements for each supported competition mode.
Modes are treated as pluggable modules over shared platform primitives (teams,
users, submissions, scoreboards, admin, infrastructure). Mode-specific state lives
behind a mode interface so hybrid events (section 4) can compose them.

Common primitives assumed by every mode:

- Event (time window, timezone, branding, rules text, visibility settings).
- Team / user accounts, join requests, team size limits, late-join policy.
- Submission log (append-only, immutable: who, what, when, result, points delta).
- Scoreboard engine with live updates (poll or push) and tie-break rules.
- Flag normalization pipeline (shared by all modes; see section 1.6).
- Admin actions with audit trail.
- Notification channel (in-app, webhook, email) for mode events.

---

## 1. Jeopardy Mode

### 1.1 Purpose

The default online format: a board of independent, self-contained challenges in
categories (Web, Crypto, Pwn, Reversing, Forensics, OSINT, Stego, Misc). Teams
solve in any order and submit flags for points. Scales to thousands of players,
beginner-friendly, measures breadth of skill. Real-world examples: PicoCTF,
Google CTF, CSAW CTF, DEF CON CTF Qualifier (673 teams in 2026, jeopardy format).

### 1.2 Core mechanics

- **Challenges**: title, description (markdown), category, difficulty label,
  attachment files (downloadable only by signed-in participants), external links,
  author metadata.
- **Flags**: one or more accepted flags per challenge. Static flag vs dynamic
  per-team flag (token substituted into challenge instance, e.g. unique
  credentials or hash derived from team id).
- **Categories**: ordered list per event; challenges belong to exactly one.
  Optional per-category point weight multiplier.
- **Hints**: ordered list per challenge; each hint has text and optional point
  cost. Hints unlock progressively (hint N visible after buying/unlocking
  hints < N, or all available at once — configurable).
- **Solve tracking**: per challenge, per team, one solve record (team, user who
  submitted, timestamp, submission count at solve time, points awarded).
- **First blood / bonuses**: configurable bonus points (and optional badge) for
  the first team to solve each challenge; optional second/third blood tiers
  (see real events: first blood is the most common; some events add a smaller
  second-blood bonus).
- **Unlock gating** (optional per event or per challenge): a challenge unlocks
  when prerequisite challenges are solved (DAG of `unlocked_by` relations), or by
  time waves (challenge released at event minute X), or both.

### 1.3 Scoring model

Static scoring:

```
points(challenge, team) = base_points × category_weight
```

Dynamic scoring (decay with solves), the common modern default
(Swiss Hacking Challenge, CTF7 formula):

```
points = max(floor, base − decay × (solves_before_this_team))
```

- `base`: initial value (may equal across difficulties, or be authored per challenge).
- `decay`: points lost per additional solver (per-challenge or global default).
- `floor`: minimum value a challenge can decay to.
- Value applies retroactively to early solvers on recalculated boards
  (configurable: "recalculate retroactively" vs "points locked at solve time").
  Retroactive recalculation is the differentiator of true dynamic scoring;
  lock-at-solve is simpler and used when organizers want predictability.
- Time-based decay variant (optional): `points = max(floor, base − decay_per_hour × hours_since_release)`.

Bonuses and penalties add on top:

```
final(team) = Σ challenges points(challenge, team)
            + Σ first_blood_bonuses + Σ hint_costs_paid (negative)
            + Σ category_weight_adjustments
```

- Hint cost: subtracted at purchase time; must never make total go below 0
  (configurable: allow negative, or clamp at 0).
- Wrong-submission penalty (optional per event): fixed points deducted per
  incorrect flag, or per-N-errors throttle instead.

### 1.4 State to track

- Challenge: id, name, description, category, difficulty, base/floor/decay values,
  flag(s) + match mode, hints (text, cost, order), attachments, visibility
  (released/hidden), unlock prerequisites, solve count (derived, cached).
- Team-challenge solve: team_id, challenge_id, first_solve flag, solve timestamp,
  points awarded (snapshot), hints purchased (list with costs).
- Submission: every flag attempt (correct or not) with timestamp — needed for
  anti-cheat analytics and rate limiting.
- First-blood holder per challenge (derivable from solve records; cache for UI).
- Per-team totals and per-category subtotals (leaderboard views).

### 1.5 Admin config options

- Event window (start/end, timezone), late-join policy (join anytime with partial
  scoring vs join cutoff); team vs individual play, max team size, join approval.
- Global scoring mode: static / dynamic / hybrid per challenge; first-blood
  on/off, bonus size, badge awards.
- Hint system on/off, default hint cost, refund policy.
- Flag match mode defaults (exact / case-insensitive / regex / dynamic per-team);
  unlock gating on/off; wave schedule (challenge releases).
- Rate limits on submissions and attempt locks (lock challenge after N wrong flags).
- Scoreboard visibility: public / team-only / hide scores until end;
  tie-break policy (fewest submissions, earliest achieve-time, most first bloods).

### 1.6 Flag normalization requirements (shared primitive)

Real-world platform behavior (OWASP CTF-in-a-Box design notes, CTF7 glossary,
MDPI audit of CTFd events):

- Stored form: authored flag and its normalized comparison form stored separately;
  normalization is a single function, never ad-hoc.
- Default normalization: trim whitespace + Unicode NFC + case-insensitive compare.
  Must be stated in published rules and surfaced in the submission UI.
- Per-challenge override: case-sensitive matching (e.g. when flag case matters
  for the puzzle), regex match mode.
- Regex traps to handle: normalization interaction (a regex with `[A-F]` never
  matches a lowercased submission — decide and document whether normalization
  applies before regex), anchor convention (`^...$`), no `}` inside regex body.
- Multiple accepted flags per challenge: comparison is set membership.
- Whitespace policy: trim leading/trailing before compare (state it publicly).
- Prefix policy: optionally require/strip event prefix (e.g. `flag{...}`) —
  configurable per event.
- Dynamic flags: per-team flag values generated from team id + challenge id
  (HMAC or format string with placeholders), validated with same pipeline.

### 1.7 Participant experience

- Board grouped by category showing current point value (live for dynamic
  scoring), solve count, own solve state; flag submit field with instant
  feedback (correct / incorrect / already solved).
- Hint purchase button showing cost; challenge detail page with auth-gated
  attachment downloads.
- Personal dashboard (solved list, points by category, hints spent) and live
  leaderboard with own-rank highlight; late joiners see the full board with all
  challenges scorable from join time.

### 1.8 Edge cases

- Duplicate correct submission: idempotent — no extra points; show "already solved".
- Retroactive recalculation changes scores after solves: recompute leaderboard,
  keep per-solve point snapshots for audit; deleted/hidden challenges keep
  historical scores by default.
- Hint bought but challenge never solved: cost still applied (refund configurable,
  default no refund); rate-limit abuse handled with cooldown after wrong submissions.
- Very large solve counts: cached dynamic values, not recomputed per view;
  display in event timezone, store UTC.

---

## 2. Attack & Defense (A&D) Mode

### 2.1 Purpose

Teams each run an identical set of vulnerable services (their "vulnbox").
Score combines attacking other teams' services (stealing flags) and keeping
their own services alive and functional (defense/uptime). Tests depth under
pressure: exploitation, patching, monitoring, automation. Real-world examples:
DEF CON CTF Finals (52h, ~12 teams), iCTF (weekly, thousands of students),
RuCTFe, Maple Bacon A/D events.

### 2.2 Core mechanics

- **Services**: per-team instances of shared service definitions (e.g. 3 services
  per team: web, crypto, pwn). Each team gets an identical vulnerable baseline.
- **Gameserver / tick loop**: the core engine. Each tick (typically 1–10 min;
  DEF CON uses short ticks, iCTF historically ~5–15 min):
  1. Plant fresh flags in every team's services (flags valid for N ticks only).
  2. Run health checkers against every service (port check, HTTP GET, functional
     probe) — rate each UP / DEGRADED / DOWN.
  3. Accept flag submissions: team submits a flag stolen from another team's
     service; system validates it belongs to the target team and is unexpired.
  4. Score the tick per the configured formula.
- **Attack attribution**: submission-based. A flag is bound to
  (service, team, tick-range) by the gameserver at plant time; a valid submission
  of another team's current flag credits the submitting team. Optional proof
  artifacts (screenshot, exploit script path) attached for organizer review.
- **Defense/patching**: teams modify their own service copies (upload patched
  binary / config / docker image — DEF CON 2018 style: only upload interface, no
  direct shell). Checker validates functionality, not code.
- **Service states per tick**: UP (passes all checks), CORRUPT/DEGRADED
  (partially failing), DOWN (fails). Only UP earns SLA-type points.
- **Restart rules**: teams may restart their services freely; a restart window
  may count as DOWN for that tick (configurable grace period, e.g. first check
  after restart exempt).

### 2.3 Scoring model

Three point streams per service per tick (weights configurable per event):

```
attack_points  = Σ valid stolen flags submitted in tick × attack_weight
defense_points = Σ own services unexploited in tick × defense_weight
                 (DEF CON 2020/21 rule: 1 defense point per service that is
                  unexploited in a tick where another team IS exploited)
sla_points     = Σ ticks own service rated UP × sla_weight
```

Two common composite formulas (CTF7, Maple Bacon primer):

```
additive:  score = Σ ticks Σ services (attack + defense + sla)
weighted:  score = Σ services (attack_points + defense_points) × SLA_ratio
           where SLA_ratio = ticks_service_up / total_ticks
```

The SLA multiplier is what prevents "patch by switching the service off":
a service turned off has SLA ≈ 0, wiping most of its points.

Optional extras observed in real events:

- Stealth/bonus flags worth fractional points (DEF CON: stealth flags 0.5 pt).
- Service retirement when a threshold of flags is stolen (DEF CON 2020:
  challenge retired after 600 flag steals) — prevents runaway scores.
- Normalization/weighting across differing service counts between events.

### 2.4 State to track

- Service definition: id, name, baseline image/config, checker spec
  (port, HTTP path, expected status/body regex, functional probe script).
- Team service instance: team_id, service_id, current deployment (image tag,
  config hash), version history (patch uploads), uptime state per tick.
- Tick record: tick number, timestamp, per-team-per-service check result,
  flags planted (flag value, service, team, valid-until tick).
- Flag submissions: submitter team, target service/team, flag value, validity
  check result, points awarded, attached proof.
- Per-team score components: attack total, defense total, SLA total, composite.
- Checker health log (for dispute resolution and admin debugging).

### 2.5 Admin config options

- Service catalog (services, baseline versions, checker definitions); tick
  interval (1–15 min typical), flag lifetime in ticks.
- Point weights: attack vs defense vs SLA; composite formula choice
  (additive vs SLA-multiplied); check types per service (TCP port, HTTP status,
  content regex, custom probe).
- Downtime handling: grace period after restart before DOWN is scored;
  max consecutive DOWN ticks before auto-alert.
- Attribution rules: submission-only vs proof-required vs organizer-reviewed;
  anti-cheat (rate limits, duplicate-flag rejection, per-service flag validation).
- Score visibility during event (blind mode option — DEF CON hides real-time
  ranks in late stages); manual overrides (adjust points, resolve disputes, pause ticks).

### 2.6 Participant experience

- Team dashboard: list of own services with live status (UP/DOWN), current
  patch version, attack/defense/SLA point breakdown.
- Service access: URLs/ports per service; source/config download; patch upload
  interface (file upload, image push, or git URL — configurable).
- Flag submission form per service, showing flag lifetime countdown.
- Leaderboard: composite score, per-stream breakdown, own rank.
- Tick timeline feed: recent check results, recent successful attacks
  (optional: hide who attacked whom to reduce tilting — config).
- Notifications: service went DOWN, flag about to expire, opponent exploited
  your service.

### 2.7 Edge cases

- Two teams submit the same stolen flag: first valid submission wins
  (timestamp-ordered); later one rejected as duplicate. Team submits own
  service's flag: reject or half-points — configurable.
- Checker flakiness: require K-of-N consecutive passes or retry before marking
  DOWN; log ambiguity for disputes.
- Team never patches and services die: SLA tanks but attack points remain —
  formula must not fully zero them unless configured.
- Gameserver restart mid-event: resume from persisted tick state, replant flags;
  partial ticks at event boundaries score proportionally; late joiners with
  unequal service counts need per-service normalization or per-tick averaging.
- Proof disputes: admin review queue with submission artifacts and checker logs.

---

## 3. King of the Hill (KoTH) Mode

### 3.1 Purpose

One or more shared target machines ("hills"). All teams attack the same targets;
the team holding control scores continuously. Simpler to run than full A/D,
still adversarial and live. Real-world examples: Hack The Box KoTH events,
DEF CON finals KoH components, weekly community KoTH tournaments.

Two real-world variants to support:

- **Ownership-file KoTH** (CTF7 model): first team to compromise the hill writes
  its team name into a designated "king file"; a scoring bot polls the hill
  every N seconds and credits whoever is named. Crown changes hands on rewrite.
- **TTL capture-token KoTH** (platform model): capturing a hill mints a timed
  token/flag (e.g. valid 30–120 min); holding = keeping the token active by
  re-capturing before expiry or defending against rivals.

### 3.2 Core mechanics

- **Hills**: shared target(s) — a service, host, or challenge instance reachable
  by all teams. Each hill has: name, rate (points per unit hold time), capture
  mechanism, check interval.
- **Control determination** (per check):
  - Ownership-file mode: bot reads king file; content = team name → that team holds.
  - Token mode: team submits capture token (planted by platform); token validity
    TTL defines hold window; re-capture renews.
  - Solution-quality mode (DEF CON KoH): teams submit best solutions to a
    rotating challenge; ranked by metric (e.g. performance, correctness) —
    points by rank tier per round (DEF CON: tied-for-1st get 10, 2nd 6, 3rd 3,
    4th 2, 5th 1; round changes force adaptation).
- **Capture events**: append-only log of who held each hill when, with evidence
  (screenshot, king-file content snapshot, token id).
- **Rotation** (optional): hills rotate on a schedule or when a hold-time
  threshold is reached (e.g. hill retires after 60 min continuous hold —
  encourages breadth; DEF CON retires a challenge after 600 flag steals).

### 3.3 Scoring model

Holding-time scoring (CTF7 model):

```
score = Σ hills ( hold_minutes × hill_rate )
```

- `hill_rate` differs per hill (harder hills pay more, e.g. rate 3 vs 2).
- Ties broken by total time held across hills.
- Check interval (30–60 s typical) defines scoring granularity; a hold spanning
  two checks credits both intervals.

Token mode scoring:

```
score = Σ captures ( base_capture_points + holding_minutes × per_minute_rate )
```

- First-capture bonus: extra points to the team that first takes each hill
  (mirrors first blood; configurable).
- Renewal bonus (optional): small points each time a token is re-captured before
  expiry, rewarding active defense.

Solution-quality mode (rank-tier scoring per round):

```
score_per_round = rank_points[rank] × round_weight
```

Composite with other modes is covered in section 4.

### 3.4 State to track

- Hill: id, name, rate, capture mode, check interval, current holder,
  holder-since timestamp, cumulative hold time, capture count, rotation state.
- Capture/hold log: hill_id, team_id, start, end, evidence ref, points credited.
- Tokens (token mode): token value, issuing team, minted-at, expires-at,
  renewal history.
- Rounds (solution-quality mode): round number, challenge spec, per-team
  submission, metric value, rank, points.
- Per-team: hills held (current + historical), total hold time, KoTH points.

### 3.5 Admin config options

- Number of hills, per-hill rate, check interval (30 s / 60 s typical);
  capture mode per hill (ownership-file / token / solution-quality);
  token TTL and renewal rules; first-capture bonus on/off and size.
- Rotation policy: never / hold-time threshold / fixed schedule.
- Fair-play enforcement: destructive actions (wiping others' patches) allowed or
  penalized; king-file unreadable → nobody scores + admin alert.
- Scoring visibility: public leaderboard vs hold-only.

### 3.6 Participant experience

- Hill board: each hill with current holder, holder-since countdown to next
  check, rate, your total hold time on it.
- Capture action: submit token / write ownership marker via provided interface;
  instant confirmation of control + points-per-minute rate.
- Token expiry warnings (in-app + webhook) so teams know to renew or defend.
- Historical timeline per hill: who held it and when (gantt-style view is a
  nice-to-have for spectators).
- Spectator view: live hill states without login (optional).

### 3.7 Edge cases

- Simultaneous captures within one check interval: timestamp-ordered; first
  valid capture wins; log both attempts. Token reuse by another team: tokens
  bound to issuing team; validate team match.
- Holder goes AFK / team dissolves mid-hold: credit hold time until event end
  or auto-release to unheld after grace period.
- King file corrupted by rival (not rewritten with a team name): treat as DOWN,
  nobody scores that interval; alert admin (CTF7 fair-play rule).
- Late joiners: hills already held are capturable; show remaining first-capture
  bonuses on the board. Check interval trade-off: too long → score lag feels
  broken, too short → checker load; default 60 s, configurable per hill.

---

## 4. Hybrid Competitions

### 5.1 Purpose

One event combining modes: Jeopardy qualifiers → A&D or KoTH finals; multi-phase
events; Jeopardy board all event with a live KoTH/A&D round unlocked in final
hours. Real-world examples: DEF CON (jeopardy qualifier → A&D+KoH finals),
RuCTF (jeopardy global qualifier → mixed Jeopardy+A&D final), iCTF (mix mode:
initial jeopardy points + zero-sum A/D confrontation, total decides winner).

### 5.2 Core mechanics

- **Phase/track configuration**: an event is an ordered list of phases; each
  phase binds a mode instance (jeopardy board A, A&D instance B, KoTH C) with
  its own config, time window, and participant set (all teams / top-N qualifier
  results / invited).
- **Phase transitions**: automatic (time-based) or manual (admin triggers next
  phase). Qualifier cutoff: top-N teams by phase score advance (auto-computed,
  admin-confirmed).
- **Cross-mode aggregate scoring**: final score combines phase scores under a
  configurable aggregation:
  - `sum`: total = Σ phase scores (simplest; iCTF mix mode).
  - `weighted`: total = Σ (phase_score × phase_weight) — needed when phases have
    different scales (jeopardy board worth 1000 pts vs A&D worth 500).
  - `carry_forward`: qualifier points carry into the final as a head start,
    possibly normalized/normalized-weighted (DEF CON normalizes KoH points
    against A&D points).
  - `replacement`: final phase score replaces qualifier score (pure finals).
- **Per-phase leaderboards + combined leaderboard**: both views required;
  combined view shows per-phase contribution breakdown.

### 5.3 State to track

- Phase: id, name, mode type, mode config ref, window (absolute or relative to
  event), participant filter, score aggregation inputs.
- Phase results snapshot per team (frozen at phase end; immutable for audit).
- Combined standings with per-phase component columns.
- Transition log: when/why phases advanced (auto vs manual, cutoff values).

### 5.4 Admin config options

- Phase list with per-phase mode config; advance criteria (top-N,
  top-percentage, manual selection, score threshold).
- Aggregation formula choice + weights per phase; carry-forward normalization
  method (raw / min-max / rank-based).
- Visibility: show qualifier scores to finalists? (blind finals option);
  phase overlap allowed? (default no; overlap needed for the "jeopardy board +
  live final-hours round" pattern).

### 5.5 Participant experience

- Event timeline page showing phases, current phase, what's next, criteria.
- "You advanced" notification with rank and cutoff context.
- Phase-specific dashboards rendered by each mode module (no duplication).
- Combined leaderboard with phase breakdown columns.

### 5.6 Edge cases

- Fewer teams than top-N cutoff: all advance. Tie at cutoff boundary:
  deterministic tie-break or admin manual selection.
- Phase fails mid-run: admin can extend window or rescore; phase result
  snapshots make rescoring auditable.
- Teams dropping out between phases: placeholder zero-score rows kept for
  leaderboard integrity; weighted-aggregation ties resolved by documented
  per-event tie-break chain.

---

## 5. Cyber Range Mode

### 6.1 Purpose

Ephemeral, isolated environments per team for hands-on security work outside
flag-scoring: each team gets a provisioned topology (VMs, containers, network
segments) from a template, with quotas and lifecycle management. Real-world
patterns: per-namespace ephemeral environments on shared Kubernetes clusters,
versioned lab templates with health-check validation, snapshot-based rollbacks,
one-click resets (cyberrange.pl model), CRaaS lifecycle automation (schedule,
reserve, deploy, auto-provision, health-check, power down when idle).

### 6.2 Core mechanics

- **Templates**: versioned environment definitions — network topology
  (subnets, VLANs, ACLs), node specs (VM/container flavors, counts), preloaded
  datasets/logs/services, health-check definitions. Template = declarative spec
  (e.g. Terraform/Helm/Compose-backed) stored per event or globally reusable.
- **Provisioning**: on team request (or event start), instantiate template into
  an isolated environment: unique namespace/subnet per team, no cross-team
  routing, dedicated resource quota.
- **Lifecycle ops**: start, stop, reset (rollback to template baseline or
  snapshot), snapshot (save team state), destroy. Auto-stop on idle (configurable
  timeout) and auto-destroy at event end (with optional final-snapshot export).
- **Access**: per-environment endpoints (SSH, RDP, web URLs) surfaced to the
  team; SSO or platform-token auth; traffic shaping / ACLs to contain experiments.
- **Health checks**: template-defined probes validate deployment came up healthy
  before handing to the team; failures auto-retry then alert admin.

### 6.3 Scoring model (when ranges feed scoring)

Cyber range mode is infrastructure-first; scoring is optional and composable:

```
range_score = Σ completed_objective_points + uptime_bonus − resource_overage_penalty
```

- Objectives: template-declared checkable milestones (service reachable, flag
  planted, config correct) — evaluated by the same checker primitives as A&D.
- Uptime bonus: points per hour environment stays healthy within quota.
- Overage penalty: points lost per quota breach event (CPU/RAM/storage/dwell).
- Typically ranges pair with jeopardy or A&D scoring rather than standalone.

### 6.4 State to track

- Template: version, topology spec, node flavors, quota defaults, health checks,
  objective definitions.
- Environment instance: team_id, template+version, status
  (provisioning/running/stopped/destroyed/failed), endpoints, created-at,
  last-activity timestamp, current quota usage.
- Lifecycle events log: start/stop/reset/snapshot/destroy with timestamps and
  actor (team vs admin vs automation).
- Snapshots: name, taken-at, size, associated environment.

### 6.5 Admin config options

- Quotas per team: max nodes, CPU/RAM/storage caps, max concurrent environments,
  max environment lifetime; idle policy (auto-stop after X hours idle,
  auto-destroy after Y days stopped).
- Template versioning: teams pin versions; admin publishes new versions.
- Isolation level: namespace-per-team (shared cluster) vs stronger isolation
  (per-team subnet/VLAN, no route to production internet).
- Cost guardrails (max spend per team/event, alert thresholds);
  reset policy: soft (state kept) vs hard (back to template).

### 6.6 Participant experience

- Range console: list of your environments with status, endpoints, quota usage
  meters, one-click start/stop/reset/snapshot.
- Topology view: visual diagram of the team's network (nodes, segments, links).
- Objective checklist (if scored): objectives with live completion state.
- Notifications: environment ready, health-check failed, idle-shutdown warning,
  quota approaching limit.

### 6.7 Edge cases

- Provisioning failure mid-deploy: auto-rollback to clean state, retry
  (max N attempts), then admin alert with deploy logs.
- Quota breach: throttle or reject new node creation; never silently kill running
  workloads without warning (warn → grace → stop).
- Accidental destroy: soft-delete with retention window (e.g. 24 h) before
  purge; snapshots survive environment destruction.
- Template updated mid-event: running environments keep their version, new
  requests get latest; admin can force-upgrade.
- Noisy neighbor: per-tenant quotas + network policies enforce isolation on
  shared clusters; long-running events use snapshot-and-rebase so bloat doesn't
  degrade provisioning time.

---

## 6. Training / Education Mode

### 7.1 Purpose

Self-paced learning without competition pressure: levels/difficulty tiers,
badges, progress tracking, practice attempts isolated from ranking. Real-world
patterns: PicoCTF (free, beginner→intermediate, progressive), TryHackMe
(guided paths, XP/badges/certificates), HTB (starting point → advanced),
structured learning paths beginner→master with example challenge types per level.

### 7.2 Core mechanics

- **Learning paths**: ordered sequences of challenges/levels grouped by theme
  (e.g. "Web Fundamentals", "Binary Exploitation"); path = curriculum, not a race.
- **Difficulty tiers**: per challenge (Easy/Medium/Hard/Expert) and per path
  (Beginner→Master tiers, e.g. 5-tier model: beginner CLI → advanced web →
  binary exploitation → kernel/cloud → multi-stage APT simulations).
- **Progression rules**: optional prerequisites within a path (must complete
  level N to unlock N+1) or fully open exploration; configurable per path.
- **Badges & XP**: badge criteria (complete path, first solve in category,
  streak of N days, no-hints solve); XP accrues per solve; levels derived from
  XP thresholds.
- **Hints as learning aids**: in training mode hints are cheaper/free and
  encourage reading write-ups; solution reveal after N attempts or explicit
  request (no point penalty).
- **Sandboxed attempts**: practice submissions never touch competition
  leaderboards; per-user attempt history with feedback (correct/incorrect +
  optional explanation).
- **Write-ups**: author-published or community solutions attached to challenges;
  gated reveal (after solve, or after admin-defined delay) to preserve learning.

### 7.3 Scoring model (progress, not rank)

```
xp(user) = Σ challenge_xp × tier_multiplier + badge_xp
level(user) = highest threshold T where xp ≥ T
```

- No decay, no first-blood, no head-to-head ranking by default.
- Optional personal metrics: solve rate, avg attempts per solve, time-to-solve,
  categories covered (radar chart), streak.
- Optional soft leaderboard (weekly class cohorts) — off by default; the
  practice-vs-competition distinction is the point.

### 7.4 State to track

- User progress: per challenge (attempts, solved-at, hints used, time spent),
  per path (completed levels, current position), XP ledger (append-only).
- Badges: definitions (criteria rule) + awards (user, badge, earned-at, evidence).
- Content graph: paths → levels → challenges; tier labels; prerequisite edges.
- Attempt history for analytics (struggle detection: many attempts → suggest hint).

### 7.5 Admin config options

- Path builder: create paths, order challenges, set tiers, prerequisite mode
  (linear / open / DAG); badge designer (completion, count, streak, no-hint,
  speed criteria); XP/tier tuning (multipliers, level thresholds).
- Hint policy in training: free vs discounted vs costless-but-tracked;
  write-up reveal policy (immediate / after-3-attempts / admin-gated).
- Practice isolation: training solves never appear on competition scoreboards;
  separate flag namespace if flags could collide.

### 7.6 Participant experience

- Path view: curriculum map with completed/current/locked levels, progress bar.
- Challenge view identical to jeopardy (shared components) but with training
  affordances: "reveal solution", hint tree, no point pressure indicators.
- Profile: XP, level, badge case, category coverage chart, solve streak.
- Daily/weekly goals (optional): "solve 3 web challenges this week" nudges.

### 7.7 Edge cases

- User skips prerequisites (open mode): allowed; UI shows suggested order but
  doesn't block. Same challenge reused in training and competition: shared
  content entity, separate progress records, shared flag normalization (§1.6).
- Badge criteria change: recompute awards idempotently (retroactive awards OK).
- Streak day boundary must be defined (event vs user timezone — pick one,
  document it); abandoned paths never penalized, progress persists indefinitely.

---

## 7. Custom Competition Types & Declarative Scoring Rules

### 8.1 Purpose

Organizers need event-specific scoring beyond the built-in modes: custom bonus
conditions, multipliers, category weights, time-based effects — without code
changes. Requirement: a declarative scoring-rule engine over shared events.

### 8.2 Rule model (event triggers → point adjustments)

A rule is a declarative tuple:

```
Rule {
  trigger:    event type + filter conditions
  condition:  boolean expression over event/team/challenge state
  effect:     point adjustment (add / multiply / set) + scope
  limits:     optional max applications, per-team/per-day caps
  priority:   ordering when multiple rules fire
}
```

**Trigger catalog (event types the engine must emit):**

- `challenge.solved` (team, challenge, points, timestamp, first_solve bool)
- `challenge.first_blood` (team, challenge)
- `submission.incorrect` (team, challenge, attempt_no)
- `hint.purchased` (team, challenge, hint, cost)
- `hill.captured` / `hill.hold_interval` (team, hill, minutes, rate)
- `service.tick_rated` (team, service, state, tick)
- `flag.stolen` (attacker, victim, service, tick) — A&D
- `phase.started` / `phase.ended` (phase, team, phase_score) — hybrid
- `environment.provisioned` / `objective.completed` — cyber range
- `badge.earned` / `level.up` — training
- `time.threshold` (event minute X reached; cron-like for custom schedules)

**Condition primitives:**

- Comparisons on: points, solve count, time-since-event-start, category,
  difficulty tier, streak length, rank position, hold time, quota usage.
- Boolean composition: AND / OR / NOT, parentheses.
- Aggregate queries: "team's total web-category points", "count of solves in
  last hour", "current leaderboard position".

**Effect primitives:**

- `add_points(value, scope)` — scope: team / team+category / all teams.
- `multiply_points(factor, scope)` — applied at score computation time,
  not stored (multipliers compose multiplicatively; cap total multiplier).
- `set_component(name, value)` — for custom score streams (e.g. a bespoke
  "momentum" component shown on leaderboard).
- `award_badge(badge_id)`, `unlock_challenge(challenge_id)` — non-point effects.

**Worked examples organizers can express declaratively:**

1. "Double points for the first solve in each category":
   trigger `challenge.first_blood`, condition `first_solve == true`,
   effect `multiply_points(2, scope=team+category)`, limit 1 per category.
2. "Speed bonus: 50% of base points if solved within first hour":
   trigger `challenge.solved`, condition `time_since_start ≤ 3600`,
   effect `add_points(0.5 × base, scope=team)`.
3. "Momentum: +10 points per consecutive correct submission streak of 5":
   trigger `submission.incorrect` resets streak; trigger `challenge.solved`
   increments; condition `streak ≥ 5 && streak % 5 == 0`;
   effect `add_points(10, scope=team)`.
4. "Comeback rule for late joiners: joiners' first 3 solves worth 1.5×":
   trigger `challenge.solved`, condition `team.joined_after_wave_1 &&
   team.solves_since_join ≤ 3`, effect `multiply_points(1.5)`.
5. "Category balance bonus: +100 if team has solved ≥ 2 in every category":
   trigger `challenge.solved`, condition `∀ categories: solves ≥ 2`
   (aggregate query), effect `add_points(100)`, limit once per team.

### 8.3 Scoring pipeline requirements

- Rules evaluated in priority order at the moment the trigger event fires;
  effects recorded as immutable score-ledger entries (event → rule → delta),
  so any leaderboard can be rebuilt from the ledger (audit + dispute resolution).
- Multiplicative effects applied as a final pass over the additive ledger,
  with a configurable composition cap (e.g. total multiplier ≤ 5×).
- Rules are versioned per event: editing a rule affects future triggers only
  unless admin explicitly re-runs the ledger (recompute-with-new-rules action,
  previewed before applying).
- Every rule fires are logged with evaluated condition values (debuggability:
  "why did team X get +50?" must be answerable from the ledger).
- Sandbox/dry-run mode: admin applies a candidate rule set to historical
  submissions and previews resulting leaderboard before going live.

### 8.4 State to track

- Rule definitions (versioned, per event or global library with event overrides).
- Score ledger: append-only entries (timestamp, team, trigger event ref, rule
  ref, delta or multiplier, resulting component value).
- Computed components per team per scoring stream (cache, rebuildable).
- Rule fire log with condition evaluation trace.

### 8.5 Admin config options

- Rule library: create/edit/test rules; enable per event; priority and cap
  settings; multiplier composition cap.
- Ledger recompute policy (manual trigger, preview required); custom score
  stream names for leaderboards (e.g. "Momentum" column).
- Export: ledger + rules as CSV/JSON for post-event analysis.

### 8.6 Participant experience

- Score breakdown view: per-team ledger visible (points with reason strings:
  "+50 solve: Web-3", "×2 first-blood multiplier applied").
- Rules page (optional): published scoring rules in human-readable form, so
  participants can strategize against declared mechanics.
- Transparency requirement: any point change visible to the affected team with
  the triggering reason within one scoreboard refresh cycle.

### 8.7 Edge cases

- Recursive rule firing (effect emits an event that re-triggers rules):
  depth limit + cycle detection; effects do not re-fire triggers by default.
- Conflicting rules (two rules set the same component): priority wins, log both;
  rule referencing a deleted entity goes dormant, flagged in admin rule-health view.
- Ledger growth: compaction/archival for long events (keep raw entries,
  pre-aggregate per team per stream); event pause freezes the evaluation clock
  (needed for proctored/multi-day events).

---

## 8. Cross-cutting requirements

1. **Mode interface**: every mode implements a common interface —
   `init(config)`, `handle_event(event)`, `score_snapshot(team)`,
   `leaderboard()`, `admin_actions()` — so hybrid events compose modes
   without mode-specific knowledge in the scoreboard.
2. **Shared flag pipeline** (section 1.6) used by jeopardy, A&D flag
   submissions, KoTH tokens, and range objectives alike.
3. **Immutable ledger** as the single source of truth for all scoring;
   leaderboards are projections, never the storage.
4. **Late-join semantics** defined per mode (jeopardy: full board from join;
   A&D: join at any tick, flags planted immediately; KoTH: contestable hills;
   range: provision on demand; training: open anytime).
5. **Auditability**: every point delta traceable to a trigger + rule/mechanic;
   admin overrides logged with actor and reason.
6. **Time handling**: all timestamps UTC stored; display in event timezone;
   tick/interval clocks survive platform restarts (persisted scheduler state).
7. **Scale targets** (from real events): jeopardy — thousands of teams,
   thousands of submissions/hour; A&D — ~12–100 teams, tick-driven load;
   KoTH — check-interval load proportional to hills × teams; range — dozens of
   concurrent ephemeral environments.

---

## Appendix A: Real-world format reference table

| Event / platform | Format highlights |
|---|---|
| DEF CON CTF Qualifier | Jeopardy, 673 teams (2026), top teams → finals |
| DEF CON CTF Finals | 52 h, A/D + KoH + LiveCTF hybrid; attack/defense/KoH three-part score; stealth flags 0.5 pt; defense = 1 pt per unexploited service per tick where others exploited; KoH rank tiers 10/6/3/2/1; challenge retired at 600 flag steals; possible blind mode late |
| iCTF | Mix mode: jeopardy initial points + A/D zero-sum confrontation, total wins; weekly, huge scale |
| RuCTF | Jeopardy global qualifier → mixed Jeopardy+A/D final |
| Maple Bacon A/D | Three point streams: attack, defense, SLA; per-tick scoring |
| CTF7 A/D model | Checker rates UP/MUMBLE/CORRUPT/DOWN per tick; SLA-multiplied composite; example: +10 SLA, 6 captures ×5, 2 losses ×5 → +30 net for a service-tick |
| CTF7 KoTH model | King-file ownership polled every 30–60 s; score = Σ minutes held × hill rate; ties by total hold time; fair-play rules + alerts |
| Swiss Hacking Challenge | Dynamic jeopardy: equal start values, decay per solve, value retroactive to early solvers |
| OWASP CTF-in-a-Box | Flag normalization design: stored authored vs normalized form; case-sensitive override; multi-flag lists; regex traps documented |
| MDPI CTFd audit | Most national events use case-insensitive matching (20–21 of 22 records); no whitespace/prefix normalization configured — platforms should default trim+case-insensitive and publish the rule |
| PicoCTF / TryHackMe / HTB | Training model: free tiers, progressive difficulty, XP/badges/paths, self-paced, write-ups |
| cyberrange.pl | Range model: versioned templates, health-check validated provisioning, VLAN isolation, snapshot rollbacks, one-click resets, per-tenant quotas |
| CRaaS (RDP21) | Range lifecycle: schedule/reserve/deploy, auto-provision, health checks, power-down idle resources |