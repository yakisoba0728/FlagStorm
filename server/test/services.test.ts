/**
 * A&D 서비스 API 통합 테스트 — 서비스 CRUD + 재시작 정책 + 공격 제출 채점.
 * 실제 Postgres/Redis(globalSetup 컨테이너) + 실제 LedgerStore + Fake 프로바이더.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type {
  HealthProbeResult,
  InstanceFilter,
  InstanceHandle,
  InstanceSpec,
  RunnerProvider,
} from '../src/providers/index.js';
import { InstanceManager, drizzleInstanceStore } from '../src/providers/index.js';
import type { ProviderKind, ScoringEvent, Service, Team } from '@flagstorm/shared';
import { buildApp, type AppDeps, type LedgerStoreLike } from '../src/app.js';
import { createDb, type Db } from '../src/db/client.js';
import { LedgerStore } from '../src/ledger/store.js';
import { mapScoringEvent } from '../src/api/mappers.js';
import { auditLog, events, instances, services } from '../src/db/schema.js';
import {
  FakeJeopardyEngine,
  FakeLeaderboard,
  FakePublisher,
  createFakeRulesEvaluator,
} from './fakes.js';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './infra.js';
import { createLiveEvent, createTeam, promoteToOrganizer, registerUser } from './helpers.js';

/**
 * 인메모리 RunnerProvider 더블 — 인스턴스 생성/재시작/폐기를 메모리 레지스트리로
 * 시뮬레이션한다 (Docker/자식 프로세스 없이 InstanceManager 통합 경로 검증).
 */
class FakeAdProvider implements RunnerProvider {
  readonly kind: ProviderKind = 'local';
  readonly handles = new Map<string, InstanceHandle>();
  /** 동적 포트 시뮬레이션: 생성마다 엔드포인트가 바뀐다 (Docker 호스트
   *  포트 재할당 동작 패리티 — 재시작 경로 publicHost 갱신 검증용) */
  private createSeq = 0;

  async createInstance(spec: InstanceSpec): Promise<InstanceHandle> {
    const id = `fake-${randomUUID().slice(0, 8)}`;
    const now = new Date();
    const seq = this.createSeq++;
    const handle: InstanceHandle = {
      id,
      spec,
      status: 'running',
      createdAt: now,
      lastAccessedAt: now,
      endpoint: `localhost:${(spec.ports?.[0]?.internal ?? 8080) + seq}`,
    };
    this.handles.set(id, handle);
    return handle;
  }

  async getInstance(id: string): Promise<InstanceHandle | null> {
    return this.handles.get(id) ?? null;
  }

  async listInstances(filter: InstanceFilter = {}): Promise<InstanceHandle[]> {
    let out = [...this.handles.values()];
    if (filter.eventId) out = out.filter((h) => h.spec.eventId === filter.eventId);
    if (filter.teamId) out = out.filter((h) => h.spec.teamId === filter.teamId);
    if (filter.kind) out = out.filter((h) => h.spec.kind === filter.kind);
    if (filter.status) out = out.filter((h) => filter.status!.includes(h.status));
    return out;
  }

  async healthCheck(_id: string): Promise<HealthProbeResult> {
    return { ok: true, status: 200 };
  }

  async restartInstance(id: string): Promise<InstanceHandle> {
    const handle = this.handles.get(id);
    if (!handle) throw new Error(`FakeAdProvider: 인스턴스 없음 ${id}`);
    handle.status = 'running';
    handle.lastAccessedAt = new Date();
    return handle;
  }

  async destroyInstance(id: string): Promise<void> {
    this.handles.delete(id);
  }

  async touchInstance(id: string): Promise<void> {
    const handle = this.handles.get(id);
    if (handle) handle.lastAccessedAt = new Date();
  }
}

interface AdTestContext {
  app: FastifyInstance;
  db: Db;
  redis: Redis;
  publisher: FakePublisher;
  leaderboard: FakeLeaderboard;
  provider: FakeAdProvider;
  close: () => Promise<void>;
}

