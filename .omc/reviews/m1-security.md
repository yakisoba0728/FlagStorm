# M1 Security Review — FlagStorm

**Reviewer:** Security Reviewer (independent, read-only)
**Date:** 2026-12-10
**Scope:** server/src (api, engines, ledger, providers, realtime, workers, db, config), web/src, shared/src, deploy/
**References:** docs/02-spec.md NFR-3/NFR-6, docs/01-charter.md §6.6, docs/decisions.md ADR-004

## VERDICT: APPROVE_WITH_CHANGES

2 HIGH, 4 MEDIUM, 7 LOW. No CRITICAL. Core security design is sound (argon2id, HMAC
signed sessions with timing-safe compare, DB-enforced scoring idempotency, parameterized
queries, Zod on all route bodies, React-only rendering with no dangerouslySetInnerHTML).
The two HIGH findings are both authorization/information-disclosure gaps that break
CTF-platform-specific guarantees (flag secrecy, per-team write authority).

---

## HIGH

### H1. Static flag values leak to all players via the challenge API
- **Location:** `server/src/api/challenges.ts` (GET /events/:slug/challenges, GET .../challenges/:challengeSlug → `mapChallenge`), `server/src/api/mappers.ts:75-92` (`mapChallenge` passes `config` through unchanged), `shared/src/types.ts` (`ChallengeConfig.flag: FlagConfig` with `value` for static flags).
- **Exploit:** Any registered player calls `GET /api/events/{slug}/challenges` and reads `config.flag.value` (static flag), `config.flag.pattern` (regex flag), and `config.flag.dynamicSecretRef` directly from the response — no solving required. The shared `Challenge` DTO has no player/author split, so every consumer of the API sees the same payload.
- **Blast radius:** Defeats the core CTF contract (flag secrecy) for every static/regex challenge; `dynamicSecretRef` leaks internal secret naming.
- **Fix:** Add a player-facing projection that strips sensitive config fields for non-writer roles:
```ts
// mappers.ts
export function mapChallengeForPlayer(row: ChallengeRow, isWriter: boolean): Challenge {
  const base = mapChallenge(row);
  if (isWriter) return base;
  return {
    ...base,
    config: {
      ...base.config,
      flag: { type: base.config.flag.type }, // drop value/pattern/dynamicSecretRef
      hints: base.config.hints.map(({ id, cost }) => ({ id, cost })), // hide text until revealed
    },
  };
}
```
Apply in both GET challenge routes based on `assertEventWriter`-equivalent role check
(organizer/admin/creator vs player).

