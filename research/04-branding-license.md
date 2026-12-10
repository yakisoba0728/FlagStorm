# 04 — Branding & Licensing Research

Open, independently-built CTF competition platform. Research date: 2026-12-10.
Collision checks via Tavily search (no built-in WebSearch used).

---

## 1. Naming

### Candidate names (16)

| # | Candidate | Meaning / evocation | Collision check | Suitability |
|---|-----------|--------------------|-----------------|-------------|
| 1 | **HexArena** | "Hex" (hexadecimal, computing) + "Arena" (competition ground) — tech + contest in one word | Clean. No direct hits. Nearby but distinct: Hexcore Arena, HexCorp | **Strong.** Short, pronounceable in Korean (헥스아레나), domain-ish, evokes security + competition without being generic "CTF" |
| 2 | **PwnGround** | "Pwn" (hacker slang: to dominate/own a system) + "playground/ground" — playful, hands-on | Clean. No direct hits (PwnArena exists, PwnGround does not) | **Strong.** Memorable, appeals to practitioners; slight risk: "pwn" is jargon, may read informal for corporate buyers |
| 3 | **FlagStorm** | "Flag" (CTF core artifact) + "storm" — energy, momentum, many flags captured | Clean. No hits | **Strong.** Energetic, instantly CTF-related; works for events and platform alike |
| 4 | ZeroFlag | "Zero" (zero-day, zero-to-hero) + flag | Clean (ZeroDays CTF is a distinct Irish company) | OK. A bit generic; "zero" alone doesn't say competition |
| 5 | FlagHaven | A safe place to capture flags | Clean. No hits | Weak for a competition product; sounds like storage/education |
| 6 | FlagRush | Fast-paced flag capturing | Partial: "Flag Rush" is a common generic CTF round name (multiple college events) | OK. No platform collision, but low distinctiveness/trademarkability |
| 7 | Flagpoint | Flag + outpost/checkpoint | Minor: Flagpoint Ltd (UK real estate, unrelated industry) | OK but lukewarm |
| 8 | FlagStorm / FlagGrid split idea | — | FlagGrid collides: geoworldle.com FlagGrid game + Flaglio "FlagGrid" | Rejected |
| 9 | FlagForge | Forging flags/challenges | **Collision**: FlagForge CTF platform exists (flagforgectf.com, Nepal, GPL-3.0, GitHub FlagForgeCTF) | Rejected |
| 10 | VulnArena | Vulnerabilities + arena | **Collision**: vulnarena.com is an active labs/CTF platform with pricing | Rejected |
| 11 | HackArena | Hack + arena | Partial collisions: several university hackathons/events named HackArena (Alicante, IEEE EPI, etc.); no dominant platform | Possible fallback; crowded event-name space |
| 12 | Gatebreaker | Breaking through security gates | **Collision**: gatebreaker npm tool, gatebreaker.io (UK company), USENIX Security'26 "GateBreaker" paper | Rejected |
| 13 | BreachLab / BreachLabs | Breach + lab | **Collision**: BreachLabs Adversarial Labs, breachlab.org wargame platform, BreachLabz (automotive pentest) | Rejected |
| 14 | CipherArena / CypherArena | Ciphers + arena | **Collision**: CipherArena GitHub project (cryptogram game) + OWASP CTF event named "CipherArena" | Rejected |
| 15 | FlagVault | Flags stored in a vault | **Collision**: flagvault.com (feature-flag SaaS) + a Chinese CTF challenge named "FlagVault" (2026 Digital China competition) | Rejected |
| 16 | PwnArena | Pwn + arena | **Collision**: pwnarena.com exists (hands-on cybersecurity practice platform) | Rejected |

