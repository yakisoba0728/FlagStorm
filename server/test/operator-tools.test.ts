/**
 * 운영자 도구 + 관측성 통합 테스트 — server-ops-backend 산출물:
 * 수동 점수 조정(MUST #3), 감사 로그 쿼리(MUST #4), /metrics(SHOULD #6),
 * 백업/복구(SHOULD #5), JSON import(SHOULD #8), 역할 승격(SHOULD #11),
 * 통계 대시보드(SHOULD #7).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import {
  auditLog,
  challenges,
  events,
  teams,
  users,
} from '../src/db/schema.js';
import {
  buildTestApp,
  createChallenge,
  createLiveEvent,
  createTeam,
  promoteToOrganizer,
  registerUser,
  type TestContext,
} from './helpers.js';

describe('운영자 도구 + 관측성', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await buildTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  /** organizer 권한의 랜덤 사용자 + live 이벤트 조립 */
  async function freshEvent(prefix = 'ops'): Promise<{
    slug: string;
    headers: Record<string, string>;
    userId: string;
  }> {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = `${prefix}-${randomUUID().slice(0, 8)}`;
    await createLiveEvent(ctx.app, user.headers, slug);
    return { slug, headers: user.headers, userId: user.id };
  }

  // ── MUST #3: 수동 점수 조정 ─────────────────────────────

  describe('POST /api/events/:slug/admin/adjust-score', () => {
    it('양수 조정 — ADMIN_ADJUSTMENT 원장 이벤트 + 팀 잔액 + 감사 기록', async () => {
      const { slug, headers } = await freshEvent('adj');
      const team = await createTeam(ctx.app, headers, slug, 'Adjust Team');

      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/admin/adjust-score`,
        headers,
        payload: {
          teamId: team.id,
          points: 50,
          reason: 'Compensation for scoring glitch',
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        event: {
          type: string;
          source: string;
          pointsDelta: number;
          idempotencyKey: string;
        };
        teamBalance: number;
      };
      expect(body.event.type).toBe('ADMIN_ADJUSTMENT');
      expect(body.event.source).toBe('manual');
      expect(body.event.pointsDelta).toBe(50);
      expect(body.event.idempotencyKey).toMatch(
        new RegExp(`^admin_adj:${team.id}:`),
      );
      expect(body.teamBalance).toBe(50);

      // 감사 기록
      const auditRows = await ctx.db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.eventId, (await ctx.db.query.events.findFirst({
              where: eq(events.slug, slug),
            }))!.id),
            eq(auditLog.action, 'admin.score_adjusted'),
          ),
        );
      expect(auditRows.length).toBe(1);
    });

    it('멱등성 — 같은 reason 재시도는 새 행 없이 동일 이벤트 반환', async () => {
      const { slug, headers } = await freshEvent('adj2');
      const team = await createTeam(ctx.app, headers, slug, 'Idempotent Team');
      const payload = {
        teamId: team.id,
        points: 30,
        reason: 'Same reason idempotency check',
      };
      const first = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/admin/adjust-score`,
        headers,
        payload,
      });
      const second = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/admin/adjust-score`,
        headers,
        payload,
      });
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      const a = first.json() as { event: { id: number }; teamBalance: number };
      const b = second.json() as { event: { id: number }; teamBalance: number };
      expect(b.event.id).toBe(a.event.id);
      // 잔액이 2배가 되면 안 된다 (원장 dedup)
      expect(b.teamBalance).toBe(a.teamBalance);
      expect(b.teamBalance).toBe(30);
    });

    it('음수 조정 + 다른 clientKey는 별도 이벤트', async () => {
      const { slug, headers } = await freshEvent('adj3');
      const team = await createTeam(ctx.app, headers, slug, 'Negative Team');
      const base = { teamId: team.id };
      const first = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/admin/adjust-score`,
        headers,
        payload: { ...base, points: -20, reason: 'Deduction test' },
      });
      expect(first.statusCode).toBe(200);
      expect((first.json() as { teamBalance: number }).teamBalance).toBe(-20);

      const second = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/admin/adjust-score`,
        headers,
        payload: {
          ...base,
          points: 10,
          reason: 'Deduction test',
          clientKey: 'client-key-1',
        },
      });
      expect(second.statusCode).toBe(200);
      expect((second.json() as { teamBalance: number }).teamBalance).toBe(-10);
    });

    it('검증 — reason 3자 미만 / 비정수 points는 400', async () => {
      const { slug, headers } = await freshEvent('adj4');
      const team = await createTeam(ctx.app, headers, slug, 'Validation Team');
      const short = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/admin/adjust-score`,
        headers,
        payload: { teamId: team.id, points: 10, reason: 'ab' },
      });
      expect(short.statusCode).toBe(400);
      const nonInt = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/admin/adjust-score`,
        headers,
        payload: { teamId: team.id, points: 10.5, reason: 'valid reason' },
      });
      expect(nonInt.statusCode).toBe(400);
    });

    it('권한 — 이벤트에 없는 팀은 404, 미승격 사용자는 403', async () => {
      const { slug, headers } = await freshEvent('adj5');
      const missing = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/admin/adjust-score`,
        headers,
        payload: {
          teamId: randomUUID(),
          points: 10,
          reason: 'Missing team check',
        },
      });
      expect(missing.statusCode).toBe(404);

      const player = await registerUser(ctx.app);
      const forbidden = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/admin/adjust-score`,
        headers: player.headers,
        payload: {
          teamId: randomUUID(),
          points: 10,
          reason: 'Player role check',
        },
      });
      expect(forbidden.statusCode).toBe(403);
    });
  });

  // ── MUST #4: 감사 로그 쿼리 ─────────────────────────────

  describe('GET /api/events/:slug/audit', () => {
    it('필터/페이지네이션/엔트리 형태', async () => {
      const { slug, headers, userId } = await freshEvent('aud');
      // 감사 쓰기 2건 유도: 공지 + 점수 조정
      await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/announcements`,
        headers,
        payload: { title: 'Audit test', body: 'body for audit query test' },
      });
      const team = await createTeam(ctx.app, headers, slug, 'Audit Team');
      await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/admin/adjust-score`,
        headers,
        payload: { teamId: team.id, points: 5, reason: 'Audit adjustment' },
      });

      const res = await ctx.app.inject({
        method: 'GET',
        url: `/api/events/${slug}/audit`,
        headers,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        entries: Array<{
          id: number;
          createdAt: string;
          actor: string;
          action: string;
          entityType: string;
          entityId: string | null;
          before: unknown;
          after: unknown;
        }>;
        total: number;
      };
      expect(body.total).toBeGreaterThanOrEqual(2);
      expect(body.entries.length).toBeGreaterThanOrEqual(2);
      const entry = body.entries[0];
      expect(entry.id).toBeGreaterThan(0);
      expect(entry.createdAt).toMatch(/^\d{4}-/);
      // actor는 문자열로 정규화된다 (보안 라운드3 픽스 — 프론트 ReactNode 렌더)
      expect(typeof entry.actor).toBe('string');
      expect(entry.actor).toBe('Test User');
      expect(entry.action).toBeTruthy();
      expect(entry.entityType).toBeTruthy();
      expect('entityId' in entry).toBe(true);
      // 최신순 (첫 엔트리가 가장 최근 액션)
      expect(body.entries[0].action).toBe('admin.score_adjusted');

      // action 필터
      const filtered = await ctx.app.inject({
        method: 'GET',
        url: `/api/events/${slug}/audit?action=announcement`,
        headers,
      });
      const filteredBody = filtered.json() as { entries: Array<{ action: string }> };
      expect(filteredBody.entries.length).toBeGreaterThanOrEqual(1);
      for (const e of filteredBody.entries) {
        expect(e.action).toContain('announcement');
      }

      // actor 필터 (사용자 id) — 이 이벤트의 모든 감사는 organizer가 쓴 것이므로
      // 필터 결과 총점이 무필터 총점과 일치해야 한다
      const byActor = await ctx.app.inject({
        method: 'GET',
        url: `/api/events/${slug}/audit?actor=${userId}`,
        headers,
      });
      const byActorBody = byActor.json() as {
        entries: Array<{ actor: string }>;
        total: number;
      };
      expect(byActorBody.total).toBe(body.total);
      expect(byActorBody.entries.length).toBeGreaterThanOrEqual(1);
      for (const e of byActorBody.entries) {
        expect(typeof e.actor).toBe('string');
      }

      // 페이지네이션
      const page = await ctx.app.inject({
        method: 'GET',
        url: `/api/events/${slug}/audit?limit=1&offset=1`,
        headers,
      });
      const pageBody = page.json() as { entries: Array<{ id: number }> };
      expect(pageBody.entries).toHaveLength(1);
      expect(pageBody.entries[0].id).not.toBe(body.entries[0].id);
    });

    it('미인증 → 401, 비라이터 → 403, 없는 이벤트 → 404', async () => {
      const anon = await ctx.app.inject({
        method: 'GET',
        url: `/api/events/${randomUUID().slice(0, 8)}/audit`,
      });
      expect(anon.statusCode).toBe(401);

      const { slug, headers } = await freshEvent('aud2');
      // 보안 라운드3 픽스 #1 — 감사 조회는 organizer/admin 전용
      const player = await registerUser(ctx.app);
      const forbidden = await ctx.app.inject({
        method: 'GET',
        url: `/api/events/${slug}/audit`,
        headers: player.headers,
      });
      expect(forbidden.statusCode).toBe(403);

      const missing = await ctx.app.inject({
        method: 'GET',
        url: `/api/events/no-such-event-${randomUUID().slice(0, 6)}/audit`,
        headers,
      });
      expect(missing.statusCode).toBe(404);
    });
  });

  // ── SHOULD #6: Prometheus 메트릭 ────────────────────────

  describe('GET /metrics', () => {
    it('메트릭 노출 — HTTP 히스토그램/카운터 + 커스텀 카운터 + 게이지', async () => {
      const { slug, headers } = await freshEvent('met');
      const team = await createTeam(ctx.app, headers, slug, 'Metrics Team');
      await createChallenge(ctx.app, headers, slug, {
        slug: 'metrics-chal',
        title: 'Metrics Challenge',
        description: 'Challenge for metrics test',
        category: 'web',
        points: 100,
        config: { flag: { type: 'static', value: 'FLAGSTORM{METRICS}' } },
      });
      // 정답 제출 — submissions_total + scoring_events_total 증가 유도
      const submit = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges/metrics-chal/submit`,
        headers,
        payload: {
          idempotencyKey: `met-${randomUUID().slice(0, 8)}`,
          payload: 'FLAGSTORM{METRICS}',
        },
      });
      expect(submit.statusCode).toBe(200);

      const res = await ctx.app.inject({ method: 'GET', url: '/metrics' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/plain');
      const body = res.body;
      expect(body).toContain('http_request_duration_seconds');
      expect(body).toContain('http_requests_total');
      expect(body).toContain('submissions_total');
      expect(body).toContain('scoring_events_total');
      expect(body).toContain('active_teams');
      // 이번 테스트의 제출이 카운터에 반영되었는지 (이벤트 라벨)
      expect(body).toContain(`submissions_total{event="${slug}"}`);
      expect(body).toContain('scoring_events_total{type="FLAG_SOLVED"}');
      // 활동 팀 게이지 — 제출한 팀이 1 이상
      expect(body).toMatch(/active_teams (\d+)/);
      const gaugeMatch = body.match(/active_teams (\d+)/);
      expect(Number(gaugeMatch?.[1])).toBeGreaterThanOrEqual(1);
      expect(team.id).toBeTruthy();
    });

    it('비인증 접근 허용 (문서화된 결정)', async () => {
      const res = await ctx.app.inject({ method: 'GET', url: '/metrics' });
      expect(res.statusCode).toBe(200);
    });
  });

  // ── SHOULD #5: 백업/복구 ────────────────────────────────

  describe('백업/복구', () => {
    it('백업 생성 → 목록 → 복원 (멱등 재수입)', async () => {
      const { slug, headers } = await freshEvent('bak');
      await createChallenge(ctx.app, headers, slug, {
        slug: 'bak-chal-a',
        title: 'Backup Chal A',
        description: 'First backup challenge',
        category: 'web',
        points: 100,
      });
      await createChallenge(ctx.app, headers, slug, {
        slug: 'bak-chal-b',
        title: 'Backup Chal B',
        description: 'Second backup challenge',
        category: 'crypto',
        points: 200,
      });

      // 백업 생성
      const backup = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/backup`,
        headers,
        payload: { label: 'pre-launch snapshot' },
      });
      expect(backup.statusCode).toBe(201);
      const snapshot = (backup.json() as { snapshot: { id: string; sizeBytes: number; payload: { challenges: unknown[] } } }).snapshot;
      expect(snapshot.id).toBeTruthy();
      expect(snapshot.sizeBytes).toBeGreaterThan(0);
      expect(snapshot.payload.challenges).toHaveLength(2);

      // 목록 — 최신순
      const list = await ctx.app.inject({
        method: 'GET',
        url: `/api/events/${slug}/backups`,
        headers,
      });
      expect(list.statusCode).toBe(200);
      const snapshots = (list.json() as { snapshots: Array<{ id: string }> }).snapshots;
      expect(snapshots.length).toBeGreaterThanOrEqual(1);
      expect(snapshots[0].id).toBe(snapshot.id);

      // 상태 변경 — 이벤트 이름 수정 + 새 문제 추가
      await ctx.app.inject({
        method: 'PATCH',
        url: `/api/events/${slug}`,
        headers,
        payload: { name: 'Renamed Event' },
      });
      await createChallenge(ctx.app, headers, slug, {
        slug: 'bak-chal-c',
        title: 'Post Backup Chal',
        description: 'Added after backup',
        category: 'pwn',
        points: 300,
      });

      // 복원 — 스냅샷 시점 상태로 재수렴 (이벤트 이름 복구, 문제 upsert)
      const restore = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/restore`,
        headers,
        payload: { snapshotId: snapshot.id },
      });
      expect(restore.statusCode).toBe(200);
      const restored = restore.json() as { imported: number; updated: number; skipped: number };
      expect(restored.skipped).toBe(0);
      expect(restored.imported + restored.updated).toBe(2);

      const eventRow = await ctx.db.query.events.findFirst({
        where: eq(events.slug, slug),
      });
      expect(eventRow!.name).toBe(`Event ${slug}`); // 스냅샷 시점 이름으로 복구

      // 멱등 — 같은 스냅샷 재복원은 updated로 수렴 (새 행 없음)
      const restore2 = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/restore`,
        headers,
        payload: { snapshotId: snapshot.id },
      });
      expect(restore2.statusCode).toBe(200);
      const restored2 = restore2.json() as { imported: number; updated: number };
      expect(restored2.imported).toBe(0);
      expect(restored2.updated).toBe(2);

      // 감사 기록
      const auditRows = await ctx.db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.eventId, eventRow!.id),
            eq(auditLog.action, 'backup.restored'),
          ),
        );
      expect(auditRows.length).toBe(2);
    });

    it('백업 v2 (H2) — 채점 원장/제출 행을 payload에 캡처하고 복원한다', async () => {
      const { slug, headers } = await freshEvent('bakv2');
      await createChallenge(ctx.app, headers, slug, {
        slug: 'v2-chal',
        title: 'V2 Challenge',
        description: 'Challenge with a static flag',
        category: 'web',
        points: 100,
        config: { flag: { type: 'static', value: 'FLAGSTORM{v2-backup}' } },
      });
      await createTeam(ctx.app, headers, slug, 'V2 Team');

      // 정답 제출 — 제출 행 + 채점 이벤트(원장) 생성
      const submit = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges/v2-chal/submit`,
        headers,
        payload: {
          idempotencyKey: 'v2-sub-1',
          payload: 'FLAGSTORM{v2-backup}',
        },
      });
      expect(submit.statusCode).toBe(200);

      // 백업 — payload에 채점 데이터 포함 (schemaVersion 2)
      const backup = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/backup`,
        headers,
        payload: {},
      });
      expect(backup.statusCode).toBe(201);
      const snapshot = (
        backup.json() as {
          snapshot: {
            id: string;
            payload: {
              schemaVersion: number;
              scoringEvents: Array<{ type: string; idempotencyKey: string }>;
              submissions: Array<{ idempotencyKey: string }>;
            };
          };
        }
      ).snapshot;
      expect(snapshot.payload.schemaVersion).toBe(2);
      expect(snapshot.payload.scoringEvents.length).toBeGreaterThanOrEqual(1);
      expect(
        snapshot.payload.scoringEvents.some((se) => se.type === 'FLAG_SOLVED'),
      ).toBe(true);
      expect(snapshot.payload.submissions).toHaveLength(1);

      // 복원 — 멱등 수렴 (채점 데이터는 기존 행 보존: existing/imported 집계)
      const restore = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/restore`,
        headers,
        payload: { snapshotId: snapshot.id },
      });
      expect(restore.statusCode).toBe(200);
      const restored = restore.json() as {
        scoringEvents: { imported: number; existing: number; skipped: number };
        submissions: { imported: number; existing: number; skipped: number };
      };
      expect(
        restored.scoringEvents.imported + restored.scoringEvents.existing,
      ).toBeGreaterThanOrEqual(1);
      expect(
        restored.submissions.imported + restored.submissions.existing,
      ).toBe(1);
      expect(restored.submissions.skipped).toBe(0);
    });

    it('권한 — 미승격 사용자 403, 다른 이벤트 스냅샷 404', async () => {
      const { slug, headers } = await freshEvent('bak2');
      const backup = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/backup`,
        headers,
        payload: {},
      });
      expect(backup.statusCode).toBe(201);
      const snapshotId = (backup.json() as { snapshot: { id: string } }).snapshot.id;

      const player = await registerUser(ctx.app);
      const forbidden = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/backup`,
        headers: player.headers,
        payload: {},
      });
      expect(forbidden.statusCode).toBe(403);

      // 다른 이벤트의 스냅샷을 이 이벤트에서 복원 → 404
      const other = await freshEvent('bak3');
      const crossRestore = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${other.slug}/restore`,
        headers: other.headers,
        payload: { snapshotId },
      });
      expect(crossRestore.statusCode).toBe(404);
    });
  });

  // ── SHOULD #8: 이벤트 JSON import ───────────────────────

  describe('POST /api/events/:slug/import', () => {
    it('멱등 upsert — 객체 json 생성 → 재수입은 updated로 수렴', async () => {
      const { slug, headers } = await freshEvent('imp');
      const json = {
        schemaVersion: 1,
        event: { name: 'Imported Event Name' },
        challenges: [
          {
            slug: 'imported-web',
            title: 'Imported Web',
            category: 'web',
            points: 150,
          },
          {
            slug: 'imported-crypto',
            title: 'Imported Crypto',
            description: 'A crypto challenge',
            category: 'crypto',
            points: 250,
            config: { flag: { type: 'static', value: 'FLAGSTORM{IMPORTED}' } },
          },
        ],
        teams: [{ name: 'Imported Team' }],
      };

      const first = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/import`,
        headers,
        payload: { json },
      });
      expect(first.statusCode).toBe(200);
      const firstBody = first.json() as {
        imported: number;
        updated: number;
        skipped: number;
        upserted: Array<{ slug: string; action: string }>;
        event: { slug: string; updated: boolean };
      };
      expect(firstBody.imported).toBe(2);
      expect(firstBody.updated).toBe(0);
      expect(firstBody.skipped).toBe(0);
      expect(firstBody.upserted).toHaveLength(2);
      expect(firstBody.upserted.every((u) => u.action === 'created')).toBe(true);
      expect(firstBody.event.updated).toBe(true);

      // 재수입 — 같은 결과 수렴 (중복 행 없음)
      const second = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/import`,
        headers,
        payload: { json },
      });
      expect(second.statusCode).toBe(200);
      const secondBody = second.json() as {
        imported: number;
        updated: number;
        upserted: Array<{ slug: string; action: string }>;
      };
      expect(secondBody.imported).toBe(0);
      expect(secondBody.updated).toBe(2);
      expect(secondBody.upserted.every((u) => u.action === 'updated')).toBe(true);

      const challengeRows = await ctx.db
        .select({ slug: challenges.slug })
        .from(challenges)
        .where(eq(challenges.eventId, (await ctx.db.query.events.findFirst({ where: eq(events.slug, slug) }))!.id));
      expect(challengeRows.filter((c) => c.slug.startsWith('imported-'))).toHaveLength(2);

      // 팀도 upsert됨
      const teamRows = await ctx.db
        .select({ slug: teams.slug })
        .from(teams)
        .where(eq(teams.eventId, (await ctx.db.query.events.findFirst({ where: eq(events.slug, slug) }))!.id));
      expect(teamRows.some((t) => t.slug === 'imported-team')).toBe(true);
    });

    it('스키마 강화 — 잘못된 event.modes는 400, 잘못된 문제 슬러그는 skipped', async () => {
      const { slug, headers } = await freshEvent('imp-val');

      // event.modes가 CompetitionMode 열거형이 아니면 400 (전체 거부)
      const badModes = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/import`,
        headers,
        payload: {
          json: { event: { modes: ['jeopardy', 'not_a_real_mode'] } },
        },
      });
      expect(badModes.statusCode).toBe(400);

      // 문제 슬러그가 API 계약 정규식(^[a-z0-9-]{1,60}$)에 맞지 않으면
      // 항목 단위 스킵 (나머지는 import됨 — 부분 수렴)
      const mixed = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/import`,
        headers,
        payload: {
          json: {
            challenges: [
              { slug: 'valid-slug', title: 'Valid', category: 'web' },
              { slug: 'Invalid Slug!', title: 'Bad', category: 'web' },
              { slug: 'UPPERCASE', title: 'Bad', category: 'web' },
            ],
          },
        },
      });
      expect(mixed.statusCode).toBe(200);
      const mixedBody = mixed.json() as {
        imported: number;
        skipped: number;
        upserted: Array<{ slug: string }>;
      };
      expect(mixedBody.imported).toBe(1);
      expect(mixedBody.skipped).toBe(2);
      expect(mixedBody.upserted.map((u) => u.slug)).toEqual(['valid-slug']);
    });

    it('제공된 joinCode — 유니크면 수용, 충돌은 400 + 트랜잭션 롤백', async () => {
      const { slug, headers } = await freshEvent('imp-jc');
      // 테스트 DB는 실행 간 공유된다 — 고정 코드는 이전 실행 잔여 데이터와
      // 충돌할 수 있으므로 실행별 랜덤 코드를 사용한다 (join_code 전역 유니크).
      const run = randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();
      const codeA = `${run}A`;
      const codeB = `${run}B`;
      const codeC = `${run}C`;
      const codeEF = `${run}D`;

      // 제공 joinCode 2건 import — 수용 + 영속 확인
      const first = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/import`,
        headers,
        payload: {
          json: {
            teams: [
              { name: 'Code Team A', joinCode: codeA },
              { name: 'Code Team B', joinCode: codeB },
            ],
          },
        },
      });
      expect(first.statusCode).toBe(200);
      expect(
        (first.json() as { teamUpserts: { created: number } }).teamUpserts
          .created,
      ).toBe(2);

      const eventRow = await ctx.db.query.events.findFirst({
        where: eq(events.slug, slug),
      });
      const teamA = await ctx.db.query.teams.findFirst({
        where: and(
          eq(teams.eventId, eventRow!.id),
          eq(teams.slug, 'code-team-a'),
        ),
      });
      expect(teamA!.joinCode).toBe(codeA); // 제공 코드가 그대로 영속

      // 기존 코드 충돌 + 페이로드 내 신규 팀 → 400, 전체 롤백 (Team C 미생성)
      const second = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/import`,
        headers,
        payload: {
          json: {
            teams: [
              { name: 'Code Team C', joinCode: codeC }, // 신규 — OK
              { name: 'Code Team D', joinCode: codeA }, // Team A와 충돌 → 400
            ],
          },
        },
      });
      expect(second.statusCode).toBe(400);

      // 페이로드 내 중복 코드 (같은 코드로 신규 팀 2개) → 400
      const third = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/import`,
        headers,
        payload: {
          json: {
            teams: [
              { name: 'Dup Team E', joinCode: codeEF },
              { name: 'Dup Team F', joinCode: codeEF }, // 페이로드 내 중복
            ],
          },
        },
      });
      expect(third.statusCode).toBe(400);

      // 롤백 확인 — 충돌/중복 시도의 팀(C/D/E/F)은 아무것도 생성되지 않음
      const teamSlugs = await ctx.db
        .select({ slug: teams.slug })
        .from(teams)
        .where(eq(teams.eventId, eventRow!.id));
      const slugs = teamSlugs.map((t) => t.slug);
      expect(slugs).toContain('code-team-a');
      expect(slugs).toContain('code-team-b');
      for (const missing of ['code-team-c', 'code-team-d', 'dup-team-e', 'dup-team-f']) {
        expect(slugs).not.toContain(missing);
      }
    });

    it('문자열 json Accept + 잘못된 입력 400', async () => {
      const { slug, headers } = await freshEvent('imp2');
      const asString = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/import`,
        headers,
        payload: {
          json: JSON.stringify({
            challenges: [{ slug: 'string-json-chal', title: 'String JSON' }],
          }),
        },
      });
      expect(asString.statusCode).toBe(200);
      expect((asString.json() as { imported: number }).imported).toBe(1);

      const badJson = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/import`,
        headers,
        payload: { json: '{not valid json' },
      });
      expect(badJson.statusCode).toBe(400);

      const slugMismatch = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/import`,
        headers,
        payload: { json: { event: { slug: 'a-different-slug' } } },
      });
      expect(slugMismatch.statusCode).toBe(400);

      const noBody = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/import`,
        headers,
        payload: {},
      });
      expect(noBody.statusCode).toBe(400);
    });

    it('권한 — 미승격 사용자 403', async () => {
      const { slug } = await freshEvent('imp3');
      const player = await registerUser(ctx.app);
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/import`,
        headers: player.headers,
        payload: { json: { challenges: [] } },
      });
      expect(res.statusCode).toBe(403);
    });
  });

  // ── SHOULD #11: 역할 승격 ───────────────────────────────

  describe('PATCH /api/admin/users/:userId', () => {
    it("'writer'는 'author' 별칭으로 매핑 + 감사 기록", async () => {
      const { userId } = await freshEvent('role');
      const organizer = await registerUser(ctx.app);
      await promoteToOrganizer(ctx.db, organizer.id);

      const res = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${userId}`,
        headers: organizer.headers,
        payload: { role: 'writer' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { user: { id: string; role: string } };
      expect(body.user.id).toBe(userId);
      expect(body.user.role).toBe('author'); // writer → author 별칭

      const row = await ctx.db.query.users.findFirst({
        where: eq(users.id, userId),
      });
      expect(row!.role).toBe('author');

      const auditRows = await ctx.db
        .select({ action: auditLog.action, after: auditLog.after })
        .from(auditLog)
        .where(eq(auditLog.action, 'user.role_changed'));
      expect(auditRows.length).toBeGreaterThanOrEqual(1);
      const entry = auditRows.find((r) =>
        (r.after as { userId?: string })?.userId === userId,
      );
      expect(entry).toBeTruthy();
      expect((entry!.after as { role: string }).role).toBe('author');
    });

    it('모든 역할 값 허용 + 검증 실패 400 + 없는 사용자 404', async () => {
      const organizer = await registerUser(ctx.app);
      await promoteToOrganizer(ctx.db, organizer.id);

      for (const role of ['player', 'organizer', 'admin']) {
        const target = await registerUser(ctx.app);
        const res = await ctx.app.inject({
          method: 'PATCH',
          url: `/api/admin/users/${target.id}`,
          headers: organizer.headers,
          payload: { role },
        });
        expect(res.statusCode).toBe(200);
        expect((res.json() as { user: { role: string } }).user.role).toBe(role);
      }

      const badRole = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${organizer.id}`,
        headers: organizer.headers,
        payload: { role: 'superuser' },
      });
      expect(badRole.statusCode).toBe(400);

      const missing = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${randomUUID()}`,
        headers: organizer.headers,
        payload: { role: 'admin' },
      });
      expect(missing.statusCode).toBe(404);
    });

    it('권한 — 미승격 사용자 403, 미인증 401', async () => {
      const { userId } = await freshEvent('role2');
      const player = await registerUser(ctx.app);
      const forbidden = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${userId}`,
        headers: player.headers,
        payload: { role: 'organizer' },
      });
      expect(forbidden.statusCode).toBe(403);

      const anon = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${userId}`,
        payload: { role: 'organizer' },
      });
      expect(anon.statusCode).toBe(401);
    });
  });

  // ── 사용자 목록 (UserRoleManager 의존 — GET /api/admin/users) ──

  describe('GET /api/admin/users', () => {
    it('organizer — 전체 사용자 목록 {users: [...]} (필드 확인)', async () => {
      const organizer = await registerUser(ctx.app);
      await promoteToOrganizer(ctx.db, organizer.id);
      const target = await registerUser(ctx.app, { displayName: 'List Target' });

      const res = await ctx.app.inject({
        method: 'GET',
        url: '/api/admin/users',
        headers: organizer.headers,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        users: Array<{
          id: string;
          email: string;
          displayName: string;
          role: string;
          createdAt: string;
        }>;
      };
      expect(Array.isArray(body.users)).toBe(true);
      const listed = body.users.find((u) => u.id === target.id);
      expect(listed).toBeTruthy();
      expect(listed!.email).toBe(target.email);
      expect(listed!.displayName).toBe('List Target');
      expect(listed!.role).toBe('player');
      expect(listed!.createdAt).toMatch(/^\d{4}-/);
    });

    it('권한 — 미승격 사용자 403, 미인증 401', async () => {
      const player = await registerUser(ctx.app);
      const forbidden = await ctx.app.inject({
        method: 'GET',
        url: '/api/admin/users',
        headers: player.headers,
      });
      expect(forbidden.statusCode).toBe(403);

      const anon = await ctx.app.inject({ method: 'GET', url: '/api/admin/users' });
      expect(anon.statusCode).toBe(401);
    });
  });

  // ── 문제 대량 import (BulkChallengeImport 의존) ──────────

  describe('POST /api/events/:slug/challenges/import', () => {
    it('slug 기준 멱등 upsert — 생성 → 재수입은 updated로 수렴', async () => {
      const { slug, headers } = await freshEvent('bchi');
      const bulkChallenges = [
        {
          slug: 'bulk-web-1',
          title: 'Bulk Web One',
          description: 'First bulk imported challenge',
          category: 'web',
          points: 100,
        },
        {
          slug: 'bulk-crypto-1',
          title: 'Bulk Crypto One',
          description: 'Second bulk imported challenge',
          category: 'crypto',
          points: 250,
          config: { flag: { type: 'static', value: 'FLAGSTORM{BULK}' } },
        },
      ];

      const first = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges/import`,
        headers,
        payload: { challenges: bulkChallenges },
      });
      expect(first.statusCode).toBe(200);
      const firstBody = first.json() as {
        imported: number;
        skipped: number;
        upserted: Array<{ slug: string; action: string }>;
      };
      expect(firstBody.imported).toBe(2);
      expect(firstBody.skipped).toBe(0);
      expect(firstBody.upserted).toHaveLength(2);
      expect(firstBody.upserted.every((u) => u.action === 'created')).toBe(true);

      // 재수입 — 동일 slug는 updated (중복 행 없음)
      const second = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges/import`,
        headers,
        payload: { challenges: bulkChallenges },
      });
      expect(second.statusCode).toBe(200);
      const secondBody = second.json() as {
        imported: number;
        skipped: number;
        upserted: Array<{ slug: string; action: string }>;
      };
      expect(secondBody.imported).toBe(0);
      expect(secondBody.upserted.every((u) => u.action === 'updated')).toBe(true);

      const eventRow = await ctx.db.query.events.findFirst({
        where: eq(events.slug, slug),
      });
      const rows = await ctx.db
        .select({ slug: challenges.slug })
        .from(challenges)
        .where(eq(challenges.eventId, eventRow!.id));
      expect(rows.filter((c) => c.slug.startsWith('bulk-'))).toHaveLength(2);
    });

    it('검증 실패 항목은 skipped, 잘못된 본문은 400', async () => {
      const { slug, headers } = await freshEvent('bchi2');
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges/import`,
        headers,
        payload: {
          challenges: [
            { slug: 'bulk-valid', title: 'Valid One' },
            { title: 'Missing slug' }, // slug 없음 → skipped
            'not-an-object', // 객체 아님 → skipped
            { slug: 'bulk-valid-2', title: 'Valid Two', points: 150 },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        imported: number;
        skipped: number;
        upserted: Array<{ slug: string }>;
      };
      expect(body.imported).toBe(2);
      expect(body.skipped).toBe(2);
      expect(body.upserted.map((u) => u.slug).sort()).toEqual([
        'bulk-valid',
        'bulk-valid-2',
      ]);

      const badBody = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges/import`,
        headers,
        payload: { challenges: 'not-an-array' },
      });
      expect(badBody.statusCode).toBe(400);
    });

    it('권한 — 미승격 사용자 403', async () => {
      const { slug } = await freshEvent('bchi3');
      const player = await registerUser(ctx.app);
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges/import`,
        headers: player.headers,
        payload: { challenges: [{ slug: 'x', title: 'Y' }] },
      });
      expect(res.statusCode).toBe(403);
    });
  });

  // ── SHOULD #7: 통계 대시보드 백엔드 ─────────────────────

  describe('GET /api/events/:slug/stats', () => {
    it('제출 강도/풀이율/카테고리 분포 집계', async () => {
      const { slug, headers } = await freshEvent('sta');
      await createChallenge(ctx.app, headers, slug, {
        slug: 'stats-web',
        title: 'Stats Web',
        description: 'Web stats challenge',
        category: 'web',
        points: 100,
      });
      await createChallenge(ctx.app, headers, slug, {
        slug: 'stats-crypto',
        title: 'Stats Crypto',
        description: 'Crypto stats challenge',
        category: 'crypto',
        points: 200,
      });
      const team = await createTeam(ctx.app, headers, slug, 'Stats Team');

      // 정답 1건 (stats-web) + 오답 1건 (stats-crypto)
      const correct = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges/stats-web/submit`,
        headers,
        payload: {
          idempotencyKey: `sta-c-${randomUUID().slice(0, 8)}`,
          payload: 'FLAGSTORM{changeme}',
        },
      });
      expect(correct.statusCode).toBe(200);
      const wrong = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/challenges/stats-crypto/submit`,
        headers,
        payload: {
          idempotencyKey: `sta-w-${randomUUID().slice(0, 8)}`,
          payload: 'WRONG-FLAG',
        },
      });
      expect(wrong.statusCode).toBe(200);

      const res = await ctx.app.inject({
        method: 'GET',
        url: `/api/events/${slug}/stats`,
        headers,
      });
      expect(res.statusCode).toBe(200);
      const stats = res.json() as {
        submissionIntensity: Array<{ bucket: string; count: number }>;
        solveRate: {
          overall: number;
          byChallenge: Array<{
            challengeId: string;
            title: string;
            attempts: number;
            solves: number;
            rate: number;
          }>;
        };
        categoryDistribution: Array<{
          category: string;
          challengeCount: number;
          solveCount: number;
        }>;
      };

      // 제출 강도 — 시간 버킷 1개에 제출 2건
      expect(stats.submissionIntensity.length).toBeGreaterThanOrEqual(1);
      expect(
        stats.submissionIntensity.reduce((s, b) => s + b.count, 0),
      ).toBe(2);
      expect(stats.submissionIntensity[0].bucket).toMatch(/^\d{4}-/);

      // 풀이율 — 전체 1/2, 문제별 집계
      expect(stats.solveRate.overall).toBe(0.5);
      expect(stats.solveRate.byChallenge).toHaveLength(2);
      const web = stats.solveRate.byChallenge.find((c) => c.title === 'Stats Web');
      const crypto = stats.solveRate.byChallenge.find(
        (c) => c.title === 'Stats Crypto',
      );
      expect(web!.attempts).toBe(1);
      expect(web!.solves).toBe(1);
      expect(web!.rate).toBe(1);
      expect(crypto!.attempts).toBe(1);
      expect(crypto!.solves).toBe(0);
      expect(crypto!.rate).toBe(0);

      // 카테고리 분포 — web 1문제/1솔브, crypto 1문제/0솔브
      const webCat = stats.categoryDistribution.find((c) => c.category === 'web');
      const cryptoCat = stats.categoryDistribution.find(
        (c) => c.category === 'crypto',
      );
      expect(webCat!.challengeCount).toBe(1);
      expect(webCat!.solveCount).toBe(1);
      expect(cryptoCat!.challengeCount).toBe(1);
      expect(cryptoCat!.solveCount).toBe(0);
      expect(team.id).toBeTruthy();
    });

    it('미인증 → 401', async () => {
      const { slug } = await freshEvent('sta2');
      const res = await ctx.app.inject({
        method: 'GET',
        url: `/api/events/${slug}/stats`,
      });
      expect(res.statusCode).toBe(401);
    });
  });
});