/** 실제 인프라 + 실제 LedgerStore + Fake 엔진/프로바이더로 buildApp 조립 */
async function buildAdTestApp(): Promise<AdTestContext> {
  const db = createDb(TEST_DATABASE_URL);
  const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 3 });
  const ledgerStore = new LedgerStore(db);
  const ledger: LedgerStoreLike = {
    append: async (drafts) => (await ledgerStore.append(drafts)).map(mapScoringEvent),
  };
  const publisher = new FakePublisher();
  const leaderboard = new FakeLeaderboard();
  const provider = new FakeAdProvider();
  const deps: AppDeps & { instanceManager?: InstanceManager } = {
    db,
    redis,
    ledger,
    jeopardyEngine: new FakeJeopardyEngine(),
    rulesEvaluator: createFakeRulesEvaluator(),
    publisher,
    leaderboard,
    instanceManager: new InstanceManager(provider, drizzleInstanceStore(db)),
  };
  // servicesRoutes는 이제 buildApp이 /api prefix로 등록한다 (중복 등록 금지 —
  // Fastify는 동일 메서드+경로 재등록 시 FST_ERR_DUPLICATED_ROUTE)
  const app = buildApp(deps, {
    sessionSecret: 'test-session-secret-0123456789',
    eventFlagSecret: 'test-event-flag-secret-123456',
    logLevel: 'silent',
  });
  await app.ready();
  return {
    app,
    db,
    redis,
    publisher,
    leaderboard,
    provider,
    close: async () => {
      await app.close();
      redis.disconnect();
      await db.$client.end();
    },
  };
}

