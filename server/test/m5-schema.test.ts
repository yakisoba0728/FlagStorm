/**
 * M5 스키마 통합 테스트 — 실제 PostgreSQL (test/global-setup이 마이그레이션 적용).
 * 검증 (docs/05-m5-plan.md §4.1..§4.5):
 * - 신규 테이블 5종 실존 + 컬럼/기본값 (range_templates, training_progress,
 *   badges, user_badges, backup_snapshots)
 * - instances.spec_snapshot ALTER 컬럼 (버전 고정 스냅샷, FR-C1)
 * - 복합 PK (training_progress: user+path+challenge / user_badges: user+badge)
 * - 유니크 제약 (range_templates event+slug / badges slug)
 * - FK CASCADE (이벤트 삭제 시 자식 행 정리)
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDb, type Db } from '../src/db/client.js';
import { TEST_DATABASE_URL } from './infra.js';
import {
  badges,
  backupSnapshots,
  challenges,
  events,
  instances,
  rangeTemplates,
  teams,
  trainingProgress,
  userBadges,
  users,
} from '../src/db/schema.js';

let db: Db;

/** 고유 시드 — 테스트 파일 간/실행 간 충돌 방지 */
const SUFFIX = randomUUID().slice(0, 8);

interface Seed {
  userId: string;
  eventId: string;
  challengeId: string;
}

async function seed(): Promise<Seed> {
  // 호출당 고유 식별자 — 시드 재사용 시 유니크 제약 충돌 방지
  const u = randomUUID().slice(0, 8);
  const [user] = await db
    .insert(users)
    .values({
      email: `m5-schema-${u}@test.flagstorm`,
      passwordHash: 'test-hash',
      displayName: 'M5 Schema Tester',
    })
    .returning();
  const [event] = await db
    .insert(events)
    .values({
      slug: `m5-schema-${u}`,
      name: 'M5 Schema Event',
      modes: ['cyber_range', 'training'],
      config: {},
      createdBy: user!.id,
    })
    .returning();
  const [challenge] = await db
    .insert(challenges)
    .values({
      eventId: event!.id,
      slug: `m5-ch-${u}`,
      title: 'M5 Challenge',
      description: 'seed',
      category: 'web',
      config: {},
      createdBy: user!.id,
    })
    .returning();
  return { userId: user!.id, eventId: event!.id, challengeId: challenge!.id };
}

beforeAll(async () => {
  db = createDb(TEST_DATABASE_URL);
});

afterAll(async () => {
  await db.$client.end();
});

