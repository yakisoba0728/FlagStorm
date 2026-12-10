/**
 * M5 라우트 통합 스모크 — ranges/training 플러그인을 실제 PG + 실제
 * LedgerStore + LocalProvider로 조립해 FR-C1..C4 / FR-T1..T5 핵심 흐름을
 * 검증한다 (스키마 프로모션 + m5-types 재-export 계층의 종단 정합).
 *
 * 검증:
 * - 레인지: 템플릿 CRUD(버저닝) → 환경 생성(spec_snapshot 영속) → 쿼터(409)
 *   → 라이프사이클 액션(start/snapshot) → 목표/점수 뷰
 * - training: 경로 upsert → 진행 advance(solve/reveal XP) → 배지 멱등 부여
 *   → CSV export
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { buildApp, type AppDeps, type LedgerStoreLike } from '../src/app.js';
import { createDb, type Db } from '../src/db/client.js';
import { LedgerStore } from '../src/ledger/store.js';
import { mapScoringEvent } from '../src/api/mappers.js';
import { badges, users } from '../src/db/schema.js';
import { LocalProvider } from '../src/providers/local.js';
import {
  FakeJeopardyEngine,
  FakeLeaderboard,
  FakePublisher,
  createFakeRulesEvaluator,
} from './fakes.js';
import { registerUser, createLiveEvent } from './helpers.js';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './infra.js';

const SUFFIX = randomUUID().slice(0, 8);

let app: FastifyInstance;
let db: Db;
let redis: Redis;
let organizer: Awaited<ReturnType<typeof registerUser>>;
let eventSlug: string;
let challengeId: string;
let templateId: string;
let environmentId: string;

beforeAll(async () => {
  db = createDb(TEST_DATABASE_URL);
  redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 3 });
  const ledgerStore = new LedgerStore(db);
  const ledger: LedgerStoreLike = {
    append: async (drafts) =>
      (await ledgerStore.append(drafts)).map(mapScoringEvent),
  };
  const deps: AppDeps = {
    db,
    redis,
    ledger,
    jeopardyEngine: new FakeJeopardyEngine(),
    rulesEvaluator: createFakeRulesEvaluator(),
    publisher: new FakePublisher(),
    leaderboard: new FakeLeaderboard(),
    // M5: rangesRoutes가 소비하는 선택 프로바이더 (지연 생성/스냅샷) —
    // buildApp이 ranges/training 라우트를 등록하므로 수동 등록은 불필요
    provider: new LocalProvider(),
  };
  app = buildApp(deps, {
    sessionSecret: 'test-session-secret-m5-0123456789',
    eventFlagSecret: 'test-event-flag-secret-m5-0123456',
    logLevel: 'silent',
  });
  await app.ready();

  // organizer 승격 (register 기본값은 player — DB에서 역할 변경, req.user는
  // 요청마다 DB에서 재조회되므로 기존 토큰으로 즉시 반영된다)
  organizer = await registerUser(app);
  await db
    .update(users)
    .set({ role: 'organizer' })
    .where(eq(users.id, organizer.id));
  eventSlug = `m5-routes-${SUFFIX}`;
  // 참고: events.ts의 eventConfigSchema(별도 소유)에 cyberRange/training 섹션이
  // 없으면 설정이 유실된다 — 통합 보고서에 추가 권고 사항으로 기록.
  // 여기서는 기본값(maxConcurrentEnvironments 1)으로 쿼터 경로를 검증한다.
  await createLiveEvent(app, organizer.headers, eventSlug);
  const challenge = await app.inject({
    method: 'POST',
    url: `/api/events/${eventSlug}/challenges`,
    headers: organizer.headers,
    payload: {
      slug: `m5-ch-${SUFFIX}`,
      title: 'M5 Smoke Challenge',
      description: 'smoke',
      category: 'web',
      points: 120,
      config: { flag: { type: 'static', value: 'flag{m5}' }, hints: [] },
    },
  });
  expect(challenge.statusCode).toBe(201);
  challengeId = (challenge.json() as { id: string }).id;
});

afterAll(async () => {
  await app.close();
  redis.disconnect();
  await db.$client.end();
});

describe('M5 레인지 라우트 (FR-C1..C4)', () => {
  it('템플릿 생성 → 버전 1 draft (FR-C1)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/events/${eventSlug}/range/templates`,
      headers: organizer.headers,
      payload: {
        slug: `smoke-stack-${SUFFIX}`,
        name: 'Smoke Stack',
        description: 'smoke template',
        topology: [
          {
            name: 'web',
            image: 'flagstorm/web:latest',
            command: 'node server.js',
            ports: [{ internal: 8080, protocol: 'http' }],
            healthcheck: { type: 'http', path: '/health' },
            resources: { cpu: '1', memoryMb: 512 },
          },
        ],
        quotas: { cpu: '1', memoryMb: 512, diskMb: 1024 },
        objectives: [
          { id: 'obj-deploy', title: 'Deploy web', points: 100, check: { type: 'flag' } },
          { id: 'obj-health', title: 'Stay healthy', points: 50, check: { type: 'health' } },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { id: string; version: number; status: string };
    expect(body.version).toBe(1);
    expect(body.status).toBe('draft');
    templateId = body.id;
  });

  it('템플릿 업데이트 → version 증가 (버저닝, 실행 중 환경 불변)', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/range/templates/${templateId}`,
      headers: organizer.headers,
      payload: { status: 'published', quotas: { cpu: '2', memoryMb: 1024 } },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { version: number; status: string };
    expect(body.version).toBe(2);
    expect(body.status).toBe('published');

    // 게시된 템플릿이 목록에 노출된다
    const list = await app.inject({
      method: 'GET',
      url: `/api/events/${eventSlug}/range/templates`,
    });
    expect(list.statusCode).toBe(200);
    const templates = (list.json() as { templates: Array<{ id: string }> }).templates;
    expect(templates.some((t) => t.id === templateId)).toBe(true);
  });

  it('환경 생성 → spec_snapshot 영속 + 목표 뷰 (FR-C1/C2)', async () => {
    // 팀 생성 (사용자가 captain)
    const team = await app.inject({
      method: 'POST',
      url: `/api/events/${eventSlug}/teams`,
      headers: organizer.headers,
      payload: { name: `Smoke Team ${SUFFIX}` },
    });
    expect(team.statusCode).toBe(201);

    const res = await app.inject({
      method: 'POST',
      url: `/api/events/${eventSlug}/range/environments`,
      headers: organizer.headers,
      payload: { templateSlug: `smoke-stack-${SUFFIX}` },
    });
    expect(res.statusCode).toBe(201);
    const env = res.json() as {
      instance: { id: string; kind: string; status: string };
      template: { id: string; version: number } | null;
      specSnapshot: Record<string, unknown> | null;
      objectives: Array<{ id: string; completed: boolean }>;
      rangeScore: number;
    };
    expect(env.instance.kind).toBe('range');
    expect(env.template?.id).toBe(templateId);
    expect(env.objectives.map((o) => o.id)).toEqual(['obj-deploy', 'obj-health']);
    expect(env.objectives.every((o) => !o.completed)).toBe(true);
    expect(env.rangeScore).toBe(0);
    environmentId = env.instance.id;

    // 버전 고정 스냅샷 — 생성 응답의 뷰는 생성 전 행을 쓰므로(stale row),
    // 재조회로 spec_snapshot 영속을 검증한다 (ALTER 컬럼 종단 검증).
    const re = await app.inject({
      method: 'GET',
      url: `/api/range/environments/${environmentId}`,
      headers: organizer.headers,
    });
    expect(re.statusCode).toBe(200);
    const reEnv = re.json() as { specSnapshot: Record<string, unknown> | null };
    expect(reEnv.specSnapshot).not.toBeNull();
    expect(reEnv.specSnapshot!.spec).toMatchObject({ kind: 'range' });
    expect(reEnv.specSnapshot!.template).toMatchObject({ id: templateId, version: 2 });
  });

  it('쿼터 강제 — 기본 maxConcurrentEnvironments=1 초과 시 409 (FR-C3)', async () => {
    // 기본 쿼터(1)에서 두 번째 환경 → 409 + 감사
    const second = await app.inject({
      method: 'POST',
      url: `/api/events/${eventSlug}/range/environments`,
      headers: organizer.headers,
      payload: { templateSlug: `smoke-stack-${SUFFIX}`, name: 'second-env' },
    });
    expect(second.statusCode).toBe(409);
  });

  it('라이프사이클 액션 — start/snapshot (FR-C2, 감사 + 스냅샷 결과)', async () => {
    const start = await app.inject({
      method: 'POST',
      url: `/api/range/environments/${environmentId}/actions`,
      headers: organizer.headers,
      payload: { action: 'start' },
    });
    expect(start.statusCode).toBe(200);
    const startBody = start.json() as { action: string; environment: { instance: { status: string } } };
    expect(startBody.action).toBe('start');
    // 매니저 미주입 — start는 DB 상태만 'running'으로 전이 (FR-C2 지연 생성 계약)
    expect(startBody.environment.instance.status).toBe('running');

    const snap = await app.inject({
      method: 'POST',
      url: `/api/range/environments/${environmentId}/actions`,
      headers: organizer.headers,
      payload: { action: 'snapshot' },
    });
    expect(snap.statusCode).toBe(200);
    const snapBody = snap.json() as {
      action: string;
      snapshot?: { ref: string; metadata: Record<string, unknown> };
      environment: { specSnapshot: Record<string, unknown> | null };
    };
    expect(snapBody.action).toBe('snapshot');
    // 매니저 미주입 경로 — providerRef가 없어 메타데이터 전용 스냅샷 폴백
    // (프로바이더 snapshotInstance 자체는 providers/snapshot.test.ts에서 검증)
    expect(snapBody.snapshot?.ref).toMatch(/^snapshot:/);
    expect(snapBody.snapshot?.metadata).toMatchObject({ instanceId: environmentId });
    expect(snapBody.snapshot?.metadata.spec).not.toBeNull();

    // 응답 뷰는 액션 전 행(stale row)일 수 있어, lastSnapshot 영속은 재조회로 검증
    // (스냅샷 결과가 instances.spec_snapshot에 병합 저장 — FR-C1 버전 고정)
    const re = await app.inject({
      method: 'GET',
      url: `/api/range/environments/${environmentId}`,
      headers: organizer.headers,
    });
    expect(re.statusCode).toBe(200);
    const reEnv = re.json() as { specSnapshot: Record<string, unknown> | null };
    expect(reEnv.specSnapshot).toMatchObject({ lastSnapshot: snapBody.snapshot });
  });
});

describe('M5 training 라우트 (FR-T1..T5)', () => {
  let pathSlug: string;

  it('학습 경로 upsert — events.config.training.paths (FR-T3)', async () => {
    pathSlug = `smoke-path-${SUFFIX}`;
    const res = await app.inject({
      method: 'POST',
      url: `/api/events/${eventSlug}/training/paths`,
      headers: organizer.headers,
      payload: {
        slug: pathSlug,
        name: 'Smoke Path',
        description: 'smoke training path',
        difficulty: 'beginner',
        challenges: [
          {
            challengeId,
            order: 1,
            solutionReveal: { type: 'after_solve' },
          },
        ],
        xpPolicy: { solveXp: 80, revealXp: 40 },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { path: { slug: string }; paths: Array<{ slug: string }> };
    expect(body.path.slug).toBe(pathSlug);
    expect(body.paths.some((p) => p.slug === pathSlug)).toBe(true);

    // 목록 조회 — 설정에서 zod 검증 후 반환
    const list = await app.inject({
      method: 'GET',
      url: `/api/events/${eventSlug}/training/paths`,
    });
    expect(list.statusCode).toBe(200);
    const paths = (list.json() as { paths: Array<{ slug: string }> }).paths;
    expect(paths.some((p) => p.slug === pathSlug)).toBe(true);
  });

  it('진행 advance — solve XP 80 (xpPolicy), 상태 solved (FR-T1/T5 감쇠 없음)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/training/progress/${pathSlug}/advance`,
      headers: organizer.headers,
      payload: { challengeId, outcome: 'solve', eventSlug },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      row: { status: string; xpAwarded: number; attempts: number };
      xpTotal: number;
      level: { level: number; name: string };
    };
    expect(body.row.status).toBe('solved');
    expect(body.row.xpAwarded).toBe(80); // xpPolicy.solveXp (감쇠 없음)
    expect(body.xpTotal).toBe(80);
    expect(body.level.level).toBe(1); // 80 XP < 100 (Beginner)
  });

  it('진행 advance — reveal 게이팅 통과 후 XP 40 + revealed (FR-T3)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/training/progress/${pathSlug}/advance`,
      headers: organizer.headers,
      payload: { challengeId, outcome: 'reveal', eventSlug },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      row: { status: string; xpAwarded: number; revealedAt: string | null };
      xpTotal: number;
    };
    expect(body.row.status).toBe('revealed');
    expect(body.row.xpAwarded).toBe(120); // 80 + 40 (xpPolicy.revealXp)
    expect(body.row.revealedAt).not.toBeNull();
    expect(body.xpTotal).toBe(120);
  });

  it('배지 멱등 부여 — xp_milestone 기준 충족 시 1회, 재진행 시 재지급 안 함 (FR-T5)', async () => {
    // 배지 정의 직행 시드 (플랫폼 배지, eventId null)
    await db.insert(badges).values({
      slug: `smoke-xp-100-${SUFFIX}`,
      name: 'Smoke XP 100',
      category: 'xp_milestone',
      criteria: { type: 'xp_milestone', xp: 100 },
      eventId: null,
      createdBy: organizer.id,
    });
    const cat = await app.inject({ method: 'GET', url: '/api/training/badges' });
    expect(cat.statusCode).toBe(200);
    const catBody = cat.json() as {
      badges: Array<{ id: string; slug: string }>;
      earned: Array<{ badgeId: string }>;
    };
    const myBadge = catBody.badges.find((b) => b.slug === `smoke-xp-100-${SUFFIX}`);
    expect(myBadge).toBeDefined();

    // 120 XP 보유 — 첫 진행에서 배지 부여 (100 XP 기준 충족)
    const res = await app.inject({
      method: 'POST',
      url: `/api/training/progress/${pathSlug}/advance`,
      headers: organizer.headers,
      payload: { challengeId, outcome: 'attempt', eventSlug },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      newBadges: Array<{ badgeId: string }>;
      badges: Array<{ badgeId: string }>;
      xpTotal: number;
    };
    expect(body.newBadges.map((b) => b.badgeId)).toContain(myBadge!.id);
    expect(body.xpTotal).toBe(120); // attempt는 XP 변화 없음 (감쇠 없음)

    // 멱등 — 재진행해도 같은 배지는 재지급되지 않는다
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/training/progress/${pathSlug}/advance`,
      headers: organizer.headers,
      payload: { challengeId, outcome: 'attempt', eventSlug },
    });
    expect(res2.statusCode).toBe(200);
    const body2 = res2.json() as {
      newBadges: Array<{ badgeId: string }>;
      badges: Array<{ badgeId: string }>;
      xpTotal: number;
    };
    expect(body2.newBadges).toHaveLength(0);
    expect(body2.badges.filter((b) => b.badgeId === myBadge!.id)).toHaveLength(1);
    expect(body2.xpTotal).toBe(120);
  });

  it('진행 내보내기 — CSV (FR-T4, organizer)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/training/export?format=csv`,
      headers: organizer.headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const lines = res.body.trim().split('\n');
    expect(lines[0]).toBe('user,path,challenge,status,attempts,xp,revealed_at');
    expect(lines.some((l) => l.includes(pathSlug) && l.includes('revealed'))).toBe(true);
  });
});