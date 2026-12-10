/**
 * buildApp 라우트 등록 검증 — M2/M3/M4/M5 모드 라우트가 프로덕션 앱 팩토리에
 * 등록된다 (통합 항목: app.ts register 확장 — phases/rules/ranges/training).
 * 라우트 동작 자체는 각 모드 테스트(hybrid-flow, services, hills 등)가 검증하고,
 * 여기서는 등록(배선)만 확인한다.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { buildApp, type AppDeps } from '../src/app.js';
import { createDb, type Db } from '../src/db/client.js';
import { LedgerStore } from '../src/ledger/store.js';
import { mapScoringEvent } from '../src/api/mappers.js';
import {
  FakeJeopardyEngine,
  FakeLeaderboard,
  FakePublisher,
  createFakeRulesEvaluator,
} from './fakes.js';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './infra.js';

describe('buildApp 라우트 등록 (M2/M3/M4/M5 통합)', () => {
  let app: ReturnType<typeof buildApp>;
  let db: Db;
  let redis: Redis;

  beforeAll(async () => {
    db = createDb(TEST_DATABASE_URL);
    redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 3 });
    const ledgerStore = new LedgerStore(db);
    const deps: AppDeps = {
      db,
      redis,
      ledger: {
        append: async (drafts) =>
          (await ledgerStore.append(drafts)).map(mapScoringEvent),
      },
      jeopardyEngine: new FakeJeopardyEngine(),
      rulesEvaluator: createFakeRulesEvaluator(),
      publisher: new FakePublisher(),
      leaderboard: new FakeLeaderboard(),
    };
    app = buildApp(deps, {
      sessionSecret: 'test-session-secret-0123456789',
      eventFlagSecret: 'test-event-flag-secret-123456',
      logLevel: 'silent',
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    redis.disconnect();
    await db.$client.end();
  });

  const expectedRoutes: Array<{
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    url: string;
    label: string;
  }> = [
    // M1 기본 (회귀 방지)
    { method: 'GET', url: '/api/events/:slug', label: 'M1 events' },
    // M2 Attack & Defense
    { method: 'POST', url: '/api/events/:slug/services', label: 'M2 services' },
    {
      method: 'POST',
      url: '/api/events/:slug/services/:id/attacks',
      label: 'M2 attacks',
    },
    {
      method: 'POST',
      url: '/api/events/:slug/services/:id/restart',
      label: 'M2 restart',
    },
    // M3 King of the Hill
    { method: 'GET', url: '/api/events/:slug/hills', label: 'M3 hills list' },
    {
      method: 'POST',
      url: '/api/events/:slug/hills/:hillId/capture',
      label: 'M3 capture',
    },
    // M4 하이브리드 페이즈 / 규칙
    { method: 'GET', url: '/api/events/:slug/phases', label: 'M4 phases list' },
    {
      method: 'POST',
      url: '/api/events/:slug/phases/:phaseId/transition',
      label: 'M4 phase transition',
    },
    {
      method: 'POST',
      url: '/api/events/:slug/rules/simulate',
      label: 'M4 rules simulate',
    },
    // M5 사이버 레인지 / 트레이닝
    {
      method: 'GET',
      url: '/api/events/:slug/range/templates',
      label: 'M5 range templates',
    },
    {
      method: 'POST',
      url: '/api/events/:slug/range/environments',
      label: 'M5 range environments',
    },
    {
      method: 'POST',
      url: '/api/range/environments/:id/actions',
      label: 'M5 range actions',
    },
    {
      method: 'GET',
      url: '/api/events/:slug/training/paths',
      label: 'M5 training paths',
    },
    { method: 'GET', url: '/api/training/badges', label: 'M5 training badges' },
    // 운영자 도구 + 관측성 (최종 제품 리뷰 MUST/SHOULD — server-ops-backend)
    {
      method: 'POST',
      url: '/api/events/:slug/admin/adjust-score',
      label: 'Ops score adjustment',
    },
    { method: 'GET', url: '/api/events/:slug/audit', label: 'Ops audit query' },
    {
      method: 'POST',
      url: '/api/events/:slug/backup',
      label: 'Ops backup create',
    },
    {
      method: 'GET',
      url: '/api/events/:slug/backups',
      label: 'Ops backup list',
    },
    {
      method: 'POST',
      url: '/api/events/:slug/restore',
      label: 'Ops backup restore',
    },
    {
      method: 'POST',
      url: '/api/events/:slug/import',
      label: 'Ops event import',
    },
    {
      method: 'POST',
      url: '/api/events/:slug/challenges/import',
      label: 'Ops bulk challenge import',
    },
    {
      method: 'GET',
      url: '/api/admin/users',
      label: 'Ops users list',
    },
    { method: 'GET', url: '/api/events/:slug/stats', label: 'Ops stats dashboard' },
    {
      method: 'PATCH',
      url: '/api/admin/users/:userId',
      label: 'Ops role promotion',
    },
    { method: 'GET', url: '/metrics', label: 'Observability metrics' },
  ];

  it.each(expectedRoutes)('$label — $method $url 등록됨', ({ method, url }) => {
    expect(app.hasRoute({ method, url })).toBe(true);
  });

  it('중복 등록 없음 — ready()가 FST_ERR_DUPLICATED_ROUTE 없이 성공', () => {
    // beforeAll의 app.ready() 통과 자체가 검증 — 같은 메서드+경로의 중복
    // 등록이 있으면 ready가 throw한다 (실패 시 여기 도달 전에 실패).
    expect(app.listened).toBeFalsy();
  });

  it('미등록 경로는 false — hasRoute 판별력 확인', () => {
    expect(
      app.hasRoute({ method: 'GET', url: '/api/events/:slug/nonexistent-mode' }),
    ).toBe(false);
  });
});