describe('A&D 서비스 API', () => {
  let ctx: AdTestContext;

  beforeAll(async () => {
    ctx = await buildAdTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  /** A&D 이벤트 + 팀 조립 — attackDefense 설정 오버라이드 가능 */
  async function freshAdEvent(
    overrides: Record<string, unknown> = {},
  ): Promise<{
    user: Awaited<ReturnType<typeof registerUser>>;
    slug: string;
    team: Team;
  }> {
    const user = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, user.id);
    const slug = `ad-${randomUUID().slice(0, 8)}`;
    await createLiveEvent(ctx.app, user.headers, slug, {
      attackDefense: {
        checkIntervalSec: 30,
        defenseRatePerSec: 1,
        attackWeight: 1,
        defenseWeight: 1,
        restartPolicy: 'unlimited',
        instanceTtl: { idleStopMin: 30, destroyHr: 4 },
        ...overrides,
      },
    });
    const team = await createTeam(ctx.app, user.headers, slug, `team-${slug.slice(3, 9)}`);
    return { user, slug, team };
  }

  async function createService(
    slug: string,
    headers: Record<string, string>,
    payload: Record<string, unknown>,
  ): Promise<Service> {
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services`,
      headers,
      payload,
    });
    if (res.statusCode !== 201) {
      throw new Error(`create service failed: ${res.statusCode} ${res.body}`);
    }
    return res.json() as Service;
  }

  it('서비스 생성 — 기본값 채움 + 인스턴스 지연 생성 (running)', async () => {
    const { slug, user, team } = await freshAdEvent();
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services`,
      headers: user.headers,
      payload: { name: 'web-app', protocol: 'http', internalPort: 8080 },
    });
    expect(res.statusCode).toBe(201);
    const service = res.json() as Service;
    expect(service.name).toBe('web-app');
    expect(service.protocol).toBe('http');
    expect(service.internalPort).toBe(8080);
    expect(service.eventId).toBeTruthy();
    expect(service.teamId).toBe(team.id);
    // 기본 헬스체크 — 프로토콜 파생
    expect(service.healthcheck).toEqual({ type: 'http', path: '/' });
    // 기본 가중치
    expect(service.weights).toEqual({ attack: 1, defense: 1 });
    // 인스턴스 지연 생성 성공 → running
    expect(service.status).toBe('running');
    expect(service.restartCount).toBe(0);

    // instances 테이블에 ad_service 행 (refId = 서비스 id)
    const rows = await ctx.db
      .select()
      .from(instances)
      .where(eq(instances.refId, service.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('ad_service');
    expect(rows[0].eventId).toBeTruthy();
  });

  it('서비스 생성 — 커스텀 weights/healthcheck + udp 기본 헬스체크', async () => {
    const { slug, user } = await freshAdEvent();
    const custom = await createService(slug, user.headers, {
      name: 'custom-svc',
      protocol: 'http',
      internalPort: 3000,
      healthcheck: { type: 'http', path: '/health', expectStatus: 200 },
      weights: { attack: 2.5, defense: 1.5 },
      bundle: {
        service: { image: 'nginx:alpine', command: 'nginx -g "daemon off;"' },
      },
    });
    expect(custom.healthcheck).toEqual({
      type: 'http',
      path: '/health',
      expectStatus: 200,
    });
    expect(custom.weights).toEqual({ attack: 2.5, defense: 1.5 });

    const udp = await createService(slug, user.headers, {
      name: 'udp-svc',
      protocol: 'udp',
      internalPort: 5353,
    });
    // udp → tcp 헬스체크 기본값 (포트 = internalPort)
    expect(udp.healthcheck).toEqual({ type: 'tcp', port: 5353 });
  });

  it('서비스 생성 검증 — 비인증 401, 잘못된 protocol/port 400, 팀 내 중복 이름 409', async () => {
    const { slug, user } = await freshAdEvent();

    // 비인증 → 401
    const anon = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services`,
      payload: { name: 'x', protocol: 'http', internalPort: 80 },
    });
    expect(anon.statusCode).toBe(401);

    // 잘못된 프로토콜 → 400
    const badProtocol = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services`,
      headers: user.headers,
      payload: { name: 'bad-proto', protocol: 'ftp', internalPort: 80 },
    });
    expect(badProtocol.statusCode).toBe(400);

    // 포트 범위 밖 → 400
    for (const port of [0, 70000]) {
      const badPort = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/services`,
        headers: user.headers,
        payload: { name: `svc-${port}`, protocol: 'tcp', internalPort: port },
      });
      expect(badPort.statusCode, `port=${port}`).toBe(400);
    }

    // 팀 내 중복 이름 → 409 (services_team_name_uid)
    await createService(slug, user.headers, {
      name: 'dup-name',
      protocol: 'tcp',
      internalPort: 9000,
    });
    const dup = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services`,
      headers: user.headers,
      payload: { name: 'dup-name', protocol: 'tcp', internalPort: 9001 },
    });
    expect(dup.statusCode).toBe(409);
  });

  it('서비스 목록/상세 — 팀 정보 포함, 이름 또는 uuid 해석, 미존재 404', async () => {
    const { slug, user, team } = await freshAdEvent();
    const first = await createService(slug, user.headers, {
      name: 'list-a',
      protocol: 'http',
      internalPort: 8080,
    });
    const second = await createService(slug, user.headers, {
      name: 'list-b',
      protocol: 'tcp',
      internalPort: 9090,
    });

    // 목록 — {services:[...]} 래핑, 팀 정보 포함
    const list = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/services`,
    });
    expect(list.statusCode).toBe(200);
    const listBody = list.json() as { services: Array<Service & { teamSlug: string }> };
    expect(listBody.services.map((s) => s.name).sort()).toEqual(['list-a', 'list-b']);
    expect(listBody.services.every((s) => s.teamSlug === team.slug)).toBe(true);
    // 마지막 체크 결과 필드 (초기에는 미체크)
    expect(listBody.services[0].lastCheckOk).toBeNull();

    // 상세 — 이름으로
    const byName = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/services/list-a`,
    });
    expect(byName.statusCode).toBe(200);
    expect((byName.json() as Service).id).toBe(first.id);

    // 상세 — uuid로
    const byUuid = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/services/${second.id}`,
    });
    expect(byUuid.statusCode).toBe(200);
    expect((byUuid.json() as Service).id).toBe(second.id);

    // 미존재 → 404
    const missing = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/services/nope`,
    });
    expect(missing.statusCode).toBe(404);
  });

  it('PATCH — weights/healthcheck deep-merge, 비소유자 403', async () => {
    const { slug, user } = await freshAdEvent();
    await createService(slug, user.headers, {
      name: 'patch-me',
      protocol: 'http',
      internalPort: 8080,
    });

    // 부분 패치 — 기존 필드 보존 (deep-merge)
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/services/patch-me`,
      headers: user.headers,
      payload: { weights: { defense: 3 }, healthcheck: { expectBody: 'ok' } },
    });
    expect(res.statusCode).toBe(200);
    const updated = res.json() as Service;
    expect(updated.weights).toEqual({ attack: 1, defense: 3 });
    expect(updated.healthcheck).toEqual({
      type: 'http',
      path: '/',
      expectBody: 'ok',
    });

    // 검증 — 음수 가중치 400
    const invalid = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/services/patch-me`,
      headers: user.headers,
      payload: { weights: { attack: -1 } },
    });
    expect(invalid.statusCode).toBe(400);

    // 비소유/비작성자 사용자 → 403
    const outsider = await registerUser(ctx.app);
    const forbidden = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${slug}/services/patch-me`,
      headers: outsider.headers,
      payload: { weights: { attack: 5 } },
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it('재시작 — unlimited 정책: restartCount 증가 + 인스턴스 재생성', async () => {
    const { slug, user } = await freshAdEvent({ restartPolicy: 'unlimited' });
    const service = await createService(slug, user.headers, {
      name: 'restart-me',
      protocol: 'http',
      internalPort: 8080,
    });
    const [before] = await ctx.db
      .select()
      .from(instances)
      .where(eq(instances.refId, service.id));
    expect(before.providerRef).toBeTruthy();

    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/restart-me/restart`,
      headers: user.headers,
    });
    expect(res.statusCode).toBe(200);
    const restarted = res.json() as Service;
    expect(restarted.restartCount).toBe(1);
    expect(restarted.status).toBe('running');

    // 인스턴스 재생성 — 같은 매니지드 행, 새 프로바이더 참조
    const [after] = await ctx.db
      .select()
      .from(instances)
      .where(eq(instances.refId, service.id));
    expect(after.id).toBe(before.id);
    expect(after.providerRef).not.toBe(before.providerRef);
    expect(after.status).toBe('running');

    // publicHost 패리티 (보안 리뷰): 재시작 후 동적 포트가 재할당되므로
    // managed 결과의 새 엔드포인트가 반영되어야 한다 — 새 핸들의 엔드포인트와 일치.
    // (구 엔드포인트 유지 시 시퀀스 기반 페이크 포트라 불일치가 관찰된다.)
    const newHandle = ctx.provider.handles.get(after.providerRef!);
    expect(newHandle).toBeTruthy();
    expect(restarted.publicHost).toBe(newHandle!.endpoint);
    expect(restarted.publicHost).not.toBe(service.publicHost);

    // 두 번째 재시작 — 카운트 누적
    const second = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/restart-me/restart`,
      headers: user.headers,
    });
    expect(second.statusCode).toBe(200);
    expect((second.json() as Service).restartCount).toBe(2);
  });

  it('재시작 — limited 정책: maxRestarts 초과 시 409', async () => {
    const { slug, user } = await freshAdEvent({
      restartPolicy: 'limited',
      maxRestarts: 2,
    });
    await createService(slug, user.headers, {
      name: 'limited-svc',
      protocol: 'tcp',
      internalPort: 9000,
    });

    for (let i = 1; i <= 2; i++) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/services/limited-svc/restart`,
        headers: user.headers,
      });
      expect(res.statusCode, `restart ${i}`).toBe(200);
      expect((res.json() as Service).restartCount).toBe(i);
    }

    // 3번째 — 상한 초과 409
    const exceeded = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/limited-svc/restart`,
      headers: user.headers,
    });
    expect(exceeded.statusCode).toBe(409);
  });

  it('재시작 — auto 정책: 실행 중 409, 비실행 상태 허용', async () => {
    const { slug, user } = await freshAdEvent({ restartPolicy: 'auto' });
    const service = await createService(slug, user.headers, {
      name: 'auto-svc',
      protocol: 'http',
      internalPort: 8080,
    });
    expect(service.status).toBe('running');

    // 실행 중 수동 재시작 → 409 (자동 재시작이 담당)
    const running = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/auto-svc/restart`,
      headers: user.headers,
    });
    expect(running.statusCode).toBe(409);

    // 비실행 상태로 전이 후 재시작 → 허용
    await ctx.db
      .update(services)
      .set({ status: 'unhealthy' })
      .where(eq(services.id, service.id));
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/auto-svc/restart`,
      headers: user.headers,
    });
    expect(res.statusCode).toBe(200);
    const restarted = res.json() as Service;
    expect(restarted.restartCount).toBe(1);
    expect(restarted.status).toBe('running');
  });

  it('DELETE — stopped_by_user 소프트 삭제 + 204', async () => {
    const { slug, user } = await freshAdEvent();
    await createService(slug, user.headers, {
      name: 'del-me',
      protocol: 'tcp',
      internalPort: 9000,
    });

    const res = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/events/${slug}/services/del-me`,
      headers: user.headers,
    });
    expect(res.statusCode).toBe(204);

    const after = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/services/del-me`,
    });
    expect(after.statusCode).toBe(200);
    expect((after.json() as Service).status).toBe('stopped_by_user');
  });

  it('공격 제출 — 채점 이벤트 + 멱등성 재전송 + 리더보드/피드 반영', async () => {
    const { slug, user, team } = await freshAdEvent({ attackWeight: 2 });
    // 제2 팀 — 대상 서비스 소유자 (자사 공격이 아닌 크로스팀 공격 검증)
    const user2 = await registerUser(ctx.app);
    await createTeam(ctx.app, user2.headers, slug, `team2-${slug.slice(3, 9)}`);
    const target = await createService(slug, user2.headers, {
      name: 'attack-target',
      protocol: 'http',
      internalPort: 8080,
    });
    expect(target.teamId).not.toBe(team.id);

    const submit = async (idempotencyKey: string) =>
      ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/services/attack-target/attacks`,
        headers: user.headers,
        payload: { idempotencyKey, payload: 'FLAG{evidence}' },
      });

    // 첫 제출 — floor(100 × 2) = 200점
    const first = await submit('atk-1');
    expect(first.statusCode).toBe(201);
    const firstBody = first.json() as {
      scoringEvents: ScoringEvent[];
      attack: {
        targetServiceId: string;
        targetTeamId: string;
        basePoints: number;
        weight: number;
        pointsAwarded: number;
      };
      teamScoreAfter: number;
    };
    expect(firstBody.scoringEvents).toHaveLength(1);
    expect(firstBody.scoringEvents[0].type).toBe('AD_ATTACK_POINT');
    expect(firstBody.scoringEvents[0].pointsDelta).toBe(200);
    // 멱등 키는 대상 서비스를 스코프한다 (L-1 수정)
    expect(firstBody.scoringEvents[0].idempotencyKey).toBe(
      `ad_atk:${team.id}:${target.id}:atk-1`,
    );
    expect(firstBody.scoringEvents[0].subject.targetServiceId).toBe(target.id);
    expect(firstBody.scoringEvents[0].subject.targetTeamId).toBe(target.teamId);
    expect(firstBody.attack.pointsAwarded).toBe(200);
    expect(firstBody.teamScoreAfter).toBe(200);

    // 같은 멱등성 키 재전송 — 중복 지급/발행 없음 (기존 결과 200 반환)
    const replay = await submit('atk-1');
    expect(replay.statusCode).toBe(200);
    const replayBody = replay.json() as typeof firstBody;
    expect(replayBody.scoringEvents[0].id).toBe(firstBody.scoringEvents[0].id);
    expect(replayBody.attack.pointsAwarded).toBe(200);
    expect(replayBody.teamScoreAfter).toBe(200);

    // 다른 키 — 새 이벤트, 총점 누적
    const second = await submit('atk-2');
    expect(second.statusCode).toBe(201);
    const secondBody = second.json() as typeof firstBody;
    expect(secondBody.scoringEvents[0].id).not.toBe(firstBody.scoringEvents[0].id);
    expect(secondBody.teamScoreAfter).toBe(400);

    // 리더보드 반영 + 피드 발행 (배칭 — 제출당 1회)
    expect(ctx.leaderboard.applied.filter((a) => a.type === 'AD_ATTACK_POINT')).toHaveLength(2);
    const attackFeeds = ctx.publisher.feedItems.filter((f) => f.item.kind === 'attack');
    expect(attackFeeds).toHaveLength(2);
    expect(attackFeeds[0].item.text).toContain('attacked attack-target (+200)');
  });

  it('공격 제출 — 자사 서비스 부분 점수 정책 (half_points)', async () => {
    const { slug, user } = await freshAdEvent({ attackWeight: 1 });
    await createService(slug, user.headers, {
      name: 'own-svc',
      protocol: 'http',
      internalPort: 8080,
    });

    // 자사 서비스 공격 — 기본 배점 100의 절반(50) × 가중치 1
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/own-svc/attacks`,
      headers: user.headers,
      payload: { idempotencyKey: 'own-1', payload: 'FLAG{own}' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as {
      attack: { basePoints: number; pointsAwarded: number };
    };
    expect(body.attack.basePoints).toBe(50);
    expect(body.attack.pointsAwarded).toBe(50);

    // 커스텀 배점은 이벤트 설정(basePointsPerAttack)에서 파생된다 (H-1) —
    // 배점 80 설정한 별도 이벤트 → 자사 공격 시 절반 40
    const second = await freshAdEvent({
      attackWeight: 1,
      basePointsPerAttack: 80,
    });
    await createService(second.slug, second.user.headers, {
      name: 'own-svc',
      protocol: 'http',
      internalPort: 8080,
    });
    const custom = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${second.slug}/services/own-svc/attacks`,
      headers: second.user.headers,
      payload: { idempotencyKey: 'own-2', payload: 'FLAG{own}' },
    });
    expect(custom.statusCode).toBe(201);
    const customBody = custom.json() as {
      attack: { basePoints: number; pointsAwarded: number };
    };
    expect(customBody.attack.basePoints).toBe(40);
    expect(customBody.attack.pointsAwarded).toBe(40);
  });

  it('공격 제출 — 게이트: 비인증 401, 무팀 403, draft 이벤트 409', async () => {
    const { slug, user } = await freshAdEvent();
    await createService(slug, user.headers, {
      name: 'gate-svc',
      protocol: 'http',
      internalPort: 8080,
    });

    // 비인증 → 401
    const anon = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/gate-svc/attacks`,
      payload: { idempotencyKey: 'k', payload: 'FLAG{x}' },
    });
    expect(anon.statusCode).toBe(401);

    // 팀 없는 사용자 → 403
    const noTeam = await registerUser(ctx.app);
    const forbidden = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/gate-svc/attacks`,
      headers: noTeam.headers,
      payload: { idempotencyKey: 'k', payload: 'FLAG{x}' },
    });
    expect(forbidden.statusCode).toBe(403);

    // 본문 검증 — 빈 payload 400
    const badBody = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/gate-svc/attacks`,
      headers: user.headers,
      payload: { idempotencyKey: 'k', payload: '' },
    });
    expect(badBody.statusCode).toBe(400);

    // draft 이벤트 — 공격 409 (서비스 생성은 허용)
    const draftUser = await registerUser(ctx.app);
    await promoteToOrganizer(ctx.db, draftUser.id);
    const draftSlug = `ad-draft-${randomUUID().slice(0, 8)}`;
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/events',
      headers: draftUser.headers,
      payload: { slug: draftSlug, name: 'Draft AD', modes: ['attack_defense'] },
    });
    expect(created.statusCode).toBe(201);
    // M1 gap 이후 생성 기본값은 published — draft 게이트 검증을 위해 명시적 전이
    const toDraft = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/events/${draftSlug}`,
      headers: draftUser.headers,
      payload: { status: 'draft' },
    });
    expect(toDraft.statusCode).toBe(200);
    await createTeam(ctx.app, draftUser.headers, draftSlug, 'draft-team');
    const drafted = await createService(draftSlug, draftUser.headers, {
      name: 'draft-svc',
      protocol: 'tcp',
      internalPort: 9000,
    });
    expect(drafted.status).toBe('running');
    const conflict = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${draftSlug}/services/draft-svc/attacks`,
      headers: draftUser.headers,
      payload: { idempotencyKey: 'k', payload: 'FLAG{x}' },
    });
    expect(conflict.statusCode).toBe(409);
  });

  it('감사 로그 — 생성/재시작/공격 액션 기록', async () => {
    const { slug, user } = await freshAdEvent();
    await createService(slug, user.headers, {
      name: 'audit-svc',
      protocol: 'http',
      internalPort: 8080,
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/audit-svc/restart`,
      headers: user.headers,
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/audit-svc/attacks`,
      headers: user.headers,
      payload: { idempotencyKey: 'audit-1', payload: 'FLAG{audit}' },
    });

    const event = await ctx.db.query.events.findFirst({
      where: eq(events.slug, slug),
    });
    expect(event).toBeTruthy();
    const logs = await ctx.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.eventId, event!.id));
    const actions = logs.map((l) => l.action);
    expect(actions).toContain('service.created');
    expect(actions).toContain('service.restarted');
    expect(actions).toContain('service.attack_submitted');
  });

  // ─────────────────────────────────────────────
  // H-1/M-2/Finding 4 수정 검증 — 배점 파생/증거 보존/레이트 리밋/터치
  // ─────────────────────────────────────────────

  it('공격 제출 — basePoints는 이벤트 설정에서 파생 (요청 값 무시, H-1)', async () => {
    const { slug, user } = await freshAdEvent({ basePointsPerAttack: 250 });
    await createService(slug, user.headers, {
      name: 'bp-svc',
      protocol: 'http',
      internalPort: 8080,
    });
    // 제2 팀 — 크로스팀 공격 (자사 정책 우회, 설정 배점 250 그대로 적용)
    const user2 = await registerUser(ctx.app);
    await createTeam(ctx.app, user2.headers, slug, `team2-${slug.slice(3, 9)}`);
    // 요청에 basePoints를 보내도 이벤트 설정 값(250)이 사용된다
    // (스키마에 없는 필드 — zod가 스트립, 요청 주도 배점 불가)
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/events/${slug}/services/bp-svc/attacks`,
      headers: user2.headers,
      payload: {
        idempotencyKey: 'bp-1',
        payload: 'FLAG{bp}',
        basePoints: 999999,
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as {
      scoringEvents: ScoringEvent[];
      attack: { basePoints: number; pointsAwarded: number };
    };
    expect(body.attack.basePoints).toBe(250);
    expect(body.attack.pointsAwarded).toBe(250);
    expect(body.scoringEvents[0].pointsDelta).toBe(250);
    // FR-A12: 공격 증거(원문)가 원장 subject에 보존된다
    expect(body.scoringEvents[0].subject.payload).toBe('FLAG{bp}');
  });

  it('공격 제출 — 증거 정규식 자동 검증 (FR-A3): 불일치 422, 일치 201', async () => {
    const { slug, user } = await freshAdEvent({
      attackEvidenceRegex: '^FLAG\\{.+\\}$',
    });
    await createService(slug, user.headers, {
      name: 'ev-svc',
      protocol: 'http',
      internalPort: 8080,
    });
    const submit = (idempotencyKey: string, payload: string) =>
      ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/services/ev-svc/attacks`,
        headers: user.headers,
        payload: { idempotencyKey, payload },
      });
    // 규칙 불일치 → 422 (채점 없음)
    expect((await submit('ev-1', 'not-a-flag')).statusCode).toBe(422);
    // 규칙 일치 → 201 (채점)
    expect((await submit('ev-2', 'FLAG{good}')).statusCode).toBe(201);
  });

  it('공격 제출 — 팀당 레이트 리밋 초과 429 + 감사 기록 (M-2)', async () => {
    const { slug, user } = await freshAdEvent({
      rateLimits: { attacksPerMinPerTeam: 2 },
    });
    await createService(slug, user.headers, {
      name: 'rl-svc',
      protocol: 'http',
      internalPort: 8080,
    });
    const submit = (idempotencyKey: string) =>
      ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/services/rl-svc/attacks`,
        headers: user.headers,
        payload: { idempotencyKey, payload: 'FLAG{rl}' },
      });
    expect((await submit('rl-1')).statusCode).toBe(201);
    expect((await submit('rl-2')).statusCode).toBe(201);
    // 상한(2/분) 초과 → 429 + Retry-After
    const third = await submit('rl-3');
    expect(third.statusCode).toBe(429);
    expect(third.headers['retry-after']).toBeDefined();
    // 초과 시 감사 기록
    const event = await ctx.db.query.events.findFirst({
      where: eq(events.slug, slug),
    });
    const logs = await ctx.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.eventId, event!.id));
    expect(logs.map((l) => l.action)).toContain('attack.rate_limited');
  });

  it('재시작 — 팀당 레이트 리밋 초과 429 (M-2, H-2 그라인딩 완화)', async () => {
    const { slug, user } = await freshAdEvent({
      rateLimits: { restartsPerMinPerTeam: 2 },
    });
    const svc = await createService(slug, user.headers, {
      name: 'rl-restart-svc',
      protocol: 'http',
      internalPort: 8080,
    });
    const restart = () =>
      ctx.app.inject({
        method: 'POST',
        url: `/api/events/${slug}/services/${svc.id}/restart`,
        headers: user.headers,
      });
    expect((await restart()).statusCode).toBe(200);
    expect((await restart()).statusCode).toBe(200);
    // 상한(2/분) 초과 → 429
    const third = await restart();
    expect(third.statusCode).toBe(429);
    expect(third.headers['retry-after']).toBeDefined();
  });

  it('서비스 상세 GET — 인스턴스 터치로 TTL 아이들 판정 갱신 (FR-A7)', async () => {
    const { slug, user } = await freshAdEvent();
    const svc = await createService(slug, user.headers, {
      name: 'touch-svc',
      protocol: 'http',
      internalPort: 8080,
    });
    // 인스턴스행의 접근 시각을 과거로 되돌린다 (지연 생성 시점 기록 대체)
    const [inst] = await ctx.db
      .select()
      .from(instances)
      .where(eq(instances.refId, svc.id));
    const old = new Date(Date.now() - 3_600_000);
    await ctx.db
      .update(instances)
      .set({ lastAccessedAt: old })
      .where(eq(instances.id, inst.id));
    // 상세 조회 → 터치됨 (lastAccessedAt이 과거 값에서 갱신)
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/events/${slug}/services/${svc.id}`,
      headers: user.headers,
    });
    expect(res.statusCode).toBe(200);
    const [refreshed] = await ctx.db
      .select()
      .from(instances)
      .where(eq(instances.id, inst.id));
    expect(refreshed.lastAccessedAt!.getTime()).toBeGreaterThan(old.getTime());
  });
});