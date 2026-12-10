# CTF Platform Market Research — Competitor Analysis & Gap Analysis

> Research date: 2026-12-10. Sources: Tavily web search/extract + GitHub repository metadata.
> Fact vs. inference: statements marked **[confirmed]** have a cited source; **[inference]** are
> analyst judgments derived from the cited facts. URLs are listed inline and in the Source List.

---

## 1. Executive Summary

The CTF platform market splits into three tiers:

1. **Open-source competition frameworks** (CTFd, rCTF v2, GZCTF, RootTheBox, FBCTF-archived,
   FAUST ctf-gameserver, kCTF as infrastructure). CTFd is the de facto standard (~6.9k stars,
   Apache-2.0) but is Jeopardy-centric; other modes require plugins or external engines.
2. **Training/education SaaS** (TryHackMe, HackTheBox/Academy, Root-Me, CTFHub, VulnHub,
   RangeForce). These are practice platforms, not competition-hosting software; organizers cannot
   rebrand or self-host them.
3. **Commercial hosted event products** (CTFd.io managed tiers, CTF7, Athena, HTB CTF events,
   MetaCTF/SkillBit, CyberTalents). They remove ops burden but lock organizers into vendor
   content and pricing.

**The single biggest structural gap**: no mainstream open-source platform natively supports
Attack-Defense and King of the Hill gameplay with first-class scoring, instance management, and
organizer tooling. Jeopardy is solved; A&D and KotH are mostly bolted-on or absent.

**Second biggest gap**: per-team ephemeral challenge instances. CTFd's OSS core does not launch
per-player instances (community plugin `ctfd-whale` fills this); rCTF v2 and GZCTF treat it as a
core feature but with limited backends.

**Third gap**: scoring customization. Most platforms offer fixed points or one dynamic-decay
formula; organizers who want custom curves, penalties, or mode-specific scoring write plugins.

---

## 2. Platform Profiles

### 2.1 CTFd (the incumbent)

- **What it is**: Open-source CTF framework "focused on ease of use and customizability"
  **[confirmed]** — https://github.com/ctfd/ctfd
- **Core features** **[confirmed]** (README): challenges/categories/hints/flags from admin UI;
  dynamic scoring challenges; unlockable challenges; challenge plugin architecture; static &
  regex flags; custom flag plugins; unlockable hints; file uploads to server or S3-compatible
  backend; attempt limits & hidden challenges; bruteforce protection; individual & team
  competitions; scoreboard with automatic tie resolution; hide scores from public; freeze scores
  at a specific time; scoregraphs (top 10 teams + progress graphs); Markdown CMS; SMTP/Mailgun
  email; automatic competition start/end; team management/hiding/banning; plugin & theme
  interfaces; CTF data import/export for archival.
- **Competition modes**: Jeopardy natively. Individual and team play. King of the Hill and other
  game types exist **only in CTFd Enterprise** ("Starting with King of the Hill type challenges,
  CTFd Enterprise supports additional game types beyond the traditional Jeopardy CTF")
  **[confirmed]** — https://blog.ctfd.io/ctfd-enterprise. Enterprise is "Contact us" pricing
  **[confirmed]** — https://ctf7.com/compare/best-ctf-platforms.
- **Architecture/tech stack**: Python + Flask + MySQL (or SQLite) **[confirmed]** —
  http://www.jaist.ac.jp/~razvan/publications/usability_evaluation_ctf.pdf (JAIST usability
  study); Docker Compose deployment per official docs **[confirmed]** — https://ctfd.io.
  ~6.9k GitHub stars, Apache-2.0 **[confirmed]** — https://ctf7.com/compare/open-source-ctf-platforms.
  Active development (release October 2026) **[confirmed]** — https://ctf-hub.io/blog/best-ctf-hosting-platforms.
- **Known limitations**:
  - OSS core does **not** launch per-player/per-team challenge instances; self-hosters use
    community plugins such as `ctfd-whale`; automatic container deployment is limited to hosted
    and Enterprise tiers **[confirmed]** — https://ctf-hub.io/blog/best-ctf-hosting-platforms.
  - Hosted plans meter container servers: 5 (Basic), 10 (Plus), 30 (Professional); per-account
    "Application Target" instances are Enterprise-only and described in CTFd's docs as
    "heavily beta" **[confirmed]** — https://ctf7.com/compare/ctfd-alternative.
  - Scoring is limited to standard CTF models; advanced scoring requires custom plugins
    **[confirmed]** — https://www.pistack.xyz/posts/2026-04-29-ctfd-vs-rootthebox-vs-rctf-self-hosted-ctf-platform-guide-2026.
  - "Supports only Jeopardy-style competitions" and "not suitable for large-scale competition"
    (third-party assessment) **[confirmed as cited claim]** — https://cybertalents.com/blog/top-platforms-to-run-your-ctf.
  - Theme development workflow pain: webpack config described as "nearly impossible to
    understand... a tangled mess"; migrated to Vite in v3.5.0 **[confirmed]** —
    https://blog.ctfd.io/ctfd-v3-5-0.
  - SSO and LMS integrations "not documented for the open-source core" **[confirmed]** —
    https://ctf-hub.io/blog/best-ctf-hosting-platforms.
  - Scaling under load is a documented organizer concern: peak traffic, concurrent lab starts,
    monitoring **[confirmed as cited claim]** —
    https://www.simulationslabs.com/blogs/Why_Are_Universities_and_Organizations_Moving_Away_from_CTFd
    and https://dev.to/simulationslabs/why-are-universities-and-organizations-moving-away-from-ctfd-5dhb.
  - A 3,000-player CTF running CTFd on App Engine still required custom K8s work for challenges;
    organizers forecast 3,000–5,000 players and built for 10k–100k **[confirmed]** —
    https://medium.com/@sam.calamos/how-to-run-a-ctf-that-survives-the-first-5-minutes-fded87d26d53.
  - Challenges are not provided; organizers must author their own **[confirmed as cited claim]** —
    https://cybertalents.com/blog/top-platforms-to-run-your-ctf.
- **License/openness**: Apache-2.0, self-host free; managed hosting CTFd.io (Basic $50, Plus
  $100, Professional $300/month billed annually; 80% education and 50% non-profit discounts)
  **[confirmed]** — https://ctf7.com/compare/best-ctf-platforms.
- **Scale characteristics**: Used by most CTFs per practitioner accounts **[confirmed as cited
  claim]** — https://www.youtube.com/watch?v=me4taJZApn0 ("How to CTF Infra"). Proven at
  hundreds-to-thousands of participants with custom infra work; not proven as a turnkey
  large-scale solution.

### 2.2 DOMjudge

- **What it is**: Programming-contest judging system (ICPC standard), not CTF-specific
  **[confirmed]** — https://www.domjudge.org/docs/manual/main/overview.html.
- **Core features** **[confirmed]** (docs overview): automatic judging with distributed
  (scalable) judge hosts; web interface for teams/jury/public; modular language/compiler and
  validator plug-ins; detailed jury information (submissions, judgings, diffs) with rejudge,
  clarifications, resubmit; security-minded design; ICPC (binary) and IOI (partial) scoring
  models; Kattis-format problem import/export; shadow mode; balloon/print delivery for on-site
  events **[confirmed]** — https://www.opensource-hub.com/en/project/domjudge and
  https://www.pistack.xyz/posts/2026-06-15-self-hosted-competitive-programming-platforms-domjudge-cms-dmoj.
