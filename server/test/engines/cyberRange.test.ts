/**
 * Cyber Range 엔진 순수 단위 테스트 (DB 불필요).
 * 대상: computeObjectivePointEvents, evaluateObjectiveCheck,
 *       computeUptimeBonusEvents, computeQuotaPenaltyEvents,
 *       getCyberRangeConfig, rangeTemplateBodySchema, templateNodeToSpec,
 *       aggregateRangeQuotas
 * 엣지 케이스: 멱등성 키 결정성(리플레이 안전), 버전별 키 분리, 페널티
 *              키의 재시작 횟수 분리, zod 검증, 쿼터 집계.
 */
import { describe, expect, it } from 'vitest';
import {
  aggregateRangeQuotas,
  computeObjectivePointEvents,
  computeQuotaPenaltyEvents,
  computeUptimeBonusEvents,
  DEFAULT_CYBER_RANGE_CONFIG,
  evaluateObjectiveCheck,
  getCyberRangeConfig,
  rangeTemplateBodySchema,
  templateNodeToSpec,
} from '../../src/engines/cyberRange.js';

const EVENT_ID = '11111111-1111-1111-1111-111111111111';
const TEAM_ID = '22222222-2222-2222-2222-222222222222';
const TEMPLATE_ID = '33333333-3333-3333-3333-333333333333';

// ── computeObjectivePointEvents (FR-C1 목표 점수) ─────────────────

describe('computeObjectivePointEvents', () => {
  const baseInput = {
    eventId: EVENT_ID,
    teamId: TEAM_ID,
    templateId: TEMPLATE_ID,
    templateVersion: 1,
    objective: { id: 'obj-web', title: 'Deploy web', points: 100 },
  };

  it('목표 점수 1건 — 타입/소스/키/점수', () => {
    const drafts = computeObjectivePointEvents(baseInput);
    expect(drafts).toHaveLength(1);
    const d = drafts[0]!;
    expect(d.type).toBe('RANGE_OBJECTIVE_POINT');
    expect(d.source).toBe('native');
    expect(d.pointsDelta).toBe(100);
    expect(d.eventId).toBe(EVENT_ID);
    expect(d.teamId).toBe(TEAM_ID);
    expect(d.idempotencyKey).toBe(
      `range-obj:${TEAM_ID}:${TEMPLATE_ID}:1:obj-web`,
    );
    expect(d.subject).toMatchObject({
      mode: 'cyber_range',
      templateId: TEMPLATE_ID,
      templateVersion: 1,
      objectiveId: 'obj-web',
    });
  });

  it('멱등성 — 같은 입력 두 번 → 같은 키·같은 점수 (리플레이 안전)', () => {
    const a = computeObjectivePointEvents(baseInput);
    const b = computeObjectivePointEvents(baseInput);
    expect(a).toEqual(b);
    expect(a[0]!.idempotencyKey).toBe(b[0]!.idempotencyKey);
  });

  it('템플릿 버전이 키에 포함 — 버전별 목표 점수 분리', () => {
    const v1 = computeObjectivePointEvents({ ...baseInput, templateVersion: 1 });
    const v2 = computeObjectivePointEvents({ ...baseInput, templateVersion: 2 });
    expect(v1[0]!.idempotencyKey).not.toBe(v2[0]!.idempotencyKey);
    expect(v2[0]!.idempotencyKey).toContain(':2:');
  });

  it('비유한 점수 → 점수 0 (예외 던지지 않음)', () => {
    const drafts = computeObjectivePointEvents({
      ...baseInput,
      objective: { id: 'obj-x', title: 'X', points: Number.NaN },
    });
    expect(drafts[0]!.pointsDelta).toBe(0);
  });

  it('소수 점수 → 내림 정수', () => {
    const drafts = computeObjectivePointEvents({
      ...baseInput,
      objective: { id: 'obj-f', title: 'F', points: 99.7 },
    });
    expect(drafts[0]!.pointsDelta).toBe(99);
  });
});

// ── evaluateObjectiveCheck (목표 완료 판정) ───────────────────────