### H2. WS submit path lacks team-membership authorization (client-chosen teamId)
- **Location:** `server/src/index.ts:134-153` — WS `onSubmit` resolves the team from `auth.teamId ?? submission.meta?.teamId` and only checks the team *exists in the event*, never that the submitting user is a member. Compare REST path: `server/src/api/submissions.ts:346` enforces `findUserTeamsInEvent`.
- **Exploit:** Stream A's session token (`signToken` in `api/auth.ts`) contains only `sub/role/iat/exp` — no `teamId` claim. So on the WS path, team identity falls through to the client-controlled `meta.teamId`. Any authenticated player can submit flags, hint-affecting payloads, or wrong answers attributed to *any* team in the event: skewing a rival's score, burning another team's rate-limit budget, or polluting the ledger with submissions the team never made.
- **Blast radius:** Scoring integrity (ADR-004's central concern) across all teams in an event; audit-log attribution becomes unreliable.
- **Fix:** Resolve membership server-side in the WS handler, mirroring REST:
```ts
// index.ts onSubmit — replace meta.teamId fallback with membership lookup
const memberships = await findUserTeamsInEvent(db, auth.userId, event.id);
if (memberships.length === 0) {
  return { ok: false, error: { code: 'forbidden', message: 'user is not a member of any team in this event' } };
}
const team = memberships[0].team; // or honor meta.teamId only if it is among memberships
```
Longer term: add a `teamId` claim to session tokens minted at team join, and verify the claim against `team_members` server-side.

---

## MEDIUM

### M1. Member emails (PII) exposed to every authenticated user
- **Location:** `server/src/api/teams.ts` (GET /events/:slug/teams/:teamId/members returns `user.email` for all members), `server/src/api/events.ts` (GET /events/:slug/export includes member emails).
- **Exploit:** Any logged-in player enumerates all teams' member emails in an event. For events with real participants (corporate/internal CTFs), this is a PII disclosure beyond what participants expect.
- **Fix:** Return `displayName` only for non-organizer viewers; include `email` only for the viewer's own team or users with organizer/admin role. Apply the same split in the export endpoint (or gate export to writers).

### M2. WS auth: cookie-name mismatch + token in query string
- **Location:** `server/src/realtime/ws.ts:167-189` (`extractToken` reads cookie named `token`), vs `server/src/api/auth.ts:26` (`SESSION_COOKIE = 'flagstorm_session'`); `web/src/hooks/useEventSocket.ts:24-30` builds the WS URL without any token.
- **Failure scenario:** (a) The web client never sends `?token=` and the server looks for a cookie named `token` that no component sets — every WS handshake from the app gets 401, so the realtime path is effectively dead from the UI (functional + security-relevant integration gap). (b) When a token *is* passed via `?token=`, it lands in pino access logs and proxy logs (Caddy) — violating NFR-6's "시크릿 로그 노출 금지".
- **Fix:** Read the `flagstorm_session` cookie in `extractToken`; keep query-token support only for non-browser clients and redact it in logs (or move to a `Sec-WebSocket-Protocol`/header token). Update `useEventSocket` to rely on cookie auth (same-origin WSS sends cookies automatically).

### M3. Dependency vulnerabilities (npm audit: 11 — 2 critical, 3 high, 6 moderate)
- **Location:** root `package-lock.json` (run: `npm audit`).
- **Findings:**
  - `tinypool <=2.1.1` (critical, via vitest — dev-only): prototype-pollution → RCE gadgets in worker options. Impact limited to the test environment; fix with `npm audit fix` when convenient (vitest major bump).
  - `zod <4.6.6` (high, **runtime** dep for server+shared): memory exhaustion on oversized constrained collections (GHSA-mrhx-c7xc-m3w5). Amplified here because several schemas accept unbounded arrays: `modes`, `bundle.files`, `service.ports`, `scoringRules`, rule `conditions`/`effects` (`api/events.ts:122-139,141-151`, `api/challenges.ts` bundleSchema). An authenticated user can POST huge arrays and exhaust server memory during a live event (DoS).
  - `vite`/`esbuild` chain (moderate, dev-only): dev-server issues, not shipped.
- **Fix:** Upgrade zod to >=4.6.6 (v4 migration is mostly mechanical for the schemas used here) or, as an immediate mitigation, add `.max()` caps: `modes: z.array(...).max(6)`, `files: z.array(...).max(100)`, `ports: z.array(...).max(20)`, `scoringRules: z.array(...).max(100)`, `conditions/effects: z.array(...).max(50)`. Bump vitest/tinypool in the same pass.

### M4. Web static server missing security headers
- **Location:** `deploy/nginx.conf` (sets X-Content-Type-Options, X-Frame-Options, Referrer-Policy only), `deploy/Dockerfile.web` (final stage has no `USER` directive — nginx master runs as root).
- **Issue:** The API sets CSP/HSTS/Permissions-Policy (`server/src/app.ts:142-150`), but the HTML/JS the browser actually renders is served by nginx with no `Content-Security-Policy`, no HSTS, no `Permissions-Policy`. Defense-in-depth against XSS (React escapes by default, but CSP is the required backstop per NFR-6).
- **Fix:** In nginx.conf add:
```nginx
add_header Content-Security-Policy "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' wss: ws:" always;
add_header Strict-Transport-Security "max-age=63078400; includeSubDomains" always;
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;
```
(Adjust `style-src`/`connect-src` to what the app needs; Vite bundles may inline styles.) Optionally add `USER nginx` semantics via an unprivileged nginx image.

---

## LOW

### L1. Login timing side-channel (user enumeration)
`server/src/api/auth.ts:247-254` — `argon2.verify` is skipped entirely when the user row is missing, so response time reveals whether an email is registered. Fix: verify against a dummy hash when `row === undefined`. (Register's 409 "Email already registered" is a deliberate, acceptable enumeration vector.)

### L2. No token revocation on logout
`POST /auth/logout` only clears the cookie (`api/auth.ts:262-265`); the stateless 7-day HMAC token stays valid until `exp`. Acceptable for M1 — document it; for M2 consider short-lived access tokens + refresh, or a Redis denylist keyed by token hash.

### L3. Weak brute-force protection on /auth/login
Only the global 300 req/min/IP rate limit (`app.ts:138`) guards login. Add an auth-specific limit (e.g., 10/min/IP on `/api/auth/login` + `/api/auth/register`) via @fastify/rate-limit route options.

### L4. Challenge list does not filter by status
`GET /events/:slug/challenges` returns draft/hidden/archived challenges to players (`api/challenges.ts` list route — no `where eq(challenges.status, 'published')`). Players see unreleased content. Fix: filter to `published` (plus the viewer's own drafts when the viewer is a writer).

### L5. WS 'admin' channel not role-gated
`server/src/realtime/ws.ts:116` accepts kind `admin` for any authenticated connection; the admin channel forwards announcement + instance messages, which can leak internal instance endpoints/ports. Fix: require `role in {organizer, admin}` for the admin channel kind, or rename/document it as public ops info.

### L6. Container isolation gaps vs NFR-3
`server/src/providers/docker.ts:329-335` sets CapDrop ALL, Privileged false, ReadonlyRootfs, Memory/MemorySwap — good. Missing: explicit non-root `User`, `PidsLimit`, and any network isolation (containers land on the default bridge; the spec's "별도 네트워크" is deferred to the deploy layer but `deploy/docker-compose.yml` defines no per-team/per-event networks). `LocalProvider` (`providers/local.ts:152-155`) passes the full `process.env` to spawned children — fine for dev, note for docs. Disk quota is documented as unenforced (acceptable, documented).

### L7. Residual ReDoS risk behind the guard
`server/src/engines/jeopardy.ts:56,304-331` — the heuristic guard (≤200-char patterns, nested-quantifier and ambiguous-alternation rejection) plus the 5000-char payload cap (`api/submissions.ts:43`) make classic `(a+)+`-style blowups unlikely, but the guard is heuristic by design. Acceptable for M1; if a pathological pattern slips through, consider wrapping regex tests in a worker with a timeout at M2.

---

## Verified-good (evidence)

- **AuthN:** argon2id hashing (`api/auth.ts:211-213`, asserted in `test/auth.test.ts:110`); HMAC-SHA256 signed tokens with `exp`, timing-safe signature compare (`api/auth.ts:61,74-81`); cookie flags httpOnly + sameSite=lax + secure-in-production (`api/auth.ts:184-192`).
- **AuthZ:** every route has `requireAuth`; writes gated by `assertEventWriter` (organizer/admin/creator); IDOR check on single-challenge GET (`row.eventId !== event.id`); challenge/team lookups scoped by event.
- **Injection:** all queries via drizzle parameterized builders; raw `sql` fragments interpolate drizzle placeholders (`api/submissions.ts:75`, `api/challenges.ts` solveCount subquery); no string-concatenated SQL found.
- **XSS:** no `dangerouslySetInnerHTML`/`innerHTML`/`eval`/`new Function` anywhere in web/src or server/src (grep-verified); `MarkdownLite.tsx` renders React elements only.
- **Scoring integrity (ADR-004):** ledger is append-only with DB-enforced `scoring_events_idem_uid` unique index on `idempotencyKey` (`db/schema.ts:268`); `ON CONFLICT DO NOTHING` + post-insert fetch guarantees one-row-per-key (`ledger/store.ts:112-156`); partial unique index enforces one correct flag submission per (team, challenge) at DB level (`db/schema.ts:241-243`); engine drafts use deterministic keys (`flag:{teamId}:{challengeId}`, `fb:{challengeId}`, `sb:{challengeId}`, `hint:...`) so double-submits cannot double-score; hint cost forced negative via `-Math.abs(cost)` (`api/submissions.ts:431`).
- **Secrets:** no hardcoded secrets (grep-verified); secrets via env with compose `:?` required assertions (`deploy/docker-compose.yml`); `.env`/`.env.*` gitignored; webhook secret encryption policy documented in schema (`db/schema.ts:412-418`, implementation deferred to a later milestone — ensure AES-GCM + never-plaintext-in-responses when built).
- **CSRF:** cookie auth with sameSite=lax blocks cross-site POST cookie attachment; CORS restricted to an allowlist with credentials (`app.ts:132-135`). No CSRF token needed at M1 given SameSite=Lax; revisit if sameSite is relaxed.
- **Resource limits on WS:** maxPayload 64KB, per-connection message cap (120/min), per-message channel cap (20), per-connection channel cap (50), heartbeat termination (`realtime/ws.ts:104-111,487-499`); global HTTP rate limit 300/min (`app.ts:138`); per-team submission limit via Redis INCR+EXPIRE on both REST and WS paths.
- **Deploy:** `USER node` in Dockerfile.server runtime stage; healthchecks on both images; secrets injected via compose env, not baked into images; postgres/redis not published to host ports.

## OWASP Top 10 coverage

| # | Risk | Handled? | Evidence |
|---|------|----------|----------|
| A01 | Broken Access Control | Partial | requireAuth on all routes; assertEventWriter on writes; gaps: H2 (WS membership), M1 (PII), L4/L5 |
| A02 | Cryptographic Failures | Yes | argon2id, HMAC-SHA256 + timingSafeEqual, env-var secrets, secure cookie in prod |
| A03 | Injection | Yes | drizzle parameterized queries; Zod on all bodies; ReDoS guard; no innerHTML/eval |
| A04 | Insecure Design | Partial | Gap: H1 (no player/author DTO split — flag values in shared DTO) |
| A05 | Security Misconfiguration | Partial | API headers good; gap: M4 (nginx web headers), L6 (container User/network) |
| A06 | Vulnerable Components | No | Gap: M3 — zod high (runtime), tinypool critical (dev); fix via audit |
| A07 | Auth Failures | Yes (minor gaps) | argon2id, signed+expiring tokens, httpOnly/lax/secure cookies; L1/L2/L3 |
| A08 | Integrity Failures | Yes | append-only ledger, DB-enforced idempotency keys, deterministic event keys; webhook encryption pending (documented) |
| A09 | Logging Failures | Partial | audit_log table + structured pino logs; gap: M2 (token in query → logs) |
| A10 | SSRF | Yes (low risk) | health probes target provider-assigned endpoints only; no user-controlled outbound URLs in M1; webhooks (later milestone) need URL allowlist + private-IP blocking |

## Security Checklist
- [x] No hardcoded secrets
- [x] All route inputs validated (Zod) — unbounded-array caps recommended (M3)
- [x] Injection prevention verified (parameterized queries, no raw SQL concat)
- [ ] Authentication/authorization fully verified — H2 (WS membership) open
- [ ] Dependencies audited — M3 open (zod/tinypool)
- [ ] Flag secrecy — H1 open