### Check against known incumbents
None of the surviving candidates (HexArena, PwnGround, FlagStorm, ZeroFlag, FlagHaven, FlagRush, Flagpoint) collide with CTFd, picoCTF, HackTheBox, TryHackMe, RangeForce, Root-Me, DOMjudge, FBCTF, CTFBuddy, PlankCTF, KSUTC, CTFHub, VulnHub, OverTheWire, Blue Team Labs, CyberDefenders, IMTS, rCTF, GZCTF, RootTheBox, ret2shell, kCTF, Mellivora, or Cyberium Arena (found during search — ThinkCyber's product).

### TOP 3 recommendation

1. **HexArena** (first choice) — compact, brandable, no collisions found; "hex" grounds it in computing, "arena" says competition; easy for both English and Korean audiences (헥스아레나); works as a token/domain (`hexarena.io`, `hexarena.dev` style).
2. **FlagStorm** — most instantly "CTF" of the clean names; energetic and event-friendly ("run your next CTF on FlagStorm"). Slightly more generic than HexArena.
3. **PwnGround** — most distinctive and practitioner-friendly; best if the platform leans gamified/learning. Risk: "pwn" slang may feel less corporate; keep as strong second identity for a sub-brand or the practice mode.

**Single recommendation: HexArena.**

---

## 2. Licensing

Context: open-source competition platform, self-hosted by organizers including commercial entities (companies running internal CTFs).

| License | Patent grant | Contributor friction | Corporate adoption friction | SaaS-resale protection |
|---------|--------------|----------------------|-----------------------------|------------------------|
| MIT | No explicit grant | Lowest | Lowest | None (anyone can close-source a fork) |
| **Apache-2.0** | **Yes (explicit, §3) + patent retaliation clause** | Low | Low — familiar to enterprise legal | Moderate (patent grant deters aggressive forks; no copyleft) |
| GPL-3.0 | Yes (implicit/retaliation) | Medium — copyleft scares some contributors with proprietary deps | Medium — Legal teams flag copyleft; SaaS gap (no network-use copyleft) | Partial (distribution-triggered only) |
| AGPL-3.0 | Yes (implicit/retaliation) | Higher — network copyleft deters casual contributors | Higher — many corporates avoid AGPL in dependency chains | Strong (network use triggers source sharing) |

Evidence from search: 2026 license comparisons consistently rank Apache-2.0 highest for enterprise OSS (explicit patent grant is the key differentiator vs MIT; AGPL carries the highest compliance overhead and lowest commercial NPS). CTFd itself is Apache-2.0; rCTF is Apache-2.0 — the incumbent norm for this exact product category.

### Recommendation: **Apache-2.0**

Rationale:
1. **Explicit patent grant** protects both contributors and self-hosting organizers — valuable when companies (including large ones) adopt and potentially compete with a SaaS built on it.
2. **Zero copyleft friction** maximizes corporate self-hosting adoption — internal CTFs at companies face no legal review pushback.
3. **Matches the category norm** (CTFd, rCTF) — lowers switching cost for organizers migrating from existing platforms.
4. SaaS-resale protection is adequate via the patent grant + trademark strategy (protect the "HexArena" name/trademark separately; that is the real resale protection).
5. If the project later wants stronger SaaS-resale protection, AGPL is the fallback — but it raises adoption friction now, which matters more for a young platform.

---

## 3. Tagline candidates (English)

1. "Where security meets the arena."
2. "Run your CTF. Own the arena."
3. "Compete. Capture. Conquer."
4. "The open stage for cyber competitions."
5. "From first flag to final score — run it all on one platform."

Korean-market note: HexArena is easy to romanize/pronounce (헥스아레나); if targeting Korea, pair the English name with a Korean tagline such as "보안 경쟁의 새로운 무대" (a new stage for security competition). Avoid names requiring Hangul coinage that loses the English spelling.

---

## 4. Branding direction (visual identity)

- **Palette**: deep charcoal/near-black base with electric cyan or neon-green accent (terminal/hacker aesthetic, but polished, not retro-green-on-black cliché).
- **Mood**: energetic competition + technical precision — think esports broadcast meets clean SaaS; confident, not playful-cartoon.
- **Logo direction**: geometric mark combining a hexagon ("hex") with a flag or arrow motif; flat, single-weight strokes that survive at favicon size.
- **Typography**: sharp geometric sans for display (e.g., Space Grotesk / Inter class), monospace accents for scores/flags to reinforce the hacker feel.
- **Dark-mode-first UI** with high-contrast accent states for live scoreboard moments (leaderboard glow, flag-captured flash) — competitions live in dark rooms and on big screens.
---

## Addendum (오케스트레이터 재검증, 2026-12-10)

Tavily 재검증 결과:
- **HexArena**: 충돌 있음 — hexarena.io (브라우저 멀티플레이 전략 게임, 2019~ 활성,
  유료 멤버십). 1차 조사 conclusions 정정.
- **FlagStorm**: 제품급 충돌 없음 — 무관한 YouTube #flagstorm 해시태그, 자그마한
  CS:GO 서버명만 발견.
- **PwnGround**: GitHub bpluta/Pwnground (SWIFTWWDC22 수상 소규모 프로젝트) 1건,
  경미.

**최종 결정: FlagStorm + Apache-2.0** (상세: docs/decisions.md ADR-001).
PwnGround는 훈련 모드 서브브랜드 후보로 유지.