describe('evaluateObjectiveCheck', () => {
  it('flag — 기대값 일치 → 완료', () => {
    expect(
      evaluateObjectiveCheck(
        { type: 'flag' },
        { flag: 'FLAG{range}', expectedFlag: 'FLAG{range}' },
      ),
    ).toEqual({ complete: true, reason: 'flag_match' });
  });

  it('flag — 불일치 → 미완료', () => {
    const r = evaluateObjectiveCheck(
      { type: 'flag' },
      { flag: 'FLAG{wrong}', expectedFlag: 'FLAG{range}' },
    );
    expect(r.complete).toBe(false);
    expect(r.reason).toBe('flag_mismatch');
  });

  it('flag — 기대값 미지정 + 플래그 제공 → 완료', () => {
    expect(evaluateObjectiveCheck({ type: 'flag' }, { flag: 'anything' }).complete).toBe(
      true,
    );
  });

  it('flag — 플래그 없음 → 미완료', () => {
    expect(evaluateObjectiveCheck({ type: 'flag' }, {}).complete).toBe(false);
  });

  it('health — healthy true → 완료, false/undefined → 미완료', () => {
    expect(evaluateObjectiveCheck({ type: 'health' }, { healthy: true })).toEqual({
      complete: true,
      reason: 'health_ok',
    });
    expect(evaluateObjectiveCheck({ type: 'health' }, { healthy: false }).complete).toBe(
      false,
    );
    expect(evaluateObjectiveCheck({ type: 'health' }, {}).complete).toBe(false);
  });

  it('manual — 수동 확인 true → 완료', () => {
    expect(
      evaluateObjectiveCheck({ type: 'manual' }, { manualComplete: true }),
    ).toEqual({ complete: true, reason: 'manual_verified' });
    expect(evaluateObjectiveCheck({ type: 'manual' }, {}).complete).toBe(false);
  });

  it('알 수 없는 체크 타입 (런타임 우회) → 미완료', () => {
    const r = evaluateObjectiveCheck(
      { type: 'quantum' as 'flag' },
      {},
    );
    expect(r.complete).toBe(false);
  });
});

// ── computeUptimeBonusEvents (업틱 보너스) ───────────────────────