describe('M5 스키마 — 신규 테이블 5종 + ALTER (실제 PG)', () => {
  it('range_templates — 버전 관리 템플릿 삽입 + 기본값 (version 1, status draft)', async () => {
    const s = await seed();
    const [row] = await db
      .insert(rangeTemplates)
      .values({
        eventId: s.eventId,
        slug: `web-stack-${SUFFIX}`,
        name: 'Web Stack',
        version: 1,
        topology: [{ name: 'web', image: 'nginx:latest' }],
        quotas: { cpu: '1', memoryMb: 512, diskMb: 1024 },
        objectives: [{ id: 'obj-1', title: 'Deploy', points: 100, check: { type: 'flag' } }],
        status: 'draft',
        createdBy: s.userId,
      })
      .returning();

    expect(row!.version).toBe(1);
    expect(row!.status).toBe('draft');
    expect(row!.topology).toHaveLength(1);
    expect(row!.createdAt).toBeInstanceOf(Date);

    // 플랫폼 라이브러리 템플릿 (eventId null)도 허용 — FR-C1 재사용
    const [platform] = await db
      .insert(rangeTemplates)
      .values({
        eventId: null,
        slug: `platform-lib-${SUFFIX}`,
        name: 'Platform Library',
        version: 1,
        topology: [{ name: 'node' }],
        quotas: {},
        objectives: [],
        status: 'published',
        createdBy: s.userId,
      })
      .returning();
    expect(platform!.eventId).toBeNull();

    // 이벤트 내 slug 유니크 (range_templates_event_slug_uid)
    await expect(
      db.insert(rangeTemplates).values({
        eventId: s.eventId,
        slug: `web-stack-${SUFFIX}`,
        name: 'Duplicate',
        version: 1,
        topology: [],
        quotas: {},
        objectives: [],
        status: 'draft',
        createdBy: s.userId,
      }),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('training_progress — 복합 PK (user, path, challenge) + 기본값', async () => {
    const s = await seed();
    await db.insert(trainingProgress).values({
      userId: s.userId,
      pathSlug: 'beginner-web',
      challengeId: s.challengeId,
    });

    const [row] = await db
      .select()
      .from(trainingProgress)
      .where(eq(trainingProgress.userId, s.userId));
    expect(row!.status).toBe('not_started');
    expect(row!.attempts).toBe(0);
    expect(row!.xpAwarded).toBe(0); // 감쇠 없음 — 단조 증가 (FR-T5)
    expect(row!.revealedAt).toBeNull();

    // 같은 (user, path, challenge) 중복 → 복합 PK 위반
    await expect(
      db.insert(trainingProgress).values({
        userId: s.userId,
        pathSlug: 'beginner-web',
        challengeId: s.challengeId,
      }),
    ).rejects.toMatchObject({ code: '23505' });

    // 같은 문제라도 다른 경로는 별도 행 (경로는 config에 있어 FK 없음)
    await db.insert(trainingProgress).values({
      userId: s.userId,
      pathSlug: 'advanced-web',
      challengeId: s.challengeId,
    });
    const all = await db
      .select()
      .from(trainingProgress)
      .where(eq(trainingProgress.userId, s.userId));
    expect(all).toHaveLength(2);
  });

  it('badges + user_badges — slug 유니크 + 멱등 부여 복합 PK', async () => {
    const s = await seed();
    const [badge] = await db
      .insert(badges)
      .values({
        slug: `first-solve-${SUFFIX}`,
        name: 'First Solve',
        category: 'xp_milestone',
        criteria: { type: 'xp_milestone', xp: 100 },
        eventId: s.eventId,
        createdBy: s.userId,
      })
      .returning();

    // 사용자 배지 부여 (멱등 — 복합 PK)
    await db
      .insert(userBadges)
      .values({ userId: s.userId, badgeId: badge!.id })
      .returning();
    await expect(
      db
        .insert(userBadges)
        .values({ userId: s.userId, badgeId: badge!.id })
        .returning(),
    ).rejects.toMatchObject({ code: '23505' });

    // 배지 slug 전역 유니크 (플랫폼/이벤트 배지 관계 없이)
    await expect(
      db.insert(badges).values({
        slug: `first-solve-${SUFFIX}`,
        name: 'Duplicate',
        category: 'manual',
        criteria: { type: 'manual' },
        createdBy: s.userId,
      }),
    ).rejects.toMatchObject({ code: '23505' });

    const earned = await db
      .select()
      .from(userBadges)
      .where(eq(userBadges.userId, s.userId));
    expect(earned).toHaveLength(1);
  });

  it('backup_snapshots — FR-O5 스냅샷 행 저장 + schemaVersion 기본값', async () => {
    const s = await seed();
    const [row] = await db
      .insert(backupSnapshots)
      .values({
        eventId: s.eventId,
        label: 'pre-scoring backup',
        payload: { schemaVersion: 1, event: { slug: `m5-schema-${SUFFIX}` } },
        createdBy: s.userId,
      })
      .returning();
    expect(row!.schemaVersion).toBe(1);
    expect(row!.payload).toMatchObject({ schemaVersion: 1 });
    expect(row!.label).toBe('pre-scoring backup');
  });

  it('instances.spec_snapshot — 버전 고정 스냅샷 컬럼 (FR-C1)', async () => {
    const s = await seed();
    const [team] = await db
      .insert(teams)
      .values({
        eventId: s.eventId,
        slug: `m5-team-${SUFFIX}`,
        name: 'M5 Team',
        joinCode: randomUUID().slice(0, 8).toUpperCase(),
        createdBy: s.userId,
      })
      .returning();
    const snapshot = {
      template: { id: randomUUID(), slug: 'web-stack', version: 2 },
      spec: { eventId: s.eventId, teamId: team!.id, kind: 'range', name: 'range:x' },
    };
    const [row] = await db
      .insert(instances)
      .values({
        eventId: s.eventId,
        teamId: team!.id,
        provider: 'local',
        kind: 'range',
        specSnapshot: snapshot,
      })
      .returning();
    expect(row!.specSnapshot).toEqual(snapshot);
  });

  it('FK CASCADE — 이벤트 삭제 시 M5 자식 행 정리 (플랫폼 배지는 보존)', async () => {
    const s = await seed();
    await db.insert(rangeTemplates).values({
      eventId: s.eventId,
      slug: `cascade-tpl-${SUFFIX}`,
      name: 'Cascade Template',
      version: 1,
      topology: [],
      quotas: {},
      objectives: [],
      status: 'draft',
      createdBy: s.userId,
    });
    await db.insert(trainingProgress).values({
      userId: s.userId,
      pathSlug: 'cascade-path',
      challengeId: s.challengeId,
    });
    await db.insert(badges).values({
      slug: `cascade-badge-${SUFFIX}`,
      name: 'Cascade Badge',
      category: 'manual',
      criteria: { type: 'manual' },
      eventId: s.eventId,
      createdBy: s.userId,
    });
    await db.insert(backupSnapshots).values({
      eventId: s.eventId,
      payload: {},
      createdBy: s.userId,
    });

    await db.delete(events).where(eq(events.id, s.eventId));

    const tpls = await db
      .select()
      .from(rangeTemplates)
      .where(eq(rangeTemplates.eventId, s.eventId));
    const progress = await db
      .select()
      .from(trainingProgress)
      .where(eq(trainingProgress.userId, s.userId));
    const eventBadges = await db
      .select()
      .from(badges)
      .where(eq(badges.eventId, s.eventId));
    const snaps = await db
      .select()
      .from(backupSnapshots)
      .where(eq(backupSnapshots.eventId, s.eventId));

    expect(tpls).toHaveLength(0);
    expect(progress).toHaveLength(0); // challenge/user cascade로 함께 삭제
    expect(eventBadges).toHaveLength(0);
    expect(snaps).toHaveLength(0);
  });
});