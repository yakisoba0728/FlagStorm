/**
 * Attack & Defense 엔진 순수 단위/속성 테스트 (DB 불필요).
 * 대상: evaluateHealthCheck, computeDefenseTickEvents, computeAttackPointEvents,
 *       shouldApplyDowntimePenalty, normalizeServiceCount, evaluateOwnServiceFlag
 * 엣지 케이스: FR-A10(K-of-N 플래키), FR-A11(자사 플래그), FR-A13(레이트 조이너)
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { HealthCheckConfig } from '@flagstorm/shared';
import {
  computeAttackPointEvents,
  computeDefenseTickEvents,
  evaluateHealthCheck,
  evaluateOwnServiceFlag,
  normalizeServiceCount,
  shouldApplyDowntimePenalty,
  HEALTH_CHECK_DEFAULT_K,
  HEALTH_CHECK_DEFAULT_N,
} from '../../src/engines/attackdefense.js';
import type { DefenseTickInput } from '../../src/engines/attackdefense.js';

const HTTP_CONFIG: HealthCheckConfig = { type: 'http', path: '/', expectStatus: 200 };

// 2026-01-01T00:00:00Z = 에폭 1767225600 (테스트 키 계산용 기준점)
const BASE = new Date('2026-01-01T00:00:00Z');
const BASE_TICK_30 = 1767225600; // floor(1767225600/30)*30 = 동일 (30의 배수)

function makeDefenseInput(overrides: Partial<DefenseTickInput> = {}): DefenseTickInput {
  return {
    eventId: '11111111-1111-1111-1111-111111111111',
    teamId: '22222222-2222-2222-2222-222222222222',
    service: {
      id: 'svc-web',
      name: 'web',
      weights: { attack: 1, defense: 1 },
    },
    checkIntervalSec: 30,
    defenseRatePerSec: 1,
    lastCheckOk: true,
    now: BASE,
    ...overrides,
  };
}

// ── evaluateHealthCheck (FR-A10: K-of-N, 기본 2-of-3) ──

describe('evaluateHealthCheck', () => {
  it('상수는 문서화된 기본값 (K=2, N=3)', () => {
    expect(HEALTH_CHECK_DEFAULT_K).toBe(2);
    expect(HEALTH_CHECK_DEFAULT_N).toBe(3);
  });

  it('첫 성공 체크는 아직 결정적이지 않음 → flaky_up (K=1 < 2)', () => {
    const r = evaluateHealthCheck(HTTP_CONFIG, { ok: true, status: 200 }, []);
    expect(r).toEqual({ state: 'flaky_up', consecutiveOk: 1, consecutiveFail: 0 });
  });

  it('첫 실패 체크 → flaky_down', () => {
    const r = evaluateHealthCheck(HTTP_CONFIG, { ok: false, status: 500 }, []);
    expect(r).toEqual({ state: 'flaky_down', consecutiveOk: 0, consecutiveFail: 1 });
  });

  it('성공 2연속 → 결정적 up (K=2 충족)', () => {
    const r = evaluateHealthCheck(HTTP_CONFIG, { ok: true }, [{ ok: true }]);
    expect(r.state).toBe('up');
    expect(r.consecutiveOk).toBe(2);
    expect(r.consecutiveFail).toBe(0);
  });

  it('실패 2연속 → 결정적 down', () => {
    const r = evaluateHealthCheck(HTTP_CONFIG, { ok: false }, [{ ok: false }]);
    expect(r.state).toBe('down');
    expect(r.consecutiveFail).toBe(2);
  });

  it('성공 후 실패 1회 → flaky_down (스텔러트 리셋, 방향은 현재 결과)', () => {
    const r = evaluateHealthCheck(HTTP_CONFIG, { ok: false }, [{ ok: true }]);
    expect(r.state).toBe('flaky_down');
    expect(r.consecutiveOk).toBe(0);
    expect(r.consecutiveFail).toBe(1);
  });

  it('실패 후 성공 1회 → flaky_up (복귀 중, 아직 결정적 아님)', () => {
    const r = evaluateHealthCheck(HTTP_CONFIG, { ok: true }, [{ ok: false }]);
    expect(r.state).toBe('flaky_up');
    expect(r.consecutiveOk).toBe(1);
    expect(r.consecutiveFail).toBe(0);
  });

  it('성공 4연속 → up, 스텔러트는 K 초과해도 누적 보고', () => {
    const r = evaluateHealthCheck(
      HTTP_CONFIG,
      { ok: true },
      [{ ok: true }, { ok: true }, { ok: true }],
    );
    expect(r.state).toBe('up');
    expect(r.consecutiveOk).toBe(4);
  });

  it('플래키 패턴 [실패,성공,실패]+현재성공 → 최근 N 창에서 성공 우세 → flaky_up', () => {
    // 시퀀스: [false, true, false, true(현재)] — 성공 스텔러트 1 < K
    // 최근 N=3 창: [true, false, true] → 성공 2 > 실패 1
    const r = evaluateHealthCheck(
      HTTP_CONFIG,
      { ok: true },
      [{ ok: false }, { ok: true }, { ok: false }],
    );
    expect(r.state).toBe('flaky_up');
    expect(r.consecutiveOk).toBe(1);
  });

  it('플래키 패턴 [성공,실패,실패]+현재실패 → 실패 2연속 → 결정적 down', () => {
    const r = evaluateHealthCheck(
      HTTP_CONFIG,
      { ok: false },
      [{ ok: true }, { ok: false }, { ok: false }].slice(0, 2),
    );
    // 시퀀스: [true, false, false(현재)] — 실패 스텔러트 2 ≥ K → down
    expect(r.state).toBe('down');
    expect(r.consecutiveFail).toBe(2);
  });

  it('tcp 체크 타입도 동일 상태 머신 (체크 타입 무관)', () => {
    const tcpConfig: HealthCheckConfig = { type: 'tcp', port: 8080 };
    const r = evaluateHealthCheck(
      tcpConfig,
      { ok: true, tcpConnected: true },
      [{ ok: true }],
    );
    expect(r.state).toBe('up');
  });

  it('결정적: 같은 입력 반복 → 동일 출력', () => {
    const history = [{ ok: true }, { ok: false }];
    const a = evaluateHealthCheck(HTTP_CONFIG, { ok: true }, history);
    const b = evaluateHealthCheck(HTTP_CONFIG, { ok: true }, history);
    expect(a).toEqual(b);
  });
});

// ── computeDefenseTickEvents (FR-A2/A5) ────────────────

describe('computeDefenseTickEvents', () => {
  it('마지막 체크 없음(null) → 이벤트 없음', () => {
    expect(computeDefenseTickEvents(makeDefenseInput({ lastCheckOk: null }))).toEqual([]);
  });

  it('결정적 up → AD_DEFENSE_POINT 1건, delta = floor(rate × interval × defenseWeight)', () => {
    const drafts = computeDefenseTickEvents(
      makeDefenseInput({
        defenseRatePerSec: 2,
        service: { id: 'svc-web', name: 'web', weights: { attack: 1, defense: 3 } },
        now: new Date(BASE.getTime() + 10_000), // 틱 내 임의 시각
      }),
    );
    expect(drafts).toHaveLength(1);
    const d = drafts[0]!;
    expect(d.type).toBe('AD_DEFENSE_POINT');
    expect(d.source).toBe('native');
    // floor(2 × 30 × 3) = 180
    expect(d.pointsDelta).toBe(180);
    expect(d.idempotencyKey).toBe(`ad_def:svc-web:${BASE_TICK_30}`);
    expect(d.subject).toMatchObject({
      mode: 'attack_defense',
      serviceId: 'svc-web',
      serviceName: 'web',
      tickTs: BASE_TICK_30,
      defenseWeight: 3,
    });
  });

  it('같은 틱 창 내 임의 now → 동일 키·동일 delta (재시도 안전)', () => {
    const a = computeDefenseTickEvents(makeDefenseInput({ now: new Date(BASE.getTime() + 5_000) }));
    const b = computeDefenseTickEvents(makeDefenseInput({ now: new Date(BASE.getTime() + 25_000) }));
    expect(a).toEqual(b); // 5초와 25초는 [0,30) 틱 창 동일
  });

  it('다음 틱 창으로 넘어가면 키의 tickTs가 변경됨', () => {
    const a = computeDefenseTickEvents(makeDefenseInput({ now: BASE })); // tick 1767225600
    const b = computeDefenseTickEvents(
      makeDefenseInput({ now: new Date(BASE.getTime() + 30_000) }), // tick 1767225630
    );
    expect(a[0]!.idempotencyKey).toBe(`ad_def:svc-web:${BASE_TICK_30}`);
    expect(b[0]!.idempotencyKey).toBe(`ad_def:svc-web:${BASE_TICK_30 + 30}`);
  });

  it('결정적 down + 페널티 설정 → AD_DOWNTIME_PENALTY, delta = −floor(perMin × interval / 60)', () => {
    const drafts = computeDefenseTickEvents(
      makeDefenseInput({ lastCheckOk: false, downtimePenaltyPerMin: 10 }),
    );
    expect(drafts).toHaveLength(1);
    const d = drafts[0]!;
    expect(d.type).toBe('AD_DOWNTIME_PENALTY');
    expect(d.pointsDelta).toBe(-5); // floor(10 × 30 / 60) = 5
    expect(d.idempotencyKey).toBe(`ad_pen:svc-web:${BASE_TICK_30}`);
    expect(d.subject).toMatchObject({
      mode: 'attack_defense',
      serviceId: 'svc-web',
      downtimePenaltyPerMin: 10,
    });
  });

  it('결정적 down + 페널티 미설정 → 이벤트 없음', () => {
    expect(computeDefenseTickEvents(makeDefenseInput({ lastCheckOk: false }))).toEqual([]);
  });

  it('결정적 down + 페널티 0 → 이벤트 없음 (의미 없는 페널티)', () => {
    expect(
      computeDefenseTickEvents(
        makeDefenseInput({ lastCheckOk: false, downtimePenaltyPerMin: 0 }),
      ),
    ).toEqual([]);
  });

  it('잘못된 체크 주기(0/비유한) → 빈 배열 (예외 없음)', () => {
    expect(computeDefenseTickEvents(makeDefenseInput({ checkIntervalSec: 0 }))).toEqual([]);
    expect(computeDefenseTickEvents(makeDefenseInput({ checkIntervalSec: NaN }))).toEqual([]);
    expect(
      computeDefenseTickEvents(makeDefenseInput({ checkIntervalSec: -30 })),
    ).toEqual([]);
  });

  it('Invalid Date now → 빈 배열 (예외 없음)', () => {
    expect(computeDefenseTickEvents(makeDefenseInput({ now: new Date('invalid') }))).toEqual([]);
  });
});

// ── computeAttackPointEvents (FR-A3/A4) ────────────────

describe('computeAttackPointEvents', () => {
  it('공격 제출 1건 → AD_ATTACK_POINT 1건, delta = floor(base × weight), 귀속 정보 포함', () => {
    const drafts = computeAttackPointEvents({
      eventId: 'e1',
      teamId: 't-attacker',
      attack: {
        submissionId: 'sub-1',
        targetServiceId: 'svc-target',
        targetTeamId: 't-target',
      },
      weight: 1.5,
      basePoints: 100,
    });
    expect(drafts).toHaveLength(1);
    const d = drafts[0]!;
    expect(d.type).toBe('AD_ATTACK_POINT');
    expect(d.source).toBe('native');
    expect(d.teamId).toBe('t-attacker');
    expect(d.pointsDelta).toBe(150);
    expect(d.idempotencyKey).toBe('ad_atk:sub-1');
    expect(d.subject).toMatchObject({
      mode: 'attack_defense',
      submissionId: 'sub-1',
      targetServiceId: 'svc-target',
      targetTeamId: 't-target',
      weight: 1.5,
      basePoints: 100,
    });
  });

  it('같은 제출 재시도 → 동일 키 (멱등, 원장 dedup)', () => {
    const input = {
      eventId: 'e1',
      teamId: 't-attacker',
      attack: { submissionId: 'sub-1', targetServiceId: 's', targetTeamId: 'tt' },
      weight: 1,
      basePoints: 50,
    };
    const a = computeAttackPointEvents(input);
    const b = computeAttackPointEvents(input);
    expect(a).toEqual(b);
    expect(a[0]!.idempotencyKey).toBe('ad_atk:sub-1');
  });

  it('input.attack 누락(런타임 우회) → 빈 배열, 크래시 없음 (L6)', () => {
    // attack 필드가 없는 입력 — 가드 전에는 무조건 deref로 크래시
    const input = {
      eventId: 'e1',
      teamId: 't-attacker',
      weight: 2,
      basePoints: 100,
    } as Parameters<typeof computeAttackPointEvents>[0];
    expect(computeAttackPointEvents(input)).toEqual([]);
  });

  it('소수 배점 → floor (예: 99 × 1.0 = 99, 33 × 1.5 = 49)', () => {
    const d1 = computeAttackPointEvents({
      eventId: 'e', teamId: 't',
      attack: { submissionId: 's1', targetServiceId: 'x', targetTeamId: 'y' },
      weight: 1.0, basePoints: 99,
    });
    expect(d1[0]!.pointsDelta).toBe(99);
    const d2 = computeAttackPointEvents({
      eventId: 'e', teamId: 't',
      attack: { submissionId: 's2', targetServiceId: 'x', targetTeamId: 'y' },
      weight: 1.5, basePoints: 33,
    });
    expect(d2[0]!.pointsDelta).toBe(49); // floor(49.5)
  });

  it('비유한 weight/basePoints → delta 0 (예외 없음)', () => {
    const drafts = computeAttackPointEvents({
      eventId: 'e', teamId: 't',
      attack: { submissionId: 's', targetServiceId: 'x', targetTeamId: 'y' },
      weight: NaN, basePoints: 100,
    });
    expect(drafts[0]!.pointsDelta).toBe(0);
  });
});

// ── shouldApplyDowntimePenalty (FR-A5) ─────────────────

describe('shouldApplyDowntimePenalty', () => {
  it('페널티 설정 + 실패 ≥ 1 → true', () => {
    expect(shouldApplyDowntimePenalty({ downtimePenaltyPerMin: 10 }, 1)).toBe(true);
    expect(shouldApplyDowntimePenalty({ downtimePenaltyPerMin: 10 }, 5)).toBe(true);
  });

  it('페널티 미설정 → false', () => {
    expect(shouldApplyDowntimePenalty({}, 3)).toBe(false);
  });

  it('페널티 0 또는 음수 → false', () => {
    expect(shouldApplyDowntimePenalty({ downtimePenaltyPerMin: 0 }, 3)).toBe(false);
    expect(shouldApplyDowntimePenalty({ downtimePenaltyPerMin: -5 }, 3)).toBe(false);
  });

  it('실패 0회 → false (아직 다운 아님)', () => {
    expect(shouldApplyDowntimePenalty({ downtimePenaltyPerMin: 10 }, 0)).toBe(false);
  });

  it('비유한 페널티 값 → false (방어)', () => {
    expect(shouldApplyDowntimePenalty({ downtimePenaltyPerMin: NaN }, 3)).toBe(false);
    expect(shouldApplyDowntimePenalty({ downtimePenaltyPerMin: Infinity }, 3)).toBe(false);
  });
});

// ── normalizeServiceCount (FR-A13: 레이트 조이너) ──────

describe('normalizeServiceCount', () => {
  it('공식: 1 / max(1, 서비스 수)', () => {
    expect(normalizeServiceCount(1)).toBe(1);
    expect(normalizeServiceCount(4)).toBe(0.25);
    expect(normalizeServiceCount(2.5)).toBe(0.4);
  });

  it('0개/음수 서비스 → max(1, n) 클램프 → 1', () => {
    expect(normalizeServiceCount(0)).toBe(1);
    expect(normalizeServiceCount(-3)).toBe(1);
  });

  it('비유한 카운트 → 1 (방어)', () => {
    expect(normalizeServiceCount(NaN)).toBe(1);
    expect(normalizeServiceCount(Infinity)).toBe(1);
  });

  it('레이트 조이너 시나리오: 4개 서비스 팀은 서비스당 0.25배 정규화', () => {
    // 2개 서비스 팀과 4개 서비스 팀의 서비스당 점수 동일성:
    // delta × factor — 호출자가 서비스별 틱 점수에 곱한다.
    const factor2 = normalizeServiceCount(2);
    const factor4 = normalizeServiceCount(4);
    expect(factor2 * 2).toBeCloseTo(factor4 * 4, 10); // 둘 다 1.0 (정규화 총점 동일)
  });
});

// ── evaluateOwnServiceFlag (FR-A11) ────────────────────

describe('evaluateOwnServiceFlag', () => {
  it('reject 정책 → 거부, 0점', () => {
    expect(evaluateOwnServiceFlag('reject', 100)).toEqual({ allowed: false, points: 0 });
  });

  it('half_points 정책 → 허용, 절반 점수', () => {
    expect(evaluateOwnServiceFlag('half_points', 100)).toEqual({ allowed: true, points: 50 });
  });

  it('홀수 배점 → floor(base/2)', () => {
    expect(evaluateOwnServiceFlag('half_points', 101)).toEqual({ allowed: true, points: 50 });
    expect(evaluateOwnServiceFlag('half_points', 1)).toEqual({ allowed: true, points: 0 });
  });

  it('0점 문제 → half_points여도 0점', () => {
    expect(evaluateOwnServiceFlag('half_points', 0)).toEqual({ allowed: true, points: 0 });
  });

  it('비유한 basePoints → 0점 (방어)', () => {
    expect(evaluateOwnServiceFlag('half_points', NaN)).toEqual({ allowed: true, points: 0 });
  });

  it('미지정 정책 문자열(런타임 우회) → 보수적 거부', () => {
    expect(evaluateOwnServiceFlag('unknown_policy' as 'reject', 100)).toEqual({
      allowed: false,
      points: 0,
    });
  });
});

// ── P1: 방어 틱 이벤트 속성 테스트 ─────────────────────

// 현실적인 날짜 범위 — Date 한계(연 275760) 부근은 밀리초 연산 시 오버플로
// (Invalid Date) 위험이 있어 속성 테스트는 2020~2035 범위로 제한한다.
const realisticDateArb = fc.date({
  noInvalidDate: true,
  min: new Date('2020-01-01T00:00:00Z'),
  max: new Date('2035-01-01T00:00:00Z'),
});

const defenseInputArb = fc.record({
  eventId: fc.string({ minLength: 1, maxLength: 20 }),
  teamId: fc.string({ minLength: 1, maxLength: 20 }),
  serviceId: fc.string({ minLength: 1, maxLength: 20 }),
  serviceName: fc.string({ minLength: 1, maxLength: 20 }),
  defenseWeight: fc.double({ min: 0, max: 10, noNaN: true, noDefaultInfinity: true }),
  checkIntervalSec: fc.integer({ min: 1, max: 3600 }),
  defenseRatePerSec: fc.integer({ min: 0, max: 100 }),
  lastCheckOk: fc.oneof(fc.boolean(), fc.constant(null)),
  downtimePenaltyPerMin: fc.option(fc.integer({ min: 0, max: 1000 }), { nil: undefined }),
});

describe('P1: computeDefenseTickEvents 속성', () => {
  it('업 체크 delta ≥ 0, 페널티 초안 delta ≤ 0; 키는 (서비스, 틱)당 결정적', () => {
    fc.assert(
      fc.property(defenseInputArb, realisticDateArb, (inp, now) => {
        const input: DefenseTickInput = {
          eventId: inp.eventId,
          teamId: inp.teamId,
          service: {
            id: inp.serviceId,
            name: inp.serviceName,
            weights: { attack: 1, defense: inp.defenseWeight },
          },
          checkIntervalSec: inp.checkIntervalSec,
          defenseRatePerSec: inp.defenseRatePerSec,
          lastCheckOk: inp.lastCheckOk,
          now,
          downtimePenaltyPerMin: inp.downtimePenaltyPerMin,
        };
        const drafts = computeDefenseTickEvents(input);

        // null(결정적 체크 없음) → 이벤트 없음
        if (inp.lastCheckOk === null) {
          expect(drafts).toHaveLength(0);
          return;
        }

        // 타입별 부호 불변식 (비음수 가중치/요율 전제)
        for (const d of drafts) {
          if (d.type === 'AD_DEFENSE_POINT') {
            expect(d.pointsDelta).toBeGreaterThanOrEqual(0);
            expect(d.idempotencyKey).toBe(`ad_def:${inp.serviceId}:${d.subject.tickTs}`);
          } else if (d.type === 'AD_DOWNTIME_PENALTY') {
            expect(d.pointsDelta).toBeLessThanOrEqual(0);
            expect(d.idempotencyKey).toBe(`ad_pen:${inp.serviceId}:${d.subject.tickTs}`);
          }
        }
        // up → 1건 방어, down → 페널티 설정 시 1건 페널티 (또는 0건)
        const expectedCount =
          inp.lastCheckOk === true
            ? 1
            : inp.downtimePenaltyPerMin !== undefined && inp.downtimePenaltyPerMin > 0
              ? 1
              : 0;
        expect(drafts).toHaveLength(expectedCount);
        if (drafts.length === 0) return;

        // 키 결정성: 같은 틱 창 내 임의 now → 동일 키·동일 delta
        const tickTs = drafts[0]!.subject.tickTs as number;
        const midOffsetSec = Math.floor(inp.checkIntervalSec / 2);
        const now2 = new Date((tickTs + midOffsetSec) * 1000);
        const drafts2 = computeDefenseTickEvents({ ...input, now: now2 });
        expect(drafts2).toEqual(drafts);
        // tickTs는 체크 주기 경계에 정렬되어 있어야 함
        expect(tickTs % inp.checkIntervalSec).toBe(0);
        expect(now2.getTime() / 1000).toBeGreaterThanOrEqual(tickTs);
        expect(now2.getTime() / 1000).toBeLessThan(tickTs + inp.checkIntervalSec);
      }),
      { numRuns: 300 },
    );
  });
});