describe('computeUptimeBonusEvents', () => {
  const windowStart = new Date('2026-01-01T00:00:00Z');

  it('정확한 보너스 계산 — floor(bonusPerHour × minutes / 60)', () => {
    const drafts = computeUptimeBonusEvents({
      eventId: EVENT_ID,
      teamId: TEAM_ID,
      windowStart,
      healthyMinutes: 90,
      uptimeBonusPerHour: 10,
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.type).toBe('RANGE_UPTIME_BONUS');
    expect(drafts[0]!.pointsDelta).toBe(15); // floor(10 × 90 / 60)
    expect(drafts[0]!.idempotencyKey).toBe(
      `range-up:${TEAM_ID}:2026-01-01T00:00:00.000Z`,
    );
  });

  it('같은 윈도우 재플러시 → 같은 키 (멱등)', () => {
    const a = computeUptimeBonusEvents({
      eventId: EVENT_ID,
      teamId: TEAM_ID,
      windowStart,
      healthyMinutes: 60,
      uptimeBonusPerHour: 10,
    });
    const b = computeUptimeBonusEvents({
      eventId: EVENT_ID,
      teamId: TEAM_ID,
      windowStart,
      healthyMinutes: 60,
      uptimeBonusPerHour: 10,
    });
    expect(a[0]!.idempotencyKey).toBe(b[0]!.idempotencyKey);
  });

  it('헬시 시간 0 이하 → 빈 배열', () => {
    expect(
      computeUptimeBonusEvents({
        eventId: EVENT_ID,
        teamId: TEAM_ID,
        windowStart,
        healthyMinutes: 0,
        uptimeBonusPerHour: 10,
      }),
    ).toEqual([]);
    expect(
      computeUptimeBonusEvents({
        eventId: EVENT_ID,
        teamId: TEAM_ID,
        windowStart,
        healthyMinutes: -5,
        uptimeBonusPerHour: 10,
      }),
    ).toEqual([]);
  });

  it('Invalid Date → 빈 배열', () => {
    expect(
      computeUptimeBonusEvents({
        eventId: EVENT_ID,
        teamId: TEAM_ID,
        windowStart: new Date('not-a-date'),
        healthyMinutes: 60,
        uptimeBonusPerHour: 10,
      }),
    ).toEqual([]);
  });

  it('보너스가 0점인 짧은 윈도우 → 빈 배열', () => {
    expect(
      computeUptimeBonusEvents({
        eventId: EVENT_ID,
        teamId: TEAM_ID,
        windowStart,
        healthyMinutes: 5,
        uptimeBonusPerHour: 5, // floor(5×5/60) = 0
      }),
    ).toEqual([]);
  });
});

// ── computeQuotaPenaltyEvents (쿼터 페널티) ──────────────────────

describe('computeQuotaPenaltyEvents', () => {
  const baseInput = {
    eventId: EVENT_ID,
    teamId: TEAM_ID,
    instanceId: '44444444-4444-4444-4444-444444444444',
    restartCount: 1,
    quotaPenaltyPoints: 5,
  };

  it('강제 재시작 페널티 — 음수 점수, 재시작 횟수 포함 키', () => {
    const drafts = computeQuotaPenaltyEvents(baseInput);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.type).toBe('RANGE_QUOTA_PENALTY');
    expect(drafts[0]!.pointsDelta).toBe(-5);
    expect(drafts[0]!.idempotencyKey).toBe(
      `range-pen:${baseInput.instanceId}:1`,
    );
  });

  it('재시작마다 별도 페널티 — 키가 재시작 횟수로 분리', () => {
    const r1 = computeQuotaPenaltyEvents({ ...baseInput, restartCount: 1 });
    const r2 = computeQuotaPenaltyEvents({ ...baseInput, restartCount: 2 });
    expect(r1[0]!.idempotencyKey).not.toBe(r2[0]!.idempotencyKey);
  });

  it('같은 재시작 재시도 → 같은 키 (멱등)', () => {
    const a = computeQuotaPenaltyEvents(baseInput);
    const b = computeQuotaPenaltyEvents(baseInput);
    expect(a).toEqual(b);
  });

  it('페널티 점수 0 이하 → 빈 배열', () => {
    expect(
      computeQuotaPenaltyEvents({ ...baseInput, quotaPenaltyPoints: 0 }),
    ).toEqual([]);
    expect(
      computeQuotaPenaltyEvents({ ...baseInput, quotaPenaltyPoints: -3 }),
    ).toEqual([]);
  });

  it('재시작 횟수 1 미만 → 빈 배열', () => {
    expect(
      computeQuotaPenaltyEvents({ ...baseInput, restartCount: 0 }),
    ).toEqual([]);
  });
});

// ── getCyberRangeConfig (설정 병합) ──────────────────────────────

describe('getCyberRangeConfig', () => {
  it('cyberRange 섹션 없음 → 기본값', () => {
    const config = getCyberRangeConfig({ teamPlay: 'team' });
    expect(config).toEqual(DEFAULT_CYBER_RANGE_CONFIG);
  });

  it('부분 지정 — 누락 필드는 기본값 유지', () => {
    const config = getCyberRangeConfig({
      cyberRange: { maxConcurrentEnvironments: 3 },
    });
    expect(config.maxConcurrentEnvironments).toBe(3);
    expect(config.instanceTtl).toEqual(DEFAULT_CYBER_RANGE_CONFIG.instanceTtl);
    expect(config.overrunPolicy).toBe(DEFAULT_CYBER_RANGE_CONFIG.overrunPolicy);
    expect(config.scoring).toEqual(DEFAULT_CYBER_RANGE_CONFIG.scoring);
  });

  it('중첩 부분 지정 — instanceTtl.idleStopMin만 override', () => {
    const config = getCyberRangeConfig({
      cyberRange: { instanceTtl: { idleStopMin: 30 } },
    });
    expect(config.instanceTtl).toEqual({ idleStopMin: 30, destroyHr: 12 });
  });

  it('null 입력 → 기본값', () => {
    expect(getCyberRangeConfig(null)).toEqual(DEFAULT_CYBER_RANGE_CONFIG);
  });
});

// ── rangeTemplateBodySchema (zod 검증) ───────────────────────────