- **Architecture**: domserver (Symfony PHP web app) + separate judgehost daemons; MariaDB/MySQL;
  optional Redis-based submission queue; Varnish cache + read-only MySQL slave for public
  scoreboard; memcached for query/session caching; cgroups sandboxing per submission
  **[confirmed]** — https://docs.klutch.sh/guides/open-source-software/domjudge and
  https://www.domjudge.org/docs/amrita-domjudge.pdf.
- **Scale characteristics** **[confirmed]**: "judgehosts scale out trivially and without arbitrary
  limit — a fundamental design decision"; rule of thumb one judgehost per 20 teams
  (https://www.domjudge.org/docs/manual/main/overview.html). Documented deployment (Amrita,
  ICPC-scale): ~25 judgehosts, multiple read/write webservers, public scoreboard isolated behind
  Varnish (https://www.domjudge.org/docs/amrita-domjudge.pdf).
- **Known limitations**:
  - Judgehost requires Linux cgroup support (memory/swap accounting); some virtualized
    environments (e.g., WSL1) don't work **[confirmed]** — docs overview.
  - Not a double-click app; requires Linux server + web server + database; learning curve;
    stable release tarball recommended over git clone; default validator is Kattis-derived and
    custom validators need extra configuration **[confirmed]** —
    https://www.opensource-hub.com/en/project/domjudge.
  - Not CTF-native: flag-based, service-based, and creative challenge types fit awkwardly;
    scoring model is contest-judging oriented (ICPC/IOI), not CTF-oriented **[inference from
    feature list]**.
- **License/openness**: Open source (used commercially by universities worldwide)
  **[confirmed]** — https://hysenlabs.com/projects/domjudge-domjudge.
- **Relevance to a new CTF platform**: DOMjudge's judgehost isolation model and distributed
  judging architecture are a strong reference pattern for running untrusted participant code;
  its weakness (single contest-mode assumption) is exactly what a multi-mode CTF platform should
  generalize.

### 2.3 FBCTF (Facebook CTF)

- **What it is**: Facebook's open-source CTF platform, released May 2016
  **[confirmed]** — https://www.securityweek.com/facebook-open-sources-ctf-platform.
- **Core features**: Hosts **Jeopardy and "King of the Hill" style** CTF competitions; from
  2 participants up to several hundred/thousand; admin-page challenge entry; team registration
  **[confirmed]** — https://github.com/facebookarchive/fbctf and
  https://github.com/facebookarchive/fbctf/wiki/FAQ. Nice world-map interface for KotH
  **[confirmed as cited claim]** — https://cybertalents.com/blog/top-platforms-to-run-your-ctf.
- **Architecture**: Hack (HHVM) language; officially supported system was 64-bit Ubuntu 14.04
  only; development vs. production install modes; provision script
  **[confirmed]** — https://github.com/PhilippBehmer/fbctf-branded (fork of facebookarchive) and
  https://github.com/FrenchBen/docker-fbctf.
- **Known limitations**:
  - **Archived/unmaintained**: repo lives under `facebookarchive`; one practitioner notes "that
    project got archived in 2018" **[confirmed]** — https://www.youtube.com/watch?v=me4taJZApn0.
  - License: released under a Creative Commons license for **non-commercial** educational use
    **[confirmed]** — https://www.securityweek.com/facebook-open-sources-ctf-platform.
  - Legacy stack (HHVM, Ubuntu 14.04) is a maintenance liability; community forks added fixes
    (e.g., multiple-choice feature) but no active upstream **[confirmed]** —
    https://github.com/archang31/FBCTF_updates.
  - Avoid for new events: "FBCTF (archived, non-commercial license)" listed under
    "Avoid for new events" **[confirmed]** — https://ctf7.com/compare/open-source-ctf-platforms.
- **Significance**: One of the few OSS platforms that explicitly supported KotH alongside
  Jeopardy — evidence that multi-mode support was recognized as valuable a decade ago and has
  since been lost in the mainstream (CTFd Enterprise gates it behind paid tiers).

### 2.4 PlankCTF — not verifiable

Multiple searches (Tavily web, GitHub repository search for "plankctf", "plank-ctf",
"plank ctf") returned **no identifiable platform named PlankCTF** as of 2026-12-10.
Closest-name findings were generic CTF frameworks (mkctf, PACTF, NightShade, Puzzle Hero —
https://github.com/SaiHarshaK/CTF/blob/master/CTF_Resources_List.md). **[inference]** PlankCTF
is either a very small/internal project, a private instance, or the name is slightly different
from the public record. **Recommendation**: confirm the exact repo/URL with the requester before
citing it in strategy docs. No features, license, or limitations could be documented.

### 2.5 CTFBuddy — ambiguous / no major platform found

GitHub search for "CTFBuddy" returns six small repos, none with notable traction (0 stars each):
- `calvin622/CTFBuddy` (HTML), `TalMaIka/CTFBuddy` (Python, "Task automation for HTB CTFs"),
  `gibins/ctfbuddy` (Java), `jmbluethner/ctfbuddy` (Chrome extension for online CTFs),
  `DGTV11/CTFBuddy` (Python, "A handy CTF buddy") **[confirmed]** —
  https://github.com/search?q=CTFBuddy (GitHub repository search, 2026-12-10).
- Separately, "CTF Buddy" is a **Minecraft plugin** for capture-the-flag-style game events
  (custom flag items/entities, pickup/drop logging) — a different meaning of CTF
  **[confirmed]** — https://modrinth.com/plugin/ctfbuddy.
**[inference]** There is no established CTF *competition platform* called CTFBuddy in public
sources. If the team lead meant one of the small repos above, its scope is auxiliary tooling
(task automation, browser assist), not a hosting platform.

### 2.6 KSUTC — not verifiable

Searches for "KSUTC", "K-SUTC", and Korean-language variants ("KSUTC CTF 플랫폼") returned no
identifiable platform. Korean-adjacent results were unrelated (KSK team on CTFtime, KSU-CTF at
King Saud University, k-ctf.org event calendar). **[inference]** Same situation as PlankCTF:
likely a small or internal project. Confirm the exact name/URL before relying on it.

### 2.7 Root-Me

- **What it is**: Free, community-driven French non-profit training platform since 2009/2010
  **[confirmed]** — https://hackerdna.com/blog/root-me and
  https://learn.secbyte.org/blog/root-me-alternatives-best-platforms-for-ethical-hacking-practice.
- **Core features**: 600+ challenges across ~13 categories (web, crypto, reverse, steganography,
  forensic, network, programming, etc.); browser-based (no VM downloads); points + badges +
  global leaderboard; skill-tree visualization; hints; training sections with writeups;
  monthly CTF competitions in team/solo formats; API access; French + English; visitor/contributor
  access tiers, plus "Root-Me PRO" and school/enterprise access for team training and progress
  tracking **[confirmed]** — https://whatahackerbuys.com/product/root-me,
  https://hackerdna.com/blog/root-me,
  https://www.fishpi.org/maitrisez-la-network-security-grace-a-rootme-la-plateforme-ultime-pour-les-passionnes-de-cybersecurite.
- **Scale**: ~178 virtual environments; community figures quoted at 608 challenges / 6,127
  community solutions (Oct 2026) and 798,000 users (French source) **[confirmed]** —
  https://hackerdna.com/blog/root-me, https://www.fishpi.org/... (user figure varies by source;
  treat as approximate).
- **Known limitations**: No guided tutorials or structured courses — "no-frills"; beginners may
  find it challenging without hand-holding **[confirmed]** —
  https://learn.secbyte.org/blog/root-me-alternatives-best-platforms-for-ethical-hacking-practice.
  Closed/proprietary platform (not self-hostable); competition features (monthly CTFs) are
  vendor-run, not organizer-configurable **[inference from access-tier model]**.
- **License/openness**: Free to use; not open source as a platform **[inference — no OSS repo
  found]**.

### 2.8 TryHackMe

- **What it is**: Guided, tutorial-driven cybersecurity training SaaS
  **[confirmed]** — https://tech-insider.org/tryhackme-vs-hack-the-box-2026.
- **Core features**: "Rooms" (lesson + lab) with explanations and answer fields; learning paths
  (e.g., Jr Penetration Tester); browser-based AttackBox attack machine; strong blue-team content
  (SOC, incident response, cloud); certifications SAL1 (defensive) and JPT (offensive) at $349
  including 3 months Premium **[confirmed]** — https://certcompass.org/tryhackme-vs-hackthebox,
  https://shattered.io/tryhackme-vs-hackthebox-premium-10-50-vs-htb-pro-49-2026.
- **Pricing** **[confirmed]**: Free tier (substantial free rooms, 1h/day AttackBox); Premium
  ~$14–17/mo or ~$10/mo annual (EU: €16.99/mo or €126/yr); MAX tier adds persistent AttackBox;
  Student ~$8/mo annual (20% extra discount); Education $25/user/month; Business custom
  — https://tech-insider.org/tryhackme-vs-hack-the-box-2026,
  https://www.fusioncyber.co/blogs/tryhackme-vs-hack-the-box-for-beginners-in-2026-which-is-better-for-cyber-security-training,
  https://shattered.io/tryhackme-vs-hackthebox-premium-10-50-vs-htb-pro-49-2026.
- **Known limitations**: Not a competition-hosting platform — organizers cannot run branded
  CTFs with custom challenges/scoring on it; content is vendor-owned; gentle difficulty curve
  means it targets beginners-to-intermediate **[inference from positioning]** —
  https://mycybersecuritypath.com/labs/tryhackme-vs-hackthebox.
- **Relevance**: Reference model for guided-learning UX (rooms, paths, progress tracking) that a
  CTF platform's training mode could borrow.

### 2.9 HackTheBox (incl. HTB Academy & HTB CTF events)

- **What it is**: Offensive-security practice platform: machines, challenges, Sherlocks, Pro
  Labs; separate HTB Academy for structured modules **[confirmed]** —
  https://shattered.io/tryhackme-vs-hackthebox-premium-10-50-vs-htb-pro-49-2026.
- **Competition offering (HTB CTF)**: "The best platform to measure and motivate security
  teams" — event coordination, team chats, live scoreboard, data-driven reporting, prebuilt
  challenge packs (AI Prompt Injection, OWASP Top 10, SOC Analyst, Secure Coding, Cyber Defense
  Analyst "Essentials" scenarios); "Build your CTF in less than 10 minutes"
  **[confirmed]** — https://www.hackthebox.com/capture-the-flag.
- **Pricing** **[confirmed]**: VIP ~$14/mo, VIP+ $20–25/mo ($223/yr); free tier limited
  (~20 active machines, 80+ challenges, 2h Pwnbox trial); Academy $14/mo; Academy Gold Annual
  $1,260/yr; certs CDSA (defensive), CPTS (offensive), CBBH; enterprise "Business/Build" custom
  — https://tech-insider.org/tryhackme-vs-hack-the-box-2026,
  https://certcompass.org/tryhackme-vs-hackthebox.
- **Known limitations**: Hosted only — "can't be hosted on your own infrastructure in case you
  want to do any customization" **[confirmed as cited claim]** —
  https://cybertalents.com/blog/top-platforms-to-run-your-ctf. Steeper difficulty curve
  (intermediate+) **[confirmed]** — https://certcompass.org/tryhackme-vs-hackthebox. Limited
  blue-team content vs TryHackMe **[confirmed]** — https://tech-insider.org/tryhackme-vs-hack-the-box-2026.
- **Relevance**: HTB CTF validates demand for *vendor-run* CTF events with curated content — a
  different value prop than open-source hosting software; a new platform can differentiate by
  giving organizers content ownership.

### 2.10 RangeForce

- **What it is**: Enterprise "Cyber Readiness" training platform (cloud ranges, team exercises)
  **[confirmed]** — https://www.rangeforce.com/blog/why-rangeforce-is-the-best-immersive-cybersecurity-platform.
- **Core features**: Role-based training across offensive and defensive personas; team exercises
  supporting up to 10 defenders; after-action reports surfacing individual/team performance gaps;
  mapping to NIST CSF 2.0 Awareness & Training; quarterly cycle methodology (Prime, Drill, Map,
  Upskill); integrations with CrowdStrike, Splunk Enterprise, Palo Alto Networks, Fortinet;
  leadership/executive reporting **[confirmed]** — https://cybersectools.com/compare/rangeforce-cyber-readiness-platform-vs-immersive-cyber-ranges,
  https://softwarefinder.com/cybersecurity/rangeforce,
  https://www.fusioncyber.co/blogs/best-cyber-range-platforms-for-enterprise-security-training-2026-what-you-need-to-know.
- **Known limitations**: Enterprise custom pricing (not self-serve); built for team drills rather
  than solo certification-style practice or organizer-run CTFs; user-reported cons: rooms can
  take long to load (timeouts), some task instructions unclear
  **[confirmed]** — https://cybersectools.com/compare/rangeforce-cyber-readiness-platform-vs-immersive-cyber-ranges,
  https://softwarefinder.com/cybersecurity/rangeforce.
- **Relevance**: Reference for *enterprise training analytics* (skills-gap mapping, after-action
  reports) — a feature area most open-source CTF platforms lack entirely.

### 2.11 CTFHub (ctfhub.com)

- **What it is**: Chinese CTF learning/competition community platform (since ~2019)
  **[confirmed]** — https://www.ctfhub.com.
- **Core features**: 技能树 (skill tree) guided learning — Web vulnerabilities decomposed into
  skill nodes (e.g., info-leak branches: directory scanning, backup files, Git/SVN/JS leaks),
  each with a one-click online environment; 赛事中心 (event center) with latest-event tracking;
  历年真题 (past exam problems); tools directory; leaderboard; WriteUp submissions; coin-based
  gamification; registration
  **[confirmed]** — https://www.ctfhub.com,
  https://juejin.cn/post/7684313635775266856, https://bbs.csdn.net/weixin_31648507/article/details/100305063.
- **Known limitations**: Closed source; community is China-centric (QQ groups, WeChat, 陕ICP
  filing); no evidence of organizer-facing multi-tenant competition hosting or self-host option
  **[inference from site structure]**.
- **Naming note**: Do not confuse with **CTF-Hub (ctf-hub.io)**, a separate comparison/curated
  list site whose blog posts are cited throughout this report
  **[confirmed]** — https://ctf-hub.io/blog/best-ctf-hosting-platforms.
- **Relevance**: The skill-tree + one-click environment pattern is a strong UX model for a
  training mode; CTF-Hub (ctf-hub.io) markets "true multi-tenancy", "AI-powered challenge
  generation", and "advanced analytics (skill matrices, collaboration heatmaps, predictive
  performance models)" as differentiators it claims existing platforms lack
  **[confirmed]** — https://ctf-hub.io/blog/essential-ctf-platform-features.

### 2.12 VulnHub

- **What it is**: Free repository of downloadable vulnerable VMs for offline CTF/pentest
  practice **[confirmed]** — https://gregoryhugaerts.github.io/20260327T191254--ctf-and-lab-platforms__concept_cybersecurity.html.
- **Core features**: Hundreds of VM images (.ova/.vmdk) for VirtualBox/VMware; full pentest
  lifecycle practice (recon → enum → exploit → post-exploitation → privesc); full OS images give
  realistic configurations; participant controls the lab (snapshots, network isolation, parallel
  packet captures); difficulty ratings and walkthroughs; starter machines (Kioptrix series,
  Mr. Robot, SkyDog, DC series)
  **[confirmed]** — https://www.hackernoob.tips/the-hackers-dojo-a-complete-technical-brief-on-free-ctf-labs-practice-platforms-2026,
  https://www.redteam.blue/ctfs.
- **Known limitations**: No hosted infrastructure, no scoreboard, no registration/team management,
  no competition features — it is a content library, not a platform
  **[inference from feature set]**. Requires local hypervisor setup.
- **Relevance**: Validates demand for *challenge content distribution*; a new platform could
  define an open challenge-package format that VulnHub-style content could target.

### 2.13 Emerging / GitHub-native platforms (next-gen landscape)

These matter most for a "next-generation" positioning:

- **rCTF v2** (OtterSec; Apache-2.0): rewrite of redpwn's rCTF (original repo archived
  2025-02-04; v2 released July 2026). Features: **per-team challenge instances** ("the most
  requested feature for any CTF platform ever" — click deploy, get own container with visible
  lifetime and extend button; FastAPI+Docker+Traefik backend for plain hosts, Go Kubernetes
  controller with Terraform modules for GKE); **six scoring curves**; **webhook scoring** for
  external KotH and A/D engines (flag submission covers static jeopardy scoring "but not
  king-of-the-hill, attack-defense, or anything where points should drift up and down over
  time"); admin bot for web challenges; Discord/Telegram bot; CTFtime login; export and static
  archive export. Trade-offs: self-host only; **shared team tokens instead of individual
  accounts**; smaller plugin ecosystem than CTFd; less battle-tested at extreme scale.
  **[confirmed]** — https://osec.io/blog/rctf-v2, https://ctf-hub.io/blog/ctfd-alternatives,
  https://ctf7.com/compare/open-source-ctf-platforms,
  https://www.simulationslabs.com/blogs/CTFd_FBCTF_and_rCTF_Which_OpenSource_CTF_Platform_Should_You_Deploy_in_2026.
- **GZCTF** (`GZTimeWalker/GZCTF`; C#/.NET + React/Mantine; AGPL-3.0 core with additional
  restricted components; ~1.6k stars, 212 forks, active as of 2026-12): **built-in dynamic
  containers on Docker or Kubernetes (k3s) with per-team dynamic flags**; multiple contests from
  one install. Gaps per comparison site: branding/integration surface "not documented".
  **[confirmed]** — GitHub repository metadata (2026-12-10) and
  https://ctf-hub.io/blog/best-ctf-hosting-platforms.
- **kCTF** (Google; Apache-2.0): Kubernetes-based CTF *infrastructure* — manages, deploys, and
  sandboxes challenges; provides common services (proof of work, healthchecks, DNS/SSL certs,
  network fileshare); built by Google's Security Team specifically to host untrusted vulnerable
  applications; includes a security threat model doc. **Not a scoreboard** — no registration or
  flag submission; pair with CTFd/rCTF. Local challenge running in ~5 minutes.
  **[confirmed]** — https://google.github.io/kctf, https://ctf-hub.io/blog/best-ctf-hosting-platforms.
- **RootTheBox** (`moloch--/RootTheBox`; Apache-2.0; Python; last commit Sep 2026): real-time
  animated scoring engine with **game mechanics**: in-game money/bank, botnets, "SWAT" players,
  "wall of sheep" (cracked passwords), optional story mode with dialogs/graphics, unlocks and
  upgrades as progression. Flag types: static, regex, datetime, multiple choice, file (with case
  sensitivity options). Scoring knobs: penalties, hints, attempts, level bonuses, dynamic
  scoring, categories. WebSocket real-time scoreboard/graphs; Rocket.Chat integration; freeze
  scores with end-game countdown; team-based file/text sharing; CTFtime-compatible scoreboard
  feed; Docker deployment. Limitations: memcached-based storage lacks persistence guarantees —
  restarts can lose session data; smaller community/fewer plugins than CTFd; "game board"
  metaphor may not suit traditional jeopardy events; less active development cadence.
  **[confirmed]** — https://hysenlabs.com/projects/moloch-rootthebox,
  https://ctf-hub.io/blog/ctfd-alternatives,
  https://www.pistack.xyz/posts/2026-04-29-ctfd-vs-rootthebox-vs-rctf-self-hosted-ctf-platform-guide-2026,
  https://www.facebook.com/ncybersec/posts/1525545307616188.
- **FAUST ctf-gameserver** (`fausecteam/ctf-gameserver`; ISC; Python; ~120–125 stars; active
  Sep/Oct 2026): the established open-source **Attack-Defense** gameserver. Components: Checker
  (places/retrieves flags, tests service status on all teams' vulnboxes; Checker Master launches
  per-service Checker Scripts), Checkerlib (Python and Go), Submission server, optional VPN
  Status helper; components communicate via a shared database and deploy independently.
  Battle-tested across many FAUST CTF editions; scalable to large online CTFs. Known pain:
  expert-level setup — vulnboxes, VPN, networking are on the organizer; alternatives noted as
  weaker (ictf-framework from UCSB iCTF team: "trouble to get it running", scarce docs;
  HackerDom checksystem powering RuCTF: Perl, "didn't look quite feature-complete").
  **[confirmed]** — https://github.com/fausecteam/ctf-gameserver, https://ctf-gameserver.org,
  https://ctf7.com/compare/open-source-ctf-platforms.
- **AWD_CTF_Platform** (`mo-xiaoxi/AWD_CTF_Platform`; 365 stars): simple AWD (Attack-Defense)
  *training* platform — evidence of demand for A&D-specific tooling beyond FAUST.
  **[confirmed]** — GitHub repository metadata, 2026-12-10.
- **TGCTF** (`NUDTTAN91/TGCTF`; 376 stars, created 2026-02): open-source CTF platform combining
  **Jeopardy + AWD-F** modes — example of the multi-mode trend in new projects.
  **[confirmed]** — GitHub repository metadata.
- **ocean_ctf** (`hexbay/ocean_ctf`; Flask; 382 stars): Docker dynamic challenge deployment,
  score statistics, **cheat detection**, static challenges, vulnerability reproduction.
  **[confirmed]** — GitHub repository metadata.
- **H1ve** (`D0g3-Lab/H1ve`; 654 stars): "An Easy / Quick / Cheap Integrated Platform" for AWD —
  IaC/automation-oriented (Terraform/Ansible mentioned in topic listings for A/D competition
  setup). **[confirmed]** — GitHub repository metadata and
  https://github.com/topics/ctf-platforms.
- **ret2shell** (Rust; 277 stars): "feature-rich CTF challenge platform"; ecosystem note: a Rust
  "cloud native CTF platform" exists because "CTFd has some enterprise/managed gated features"
  **[confirmed]** — https://github.com/topics/ctf-platform?o=asc&s=stars and GitHub topic pages.
- **Athena** (athena-ctf.com; commercial): "Host Capture The Flag Competitions at Scale" —
  player environments provisioned in <2 minutes with private isolation; runs on AWS/GCP/Azure/
  Oracle/on-prem/air-gapped; supplied challenges + training sessions + regional scoreboards;
  configurable flags/scoring/unlock rules without plugins; admin dashboard with audit logs and
  multiple events. **[confirmed]** — https://www.athena-ctf.com.
- **CTF7** (ctf7.com; commercial hosted): dynamic flags per team (anti-cheat: flag appearing in
  another team's submission flags both for review); Docker challenge images (BYO on Standard,
  managed on Premium); hints with point costs; round control (upload challenges mid-event, pause
  rounds, live submission tracking); registration & fee collection; anti-cheat with IP/browser
  tracking, flag-reuse alerts, full submission logs; live scoreboard for venue projection;
  post-event analytics (solve trends per challenge); free tier up to 50 participants.
  **[confirmed]** — https://ctf7.com/solutions/jeopardy-ctf and https://ctf7.com/compare/ctfd-alternative.
- **CTF Pilot** (academic, ResearchGate): GitOps-driven CTF platform — highlights organizer pain
  that challenge authors "must manually" ensure reproducibility and automate provisioning;
  GitOps controllers reconcile live system with repo state. **[confirmed]** —
  https://www.researchgate.net/publication/402612192_GitOps_for_Capture_the_Flag_Platforms.
- **mkctf** (`koromodako/mkctf`): CTF framework to create/build/deploy/monitor challenges —
  challenge-as-code tooling with CLI for co-authors, enumeration of challenges by tag/category,
  export with predictable static hosting. **[confirmed]** — https://github.com/koromodako/mkctf.
- **PicoCTF platform** (CMU): infrastructure used to run picoCTF — superproject of
  picoCTF-web, picoCTF-shell-manager, picoCTF-problems submodules; designed to be adapted to
  other CTF/programming competitions; shell-manager provides per-user ephemeral shells.
  **[confirmed]** — https://github.com/carlneuhaus/CTF-Framework (fork describing picoCTF-platform).
- Others noted in topic scans: echoCTF.RED (BSD-2, PHP, target-network CTF with Docker targets,
  ~150 stars), saarctf-gameserver (C++ scoreboard compatible with FAUST A/D framework),
  DummyCTFPlatform (Node/MongoDB/Redis, contest pool + management UI + i18n),
  MEDUSA 2.0 backend services (competition management, teams, challenges, submissions, scoring,
  sandbox orchestration), GZ::CTF (C#), SCTF (Django, 二次元 template), HackTheArch (free OSS
  scoring server), ctf-rs (Rust core lib, cloud-native motivation), QR-code debugging relay
  platform (Flask). **[confirmed]** — https://github.com/topics/ctf-platform,
  https://github.com/topics/ctf-platforms, https://ctf-hub.io/blog/best-ctf-hosting-platforms.

---

## 3. Cross-Platform Comparison

| Platform | Type | Jeopardy | Attack-Defense | King of the Hill | Per-team instances | Scoring customization | Openness | Scale evidence |
|---|---|---|---|---|---|---|---|---|
| CTFd | OSS framework | ✅ native | ❌ (plugin/external) | ⚠️ Enterprise only | ⚠️ plugin (ctfd-whale) / hosted tiers | ⚠️ standard models + dynamic scoring; advanced needs plugins | Apache-2.0 | hundreds–thousands w/ custom infra |
| DOMjudge | OSS judging system | ⚠️ via custom problems | ❌ | ❌ | ❌ (single shared run) | ✅ ICPC binary + IOI partial | OSS | ICPC-scale, judgehosts scale out freely |
| FBCTF | OSS (archived) | ✅ | ❌ | ✅ (world-map UI) | ❌ | ⚠️ basic | CC non-commercial | 2–several hundred/thousand |
| RootTheBox | OSS framework | ✅ | ❌ | ⚠️ game mechanics, not formal KotH mode | ❌ | ✅ penalties/hints/attempts/level bonuses/dynamic/categories | Apache-2.0 | classroom–medium events |
| rCTF v2 | OSS framework | ✅ | ⚠️ webhook to external engine | ⚠️ webhook to external engine | ✅ Docker/K8s backends | ✅ six scoring curves | Apache-2.0 | mid-sized proven; extreme scale unproven |
| GZCTF | OSS framework | ✅ | ❌ | ❌ | ✅ built-in (Docker/K8s, per-team flags) | ⚠️ not documented | AGPL-3.0 core (+restricted parts) | unknown |
| kCTF | OSS infra (Google) | ✅ (hosts challenges) | n/a | n/a | ✅ (sandboxed K8s deployments) | n/a (no scoring) | Apache-2.0 | K8s-dependent |
| FAUST ctf-gameserver | OSS gameserver | ❌ | ✅ native (ticks, checkers, submissions) | ❌ | ⚠️ vulnboxes per team (organizer-built) | ✅ A/D scoring built-in | ISC | large online A&D CTFs (FAUST) |
| TryHackMe | SaaS training | ✅ (rooms) | ❌ | ❌ | ⚠️ AttackBox per user (vendor-hosted) | ❌ fixed | proprietary | large user base |
| HackTheBox | SaaS training + events | ✅ (machines/challenges) | ❌ | ❌ | ⚠️ Pwnbox (vendor-hosted) | ❌ | proprietary | large user base |
| RangeForce | SaaS enterprise range | ✅ (labs) | ⚠️ team exercises | ❌ | ✅ cloud ranges | ⚠️ enterprise-configurable | proprietary | enterprise teams |
| Root-Me | Non-profit SaaS | ✅ (challenges) | ❌ | ❌ | ⚠️ 178 virtual environments (vendor-hosted) | ❌ | proprietary (free) | ~800k users (claimed) |
| CTFHub | Community SaaS (CN) | ✅ (skill tree) | ❌ | ❌ | ✅ one-click envs (vendor-hosted) | ❌ | proprietary | CN community |
| VulnHub | Content library | ✅ (VM content) | ❌ | ❌ | ❌ (local VMs) | ❌ | free content | hundreds of VMs |
| Athena | Commercial hosted | ✅ | ❌ | ❌ | ✅ <2min provisioning | ✅ flags/scoring/unlock rules configurable | proprietary | "at scale" claim |
| CTF7 | Commercial hosted | ✅ | ❌ | ⚠️ managed on request | ✅ Docker images | ✅ dynamic flags, hint costs | proprietary | up to 500 (Standard) |

Legend: ✅ native/strong · ⚠️ partial/qualified · ❌ absent or not evident.

---

## 4. Gap Analysis

### 4.1 Which competition modes are NOT natively well-supported?

**Attack-Defense (A&D)** — the biggest mode gap:
- CTFd OSS: no A&D mode; only Jeopardy (+ Enterprise game types starting with KotH).
- rCTF v2: explicitly delegates A&D to "webhook scoring for external KotH and A/D engines" —
  the platform does not run A&D gameplay itself.
- GZCTF: Jeopardy-centric per available documentation.
- The established OSS option (FAUST ctf-gameserver) is a specialized gameserver requiring
  expert-level setup: organizers build vulnboxes, VPN, networking, and per-service checker
  scripts themselves.
- Smaller A&D-specific projects (AWD_CTF_Platform, H1ve, TGCTF's AWD-F mode, ocean_ctf) are
  training-oriented or community-scale, not full competition platforms with authoring, isolation,
  and analytics.
- **[confirmed]** sources: https://osec.io/blog/rctf-v2, https://github.com/fausecteam/ctf-gameserver,
  https://ctf7.com/compare/open-source-ctf-platforms ("For attack-defense, FAUST's
  ctf-gameserver is the established open-source option... but you build the vulnboxes, VPN and
  checkers"), https://ctfd.io/whats-a-ctf (A&D described as a distinct format with examples
  DEFCON Finals, iCTF, RuCTFE).

**King of the Hill (KotH)**:
- FBCTF supported it (archived). CTFd gates it behind Enterprise ("Contact us"). rCTF v2 pushes
  KotH scores via external engines. Training SaaS (THM/HTB/Root-Me) have no organizer-configurable
  KotH mode.
- **Inference**: KotH as a first-class, self-hostable mode with built-in hold-time scoring,
  challenger rotation, and capture statistics is essentially unclaimed territory in OSS.

**Hybrid / multi-mode events**: Almost every platform is single-mode. TGCTF (Jeopardy + AWD-F)
and CTF7 (Jeopardy + managed KotH on request) are rare exceptions. A platform that treats modes
as pluggable engines sharing one identity/team/scoreboard layer would be differentiated.
**[inference from the comparison table]**

**Training/education mode alongside competition**: CTF-Hub markets multi-tenancy and learning
paths as differentiators; RangeForce owns enterprise training analytics; TryHackMe owns guided
learning. OSS CTF platforms (CTFd, rCTF, GZCTF) have weak or absent learning-path, progress
tracking, and multi-cohort features. **[inference from cited feature lists]**

### 4.2 What scoring customization is missing or rigid?

Confirmed rigidities:
- CTFd OSS: "Scoring is limited to standard CTF models; advanced scoring requires custom
  plugins" **[confirmed]** — pistack.xyz guide. Core offers fixed + dynamic-scoring challenges
  only.
- Most OSS platforms: one scoring curve (first-solve dominance or simple decay). rCTF v2's
  "six scoring curves" is notable precisely because it's a differentiator.
- RootTheBox has the richest *documented* knob list (penalties, hints, attempts, level bonuses,
  dynamic scoring, categories) but its storage layer (memcached) lacks persistence guarantees —
  scoring state can be lost on restart. **[confirmed]** — hysenlabs.com, pistack.xyz.
- DOMjudge's scoring is contest-format-bound (ICPC binary / IOI partial) — not adaptable to
  CTF-style partial-credit or time-weighted scoring without customization. **[inference]**

Missing or rarely found options **[inference from gaps in cited feature lists]**:
- Per-challenge configurable decay/time-weighting (points decaying with solves or time).
- Team-size normalization and category weight profiles.
- Partial credit / multi-flag challenges with graduated points.
- Custom formula hooks (plugin API for scoring functions rather than fixed point values).
- Streak bonuses, comeback mechanics, head-to-head bonuses.
- Organizer-side score simulation/preview ("what would the leaderboard look like under curve X?").
- Unified scoring across mixed modes (Jeopardy points + A&D ticks + KotH hold-time in one
  leaderboard) — today this requires stitching multiple scoreboards by hand after the event
  (explicitly called out for rCTF pre-v2). **[confirmed]** — https://osec.io/blog/rctf-v2.

### 4.3 Common organizer pain points

1. **Challenge authoring is manual and non-standardized.** Challenge authors "must manually"
   ensure reproducibility and automate provisioning (GitOps paper). **[confirmed]** —
   researchgate.net GitOps for CTF Platforms. mkctf exists as challenge-as-code tooling but is
   niche. CTFd's plugin architecture helps but "may be difficult to master all of the
   customization mechanisms" (JAIST usability study). **[confirmed]** — jaist.ac.jp PDF.
2. **Dynamic instances / isolation.** CTFd OSS core doesn't launch per-player instances;
   organizers add ctfd-whale or build custom infra. rCTF v2 calls per-team instances "possibly
   the most requested feature for any CTF platform ever" and notes shared instances "inherently
   limit the types of challenges you can write" — stateful challenges are impractical when
   shared. **[confirmed]** — osec.io/blog/rctf-v2, ctf-hub.io. Isolation also matters for
   anti-cheat: per-team dynamic flags catch flag sharing (CTF7 pattern). **[confirmed]** —
   ctf7.com/solutions/jeopardy-ctf.
3. **Scaling and reliability under load.** Peak traffic, concurrent lab provisioning, monitoring
   during events are recurring organizer concerns driving migrations away from CTFd.
   **[confirmed]** — simulationslabs.com / dev.to articles. Real deployments needed custom
   K8s/HAProxy re-architecture for 3k–5k players. **[confirmed]** — medium.com CTF article.
4. **Real-time leaderboards.** WebSocket-based live scoreboards exist (RootTheBox) but many
   platforms rely on polling; venue projection display and live submission tracking are
   treated as premium features (CTF7). **[confirmed]** — ctf7.com, hysenlabs.com.
5. **Anti-cheat.** Mostly absent in OSS cores: dynamic per-team flags, flag-reuse alerts,
   IP/browser tracking, submission audit logs are commercial differentiators (CTF7, Athena).
   **[confirmed]** — ctf7.com, athena-ctf.com. ocean_ctf lists cheat detection as a feature,
   showing demand. **[confirmed]** — GitHub metadata.
6. **Multi-tenant / training vs competition.** Universities running department-wide events need
   isolation between cohorts, reusable challenge pools, and progress tracking; CTF-Hub markets
   "true multi-tenancy... complete data isolation for departments, not just cosmetic separation"
   as a differentiator, implying incumbents lack it. **[confirmed]** —
   ctf-hub.io/blog/essential-ctf-platform-features.
7. **Content burden.** CTFd provides no challenges; organizers author everything
   (cybertalents). Vendor-hosted options (HTB CTF, Athena) supply content but remove organizer
   control. **[confirmed]** — cybertalents.com, athena-ctf.com.
8. **Operations are the real cost.** "Software is free; operations are not. Budget for servers,
   container isolation, backups, monitoring and someone on call during the event."
   **[confirmed]** — ctf7.com/compare/open-source-ctf-platforms.

### 4.4 Innovations a next-generation platform could offer

Grounded in the gaps above (each maps to confirmed pain points):

1. **Mode-pluggable competition engine**: Jeopardy, A&D, KotH, and hybrid modes as plugins over
   a shared core (identity, teams, submissions, scoreboard, instances). No mainstream OSS
   platform does this natively; FBCTF proved multi-mode value before being archived.
2. **Per-team ephemeral instances as a first-class primitive** with lifecycle management
   (deploy, extend, TTL, reset, snapshot) — following rCTF v2's validated pattern but with
   pluggable backends (Docker Compose → K8s → cloud VMs) and automatic isolation proofs
   (network policy checks like the self-hosted-ctf-platform pattern: per-challenge internal
   networks, no egress, verified in CI). **[confirmed pattern sources]** — osec.io/blog/rctf-v2,
   kitploit.com GitLab project listing (isolation verification in CI).
3. **Declarative challenge specification (GitOps/ challenge-as-code)**: a schema for challenge
   metadata, flags, hints, instances, and checkers, with CI validation and auto-deploy —
   addressing the manual-authoring pain documented in the GitOps paper and mkctf.
   **[confirmed]** — researchgate.net, github.com/koromodako/mkctf.
4. **Built-in anti-cheat**: per-team dynamic flags with reuse detection, submission analytics
   (velocity, IP/browser fingerprints), and review queues — features proven in commercial
   products (CTF7) but absent from OSS cores. **[confirmed]** — ctf7.com.
5. **Unified multi-mode scoring with custom curves**: organizer-selectable scoring strategies
   per challenge/mode, plus a single leaderboard combining modes; score simulation before the
   event. Addresses the "stitch scoreboards by hand" pain. **[confirmed]** — osec.io/blog/rctf-v2.
6. **Training mode with learning paths and analytics**: skill trees (CTFHub pattern), guided
   rooms (TryHackMe pattern), skills-gap and after-action reporting (RangeForce pattern),
   multi-cohort isolation for universities. None of the OSS competition platforms combine these.
   **[confirmed patterns]** — ctfhub.com, tech-insider.org THM/HTB comparison,
   cybersectools.com RangeForce comparison.
7. **True multi-tenancy**: departments/organizations with data isolation, shared challenge
   pools, and per-tenant branding — marketed by CTF-Hub as a differentiator, missing in CTFd
   OSS (single-event assumption). **[confirmed]** — ctf-hub.io.
8. **AI-assisted challenge generation and writeup tooling**: CTF-Hub claims AI-powered challenge
   generation as a differentiator; an OSS platform could standardize this (challenge drafts from
   a template, auto-generated hints, automated validation). **[confirmed claim]** —
   ctf-hub.io/blog/essential-ctf-platform-features.
9. **Operational turnkey without vendor lock-in**: the "software is free; operations are not"
   problem suggests bundling sane defaults — monitoring, backups, on-call runbooks, autoscaling
   challenge hosts — as an opinionated self-hosted distribution (unlike CTFd's DIY plugin stack
   or Athena's proprietary hosting). **[confirmed]** — ctf7.com/compare/open-source-ctf-platforms.
10. **Open challenge-content format**: a portable package spec (like Kattis format for
    programming contests, which DOMjudge supports) for CTF challenges would grow a content
    ecosystem — currently every platform's challenges are non-portable.
    **[inference from DOMjudge's Kattis import/export]** —
    https://www.opensource-hub.com/en/project/domjudge.

---

## 5. Strategic Observations

- **CTFd is the incumbent to beat, not necessarily to copy.** Its strengths (plugin/theme
  ecosystem, admin UX, maturity) are table stakes; its weaknesses (Jeopardy-only OSS core,
  instance management gated to paid tiers, scoring rigidity) are where a new platform can win.
- **The mode gap is the clearest positioning opportunity.** A&D and KotH have no dominant OSS
  home; FAUST ctf-gameserver covers A&D gameplay but not authoring/UX, and nothing covers KotH
  in OSS at all.
- **Instance management is the second clearest opportunity.** rCTF v2 validated per-team
  instances as "the most requested feature"; GZCTF built them in; CTFd still gates them.
  A platform making instances + isolation + lifecycle a core, documented primitive wins.
- **Scoring flexibility is a differentiator with low build cost.** Six curves (rCTF v2) and
  RootTheBox's knob list show the achievable bar; exceeding it with pluggable scoring strategies
  is tractable.
- **Training + competition in one platform is underserved in OSS.** Commercial players
  (TryHackMe, HTB, RangeForce) prove the training demand; OSS competition platforms lack
  learning paths, progress analytics, and multi-tenancy.
- **Caution on unverifiable names**: PlankCTF, CTFBuddy, and KSUTC could not be confirmed as
  established platforms (see §2.4–2.6). Any strategy doc citing them should first verify exact
  repo/product names with stakeholders.

---

## 6. Source List

Primary platform sources:
- https://github.com/ctfd/ctfd — CTFd README (features)
- https://ctfd.io — CTFd official site (deployment, features)
- https://blog.ctfd.io/ctfd-enterprise — CTFd Enterprise game types (KotH)
- https://blog.ctfd.io/ctfd-v3-5-0 — CTFd v3.5.0 (Vite migration, theme pain)
- https://www.domjudge.org/docs/manual/main/overview.html — DOMjudge overview
- https://www.domjudge.org/docs/amrita-domjudge.pdf — DOMjudge architecture/scale case study
- https://docs.klutch.sh/guides/open-source-software/domjudge — DOMjudge architecture summary
- https://www.opensource-hub.com/en/project/domjudge — DOMjudge features/limits
- https://www.pistack.xyz/posts/2026-06-15-self-hosted-competitive-programming-platforms-domjudge-cms-dmoj — DOMjudge vs CMS vs DMOJ
- https://github.com/facebookarchive/fbctf — FBCTF repo
- https://github.com/facebookarchive/fbctf/wiki/FAQ — FBCTF FAQ
- https://www.securityweek.com/facebook-open-sources-ctf-platform — FBCTF license/news
- https://github.com/PhilippBehmer/fbctf-branded — FBCTF fork (stack details)
- https://github.com/archang31/FBCTF_updates — FBCTF community fixes
- https://osec.io/blog/rctf-v2 — rCTF v2 announcement (instances, scoring, webhooks)
- https://github.com/redpwn/rctf — original rCTF (archived)
- https://github.com/GZTimeWalker/GZCTF — GZCTF repo (metadata via GitHub API)
- https://google.github.io/kctf — kCTF docs
- https://hysenlabs.com/projects/moloch-rootthebox — RootTheBox analysis
- https://ctf-hub.io/blog/ctfd-alternatives — CTFd alternatives (RootTheBox, rCTF, GZCTF)
- https://ctf-hub.io/blog/best-ctf-hosting-platforms — hosting platform comparison table
- https://ctf-hub.io/blog/essential-ctf-platform-features — enterprise CTF platform features
- https://ctf-hub.io/blog/cloud-based-ctf-platform — cloud-based CTF platforms
- https://github.com/fausecteam/ctf-gameserver — FAUST A&D gameserver
- https://ctf-gameserver.org — FAUST gameserver docs
- https://ctf7.com/compare/open-source-ctf-platforms — OSS platform comparison (licenses, stars, status)
- https://ctf7.com/compare/best-ctf-platforms — 30-platform comparison
- https://ctf7.com/compare/ctfd-alternative — CTFd alternative comparison (pricing, instances)
- https://ctf7.com/solutions/jeopardy-ctf — CTF7 Jeopardy features (dynamic flags, anti-cheat)
- https://www.athena-ctf.com — Athena commercial platform
- https://tech-insider.org/tryhackme-vs-hack-the-box-2026 — THM vs HTB pricing/features
- https://certcompass.org/tryhackme-vs-hackthebox — THM vs HTB 9-feature comparison
- https://mycybersecuritypath.com/labs/tryhackme-vs-hackthebox — THM vs HTB labs comparison
- https://www.fusioncyber.co/blogs/tryhackme-vs-hack-the-box-for-beginners-in-2026-which-is-better-for-cyber-security-training — THM/HTB pricing
- https://shattered.io/tryhackme-vs-hackthebox-premium-10-50-vs-htb-pro-49-2026 — THM/HTB specs table
- https://www.hackthebox.com/capture-the-flag — HTB CTF product page
- https://cybersectools.com/compare/rangeforce-cyber-readiness-platform-vs-immersive-cyber-ranges — RangeForce comparison
- https://softwarefinder.com/cybersecurity/rangeforce — RangeForce features/pricing/cons
- https://www.rangeforce.com/blog/why-rangeforce-is-the-best-immersive-cybersecurity-platform — RangeForce deep dive
- https://www.fusioncyber.co/blogs/best-cyber-range-platforms-for-enterprise-security-training-2026-what-you-need-to-know — cyber range comparison
- https://www.ctfhub.com — CTFHub (Chinese platform)
- https://juejin.cn/post/7684313635775266856 — CTFHub skill tree analysis
- https://bbs.csdn.net/weixin_31648507/article/details/100305063 — CTFHub Web problem breakdown
- https://hackerdna.com/blog/root-me — Root-Me guide (stats, tiers)
- https://learn.secbyte.org/blog/root-me-alternatives-best-platforms-for-ethical-hacking-practice — Root-Me overview/limits
- https://www.fishpi.org/maitrisez-la-network-security-grace-a-rootme-la-plateforme-ultime-pour-les-passionnes-de-cybersecurite — Root-Me FR (stats, access tiers)
- https://whatahackerbuys.com/product/root-me — Root-Me pros/cons
- https://gregoryhugaerts.github.io/20260327T191254--ctf-and-lab-platforms__concept_cybersecurity.html — CTF/lab platform concepts (VulnHub, PicoCTF)
- https://www.hackernoob.tips/the-hackers-dojo-a-complete-technical-brief-on-free-ctf-labs-practice-platforms-2026 — free CTF labs brief (VulnHub, THM, Root-Me)
- https://www.redteam.blue/ctfs — CTF platform list (VulnHub categories)
- https://cybertalents.com/blog/top-platforms-to-run-your-ctf — top platforms pros/cons (CTFd, HTB, FBCTF)
- https://www.pistack.xyz/posts/2026-04-29-ctfd-vs-rootthebox-vs-rctf-self-hosted-ctf-platform-guide-2026 — CTFd/RootTheBox/rCTF guide
- https://www.simulationslabs.com/blogs/CTFd_FBCTF_and_rCTF_Which_OpenSource_CTF_Platform_Should_You_Deploy_in_2026 — three-framework decision guide
- https://www.simulationslabs.com/blogs/Why_Are_Universities_and_Organizations_Moving_Away_from_CTFd — CTFd migration reasons
- https://dev.to/simulationslabs/why-are-universities-and-organizations-moving-away-from-ctfd-5dhb — same (dev.to)
- https://medium.com/@sam.calamos/how-to-run-a-ctf-that-survives-the-first-5-minutes-fded87d26d53 — scaling CTFd to 3k–5k players
- https://www.researchgate.net/publication/402612192_GitOps_for_Capture_the_Flag_Platforms — GitOps for CTF platforms (CTF Pilot)
- https://github.com/koromodako/mkctf — mkctf challenge framework
- https://github.com/carlneuhaus/CTF-Framework — picoCTF-platform description
- http://www.jaist.ac.jp/~razvan/publications/usability_evaluation_ctf.pdf — JAIST CTF platform usability study
- https://www.youtube.com/watch?v=me4taJZApn0 — "How to CTF Infra" talk (CTFd prevalence, FBCTF archived 2018)
- https://github.com/topics/ctf-platform and https://github.com/topics/ctf-platforms — emerging project scans
- https://github.com/SaiHarshaK/CTF/blob/master/CTF_Resources_List.md — CTF framework list
- https://ronutz.com/en/glossary/attack-defense-ctf — A&D format description (ENISA/CTFtime references)
- https://achyuthabharadwaj.github.io/old-blog/2018/attack-defense-CTF — A&D CTF description
- https://medium.com/compass-security/attack-defense-ctf-80310c3610c5 — A&D CTF description
- https://maplebacon.org/2025/09/maple-attack-defense-primer — A&D primer (flag stores, ticks, patching)
- https://webthesis.biblio.polito.it/23430/1/tesi.pdf — A&D gameserver architecture thesis
- https://deepwiki.com/aliasrobotics/cai/11.5-attack-defense-ctf-framework-(cai-pro) — A&D framework component pattern
- https://modrinth.com/plugin/ctfbuddy — "CTF Buddy" Minecraft plugin (name-collision note)
- https://kitploit.com/zh/tools/gitlab/daveyd347/self-hosted-ctf-platform — self-hosted CTF platform pattern (isolation verification in CI)
- https://github.com/sfeedbackx/ctf_platform/blob/main/docs/architecture.md — per-challenge Docker instance architecture example
- https://github.com/bwbwbwbw/DummyCTFPlatform — DummyCTFPlatform features

GitHub repository metadata (stars, forks, licenses, activity) collected via GitHub API on
2026-12-10 for: GZTimeWalker/GZCTF, mo-xiaoxi/AWD_CTF_Platform, redpwn/rctf,
balidani/tinyctf-platform, zjlywjh001/PhrackCTF-Platform-Team, D0g3-Lab/H1ve,
ret2shell/ret2shell, NUDTTAN91/TGCTF, hexbay/ocean_ctf, fausecteam/ctf-gameserver,
calvin622/CTFBuddy, TalMaIka/CTFBuddy, gibins/ctfbuddy, jmbluethner/ctfbuddy, DGTV11/CTFBuddy.

---

*End of report. Prepared 2026-12-10 for the CTF platform project market research track.*