describe('rangeTemplateBodySchema', () => {
  const validBody = {
    slug: 'web-range',
    name: 'Web Range',
    topology: [
      {
        name: 'web',
        image: 'nginx:alpine',
        ports: [{ internal: 80, protocol: 'http' as const }],
        healthcheck: { type: 'http' as const, path: '/' },
        resources: { cpu: '1', memoryMb: 512 },
      },
    ],
    quotas: { cpu: '1', memoryMb: 512, diskMb: 1024 },
    objectives: [
      { id: 'obj-1', title: 'Deploy', points: 50, check: { type: 'flag' as const } },
    ],
  };

  it('유효한 본문 통과', () => {
    const parsed = rangeTemplateBodySchema.safeParse(validBody);
    expect(parsed.success).toBe(true);
  });

  it('대문자 slug 거부', () => {
    const parsed = rangeTemplateBodySchema.safeParse({
      ...validBody,
      slug: 'WebRange',
    });
    expect(parsed.success).toBe(false);
  });

  it('빈 토폴로지 거부', () => {
    const parsed = rangeTemplateBodySchema.safeParse({
      ...validBody,
      topology: [],
    });
    expect(parsed.success).toBe(false);
  });

  it('알 수 없는 목표 체크 타입 거부', () => {
    const parsed = rangeTemplateBodySchema.safeParse({
      ...validBody,
      objectives: [
        { id: 'obj-1', title: 'X', points: 10, check: { type: 'quantum' } },
      ],
    });
    expect(parsed.success).toBe(false);
  });

  it('선택 필드 누락 허용 (description/quotas 기본)', () => {
    const parsed = rangeTemplateBodySchema.safeParse({
      slug: 'min-range',
      name: 'Minimal',
      topology: [{ name: 'node-1' }],
      quotas: {},
      objectives: [],
    });
    expect(parsed.success).toBe(true);
  });
});

// ── templateNodeToSpec / aggregateRangeQuotas ────────────────────

describe('templateNodeToSpec', () => {
  it('프라이머리 노드 → InstanceSpec (kind=range, 쿼터 병합)', () => {
    const spec = templateNodeToSpec(
      EVENT_ID,
      TEAM_ID,
      'range:web:v1',
      { name: 'web', image: 'nginx:alpine', ports: [{ internal: 80, protocol: 'http' }] },
      { cpu: '2', memoryMb: 1024, diskMb: 2048 },
    );
    expect(spec.kind).toBe('range');
    expect(spec.eventId).toBe(EVENT_ID);
    expect(spec.teamId).toBe(TEAM_ID);
    expect(spec.name).toBe('range:web:v1');
    expect(spec.image).toBe('nginx:alpine');
    expect(spec.resources).toEqual({ cpu: '2', memoryMb: 1024, diskMb: 2048 });
  });

  it('노드 리소스가 기본 쿼터를 오버라이드', () => {
    const spec = templateNodeToSpec(
      EVENT_ID,
      TEAM_ID,
      'n',
      { name: 'n', resources: { memoryMb: 256 } },
      { cpu: '2', memoryMb: 1024, diskMb: 2048 },
    );
    expect(spec.resources).toEqual({ cpu: '2', memoryMb: 256, diskMb: 2048 });
  });
});

describe('aggregateRangeQuotas', () => {
  it('노드 쿼터 합계 — cpu 숫자 합, 메모리/디스크 합', () => {
    const total = aggregateRangeQuotas(
      [
        { resources: { cpu: '1', memoryMb: 512, diskMb: 1024 } },
        { resources: { cpu: '2', memoryMb: 256, diskMb: 512 } },
        {},
      ],
      { cpu: '1', memoryMb: 128, diskMb: 256 },
    );
    expect(total.memoryMb).toBe(512 + 256 + 128);
    expect(total.diskMb).toBe(1024 + 512 + 256);
    expect(parseFloat(total.cpu!)).toBe(1 + 2 + 1);
  });

  it('빈 노드 목록 → 0 합계', () => {
    const total = aggregateRangeQuotas([], {});
    expect(total.memoryMb).toBe(0);
    expect(total.diskMb).toBe(0);
  });
});