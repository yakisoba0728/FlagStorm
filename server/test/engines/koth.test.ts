/**
 * King of the Hill 엔진 순수 단위/속성 테스트 (DB 불필요).
 * 대상: evaluateCapture, computeHoldPointsEvents, computeCaptureTokenEvents,
 *       validateTokenOwnership, evaluateAutoRelease, evaluateKingFileState,
 *       computeCorruptedIntervalEvents, computeRotationEvents
 * 엣지 케이스: FR-K7(토큰 바인딩), FR-K8(자동 해제), FR-K9(킹 파일 손상),
 *              FR-K4(로테이션), FR-K10(체크 인터벌)
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { Hill, ServiceStatus } from '@flagstorm/shared';
import {
  computeCaptureTokenEvents,
  computeCorruptedIntervalEvents,
  computeHoldPointsEvents,
  computeRotationEvents,
  evaluateAutoRelease,
  evaluateCapture,
  evaluateKingFileState,
  validateTokenOwnership,
} from '../../src/engines/koth.js';

// 2026-01-01T00:00:00Z = 에폭 1767225600 (테스트 키 계산용 기준점)
const BASE = new Date('2026-01-01T00:00:00Z');
const BASE_EPOCH = 1767225600;

const SERVICE_HEALTHY_CONDITION: Hill['captureCondition'] = {
  type: 'service_healthy',
  serviceId: 'svc-hill',
};
const FLAG_SUBMIT_CONDITION: Hill['captureCondition'] = {
  type: 'flag_submit',
  challengeId: 'chal-hill',
};

// ── evaluateCapture (FR-K1) ────────────────────────────

describe('evaluateCapture: service_healthy', () => {
  it('서비스 컨텍스트 없음 → 미캡처', () => {
    const r = evaluateCapture(SERVICE_HEALTHY_CONDITION, {});
    expect(r).toEqual({ captured: false, reason: 'service_context_missing' });
  });

  it('생존하지 않는 상태(stopped) → 미캡처, 근거에 상태 포함', () => {
    const r = evaluateCapture(SERVICE_HEALTHY_CONDITION, {
      service: { status: 'stopped', lastCheckOk: true },
    });
    expect(r.captured).toBe(false);
    expect(r.reason).toBe('service_status:stopped');
  });

  it('체크 결과 없음(null) → 미캡처', () => {
    const r = evaluateCapture(SERVICE_HEALTHY_CONDITION, {
      service: { status: 'running', lastCheckOk: null },
    });
    expect(r).toEqual({ captured: false, reason: 'service_check_unknown' });
  });

  it('마지막 체크 실패 → 미캡처', () => {
    const r = evaluateCapture(SERVICE_HEALTHY_CONDITION, {
      service: { status: 'running', lastCheckOk: false },
    });
    expect(r).toEqual({ captured: false, reason: 'service_check_failed' });
  });

  it('이력 없음 + 성공 체크 → 단일 체크 폴백으로 캡처 (문서화된 동작)', () => {
    const r = evaluateCapture(SERVICE_HEALTHY_CONDITION, {
      service: { status: 'running', lastCheckOk: true },
    });
    expect(r).toEqual({ captured: true, reason: 'service_healthy_single_check' });
  });

  it('시작 중(starting) 상태도 alive로 간주 → 캡처', () => {
    const r = evaluateCapture(SERVICE_HEALTHY_CONDITION, {
      service: { status: 'starting', lastCheckOk: true },
    });
    expect(r.captured).toBe(true);
  });

  it('이력 제공 + 현재 성공: 연속 1회 → 아직 결정적 아님 (K=2)', () => {
    const r = evaluateCapture(SERVICE_HEALTHY_CONDITION, {
      service: { status: 'running', lastCheckOk: true },
      history: [{ ok: false }],
    });
    expect(r).toEqual({ captured: false, reason: 'service_not_decisive_up' });
  });

  it('이력 제공 + 연속 성공 2회(이력 1 + 현재 1) → 결정적 캡처', () => {
    const r = evaluateCapture(SERVICE_HEALTHY_CONDITION, {
      service: { status: 'running', lastCheckOk: true },
      history: [{ ok: true }],
    });
    expect(r).toEqual({ captured: true, reason: 'service_decisive_up' });
  });

  it('이력 [성공,실패] + 현재 성공 → 스텔러트 1 < K → 미캡처', () => {
    const r = evaluateCapture(SERVICE_HEALTHY_CONDITION, {
      service: { status: 'running', lastCheckOk: true },
      history: [{ ok: true }, { ok: false }],
    });
    expect(r.captured).toBe(false);
  });

  it('빈 이력 배열 + 현재 성공 → 스텔러트 1 < K → 미캡처 (이력 제공 시 K-of-N 적용)', () => {
    const r = evaluateCapture(SERVICE_HEALTHY_CONDITION, {
      service: { status: 'running', lastCheckOk: true },
      history: [],
    });
    expect(r).toEqual({ captured: false, reason: 'service_not_decisive_up' });
  });
});

describe('evaluateCapture: flag_submit', () => {
  it('제출 컨텍스트 없음 → 미캡처', () => {
    const r = evaluateCapture(FLAG_SUBMIT_CONDITION, {});
    expect(r).toEqual({ captured: false, reason: 'flag_submission_missing' });
  });

  it('정답 제출 → 캡처', () => {
    const r = evaluateCapture(FLAG_SUBMIT_CONDITION, {
      flagSubmission: { correct: true, normalized: 'flag{hill}' },
    });
    expect(r).toEqual({ captured: true, reason: 'flag_submitted_correct' });
  });

  it('오답 제출 → 미캡처', () => {
    const r = evaluateCapture(FLAG_SUBMIT_CONDITION, {
      flagSubmission: { correct: false, normalized: 'flag{wrong}' },
    });
    expect(r).toEqual({ captured: false, reason: 'flag_incorrect' });
  });

  it('expected 제공 + 정규화 일치 → 캡처', () => {
    const r = evaluateCapture(FLAG_SUBMIT_CONDITION, {
      flagSubmission: { correct: true, normalized: 'flag{hill}', expected: 'flag{hill}' },
    });
    expect(r.captured).toBe(true);
  });

  it('expected 제공 + 정규화 불일치 → 미캡처 (정답이어도 거부)', () => {
    const r = evaluateCapture(FLAG_SUBMIT_CONDITION, {
      flagSubmission: { correct: true, normalized: 'flag{a}', expected: 'flag{b}' },
    });
    expect(r).toEqual({ captured: false, reason: 'flag_normalized_mismatch' });
  });
});

describe('evaluateCapture: 방어 동작', () => {
  it('알 수 없는 조건 타입(런타임 우회) → 미캡처, 예외 없음', () => {
    const r = evaluateCapture(
      { type: 'custom_condition' } as unknown as Hill['captureCondition'],
      {},
    );
    expect(r).toEqual({ captured: false, reason: 'unknown_capture_condition' });
  });

  it('조건 자체가 undefined(런타임 우회) → 미캡처, 예외 없음', () => {
    const r = evaluateCapture(
      undefined as unknown as Hill['captureCondition'],
      {},
    );
    expect(r.captured).toBe(false);
    expect(typeof r.reason).toBe('string');
  });
});

// ── computeHoldPointsEvents (FR-K2) ────────────────────

describe('computeHoldPointsEvents', () => {
  it('경과 없음(now == 시작) → 빈 배열', () => {
    expect(
      computeHoldPointsEvents({
        eventId: 'e1', hillId: 'hill-1', teamId: 't1',
        holdRatePerSec: 2, heldSince: BASE, now: BASE, lastCreditedAt: null,
      }),
    ).toEqual([]);
  });

  it('now < 시작(시각 역행) → 빈 배열', () => {
    expect(
      computeHoldPointsEvents({
        eventId: 'e1', hillId: 'hill-1', teamId: 't1',
        holdRatePerSec: 2, heldSince: BASE,
        now: new Date(BASE.getTime() - 60_000), lastCreditedAt: null,
      }),
    ).toEqual([]);
  });

  it('에폭 정렬 120초 홀딩 → 60초 창 2개, 총점 = rate × 120 (노 드리프트)', () => {
    // BASE(2026-01-01T00:00:00Z)는 60초 에폭 경계에 정렬 — endAligned == now
    const drafts = computeHoldPointsEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1',
      holdRatePerSec: 2, heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 120_000), // +120초 (정렬)
      lastCreditedAt: null,
    });
    expect(drafts).toHaveLength(2);
    // 창 [0,60): 60초 × 2 = 120 / 창 [60,120): 60초 × 2 = 120 — 총 240 = 2 × 120
    expect(drafts.map((d) => d.pointsDelta)).toEqual([120, 120]);
    expect(drafts.map((d) => d.subject.windowStartTick)).toEqual([
      BASE_EPOCH, BASE_EPOCH + 60,
    ]);
    expect(drafts[0]!.type).toBe('KOTH_HOLD');
    expect(drafts[0]!.source).toBe('native');
    // 키: koth_hold:{hillId}:{teamId}:{windowStartTick}:{batchStartTick}
    expect(drafts[0]!.idempotencyKey).toBe(`koth_hold:hill-1:t1:${BASE_EPOCH}:${BASE_EPOCH}`);
    expect(drafts[1]!.idempotencyKey).toBe(`koth_hold:hill-1:t1:${BASE_EPOCH + 60}:${BASE_EPOCH}`);
  });

  it('에폭 비정렬 종료 → 크레딧은 정렬 경계까지, 부분 창은 다음 배치로 이연', () => {
    // endAligned = floor(now/60s)*60s — +90초 홀딩은 +60초 경계까지만 크레딧,
    // 나머지 30초는 다음 틱(경계 통과 시)에 크레딧된다 (유실 아님 — 이연).
    const drafts = computeHoldPointsEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1',
      holdRatePerSec: 2, heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 90_000), // +90초 (비정렬)
      lastCreditedAt: null,
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.pointsDelta).toBe(120); // 창 [0,60): 60초 × 2
    expect(drafts[0]!.subject.windowStartTick).toBe(BASE_EPOCH);
    // 이연 검증: 호출자가 지급 정수초로 lastCreditedAt을 전진시키면
    // 잔여 구간이 다음 배치에서 중복 없이 크레딧된다 (노 드리프트 계약).
    const nextBatch = computeHoldPointsEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1',
      holdRatePerSec: 2, heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 150_000), // +150초 → endAligned +120초
      lastCreditedAt: new Date(BASE_EPOCH * 1000 + 60_000), // +60초부터
    });
    const nextTotal = nextBatch.reduce((s, d) => s + d.pointsDelta, 0);
    expect(nextTotal).toBe(120); // 창 [60초, 120초): 60초 × 2
  });

  it('lastCreditedAt 우선 사용 (이전 크레딧 이후 구간만)', () => {
    const drafts = computeHoldPointsEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1',
      holdRatePerSec: 1, heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 90_000),
      lastCreditedAt: new Date(BASE_EPOCH * 1000 + 30_000), // +30초부터
    });
    // endAligned 절단: +90초 비정렬 종료 → +60초 경계까지 크레딧.
    // [30초, 60초] = 30초 × 1 = 30 (나머지 30초는 다음 배치로 이연)
    const total = drafts.reduce((s, d) => s + d.pointsDelta, 0);
    expect(total).toBe(30);
    expect(drafts[0]!.subject.creditStartTick).toBe(BASE_EPOCH + 30);
  });

  it('서브초 포함 구간 → 마지막 창이 나머지 흡수 (절단 범위 내 노 드리프트)', () => {
    const start = new Date(BASE_EPOCH * 1000 + 30_500); // 30.5초
    const now = new Date(BASE_EPOCH * 1000 + 90_500); // 90.5초
    const drafts = computeHoldPointsEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1',
      holdRatePerSec: 1, heldSince: start, now, lastCreditedAt: null,
    });
    // endAligned = +60초 경계 → [30.5초, 60초] = 29.5초 → floor 29초.
    // 마지막 창이 서브초 나머지를 흡수(totalWhole - allocated)한다.
    const total = drafts.reduce((s, d) => s + d.pointsDelta, 0);
    expect(total).toBe(29);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.subject.seconds).toBe(29);
  });

  it('서브초만 경과(500ms) → 빈 배열 (정수초 미만은 크레딧 안 함)', () => {
    const drafts = computeHoldPointsEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1',
      holdRatePerSec: 5, heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 500), lastCreditedAt: null,
    });
    expect(drafts).toEqual([]);
  });

  it('Invalid Date → 빈 배열 (예외 없음)', () => {
    expect(
      computeHoldPointsEvents({
        eventId: 'e1', hillId: 'hill-1', teamId: 't1',
        holdRatePerSec: 1, heldSince: new Date('invalid'), now: BASE, lastCreditedAt: null,
      }),
    ).toEqual([]);
    expect(
      computeHoldPointsEvents({
        eventId: 'e1', hillId: 'hill-1', teamId: 't1',
        holdRatePerSec: 1, heldSince: BASE, now: new Date('invalid'), lastCreditedAt: null,
      }),
    ).toEqual([]);
  });

  it('비유한 요율 → 요율 0 처리 (delta 0, 예외 없음)', () => {
    const drafts = computeHoldPointsEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1',
      holdRatePerSec: NaN, heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 120_000), lastCreditedAt: null,
    });
    expect(drafts.length).toBeGreaterThan(0);
    for (const d of drafts) expect(d.pointsDelta).toBe(0);
  });

  it('재시도 멱등: 같은 입력 반복 → 동일 키·동일 delta', () => {
    const input = {
      eventId: 'e1', hillId: 'hill-1', teamId: 't1',
      holdRatePerSec: 3, heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 200_000), lastCreditedAt: null,
    };
    expect(computeHoldPointsEvents(input)).toEqual(computeHoldPointsEvents(input));
  });

  it('연속 크레딧 시뮬레이션: 배치 간 키 충돌 없이 총점 보존 (정렬 전진 패턴)', () => {
    // 배치 A: [0초, 65초] — endAligned +60초 경계까지 크레딧(60초 × 3 = 180).
    // 호출자는 지급 정수초(정렬 경계)로 lastCreditedAt을 Advance하는 계약 —
    // 배치 B: [60초, 125초] → endAligned +120초까지 크레딧(60초 × 3 = 180).
    // 총점 = 3 × 120 (정렬 구간), 키 중복 없음, 부분 창 유실 없음.
    const rate = 3;
    const d1 = computeHoldPointsEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1',
      holdRatePerSec: rate, heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 65_000), lastCreditedAt: null,
    });
    expect(d1.reduce((s, d) => s + d.pointsDelta, 0)).toBe(rate * 60);
    const w1 = Math.floor(
      (Math.floor((BASE_EPOCH * 1000 + 65_000) / 60_000) * 60_000 -
        BASE_EPOCH * 1000) /
        1000,
    ); // 지급 정수초 (60)
    const d2 = computeHoldPointsEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1',
      holdRatePerSec: rate, heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 125_000),
      lastCreditedAt: new Date(BASE_EPOCH * 1000 + w1 * 1000),
    });
    expect(d2.reduce((s, d) => s + d.pointsDelta, 0)).toBe(rate * 60);
    const all = [...d1, ...d2];
    const total = all.reduce((s, d) => s + d.pointsDelta, 0);
    expect(total).toBe(rate * 120); // 정렬 구간 총점 (유실/중복 없음)
    const keys = all.map((d) => d.idempotencyKey);
    expect(new Set(keys).size).toBe(keys.length); // 배치 간 키 충돌 없음
  });
});

// ── computeCaptureTokenEvents (FR-K3) ──────────────────

describe('computeCaptureTokenEvents', () => {
  const token = {
    id: 'tok-1',
    issuedAt: BASE,
    expiresAt: new Date(BASE_EPOCH * 1000 + 300_000), // TTL 5분
    bonus: 50,
  };
  const config = { enabled: true, ttlSec: 300, bonus: 50 };

  it('비활성 → 빈 배열', () => {
    const drafts = computeCaptureTokenEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1', token,
      now: new Date(BASE_EPOCH * 1000 + 400_000),
      config: { ...config, enabled: false },
    });
    expect(drafts).toEqual([]);
  });

  it('아직 만료 전(now < expiresAt) → 빈 배열 (보너스 부여 시점 아님)', () => {
    const drafts = computeCaptureTokenEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1', token,
      now: new Date(BASE_EPOCH * 1000 + 100_000),
      config,
    });
    expect(drafts).toEqual([]);
  });

  it('만료 후 → KOTH_CAPTURE_BONUS 1건, 키 koth_tok:{tokenId} (토큰당 1회)', () => {
    const drafts = computeCaptureTokenEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1', token,
      now: new Date(BASE_EPOCH * 1000 + 400_000),
      config,
    });
    expect(drafts).toHaveLength(1);
    const d = drafts[0]!;
    expect(d.type).toBe('KOTH_CAPTURE_BONUS');
    expect(d.source).toBe('native');
    expect(d.teamId).toBe('t1');
    expect(d.pointsDelta).toBe(50);
    expect(d.idempotencyKey).toBe('koth_tok:tok-1');
    expect(d.subject).toMatchObject({
      mode: 'koth', hillId: 'hill-1', teamId: 't1', tokenId: 'tok-1', bonus: 50,
    });
  });

  it('정확히 만료 경계(now == expiresAt) → 보너스 부여 (expiresAt는 배타적 끝)', () => {
    const drafts = computeCaptureTokenEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1', token,
      now: token.expiresAt,
      config,
    });
    expect(drafts).toHaveLength(1);
  });

  it('토큰 스냅샷 bonus 비유한 → config.bonus 폴백', () => {
    const drafts = computeCaptureTokenEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1',
      token: { ...token, bonus: NaN },
      now: new Date(BASE_EPOCH * 1000 + 400_000),
      config,
    });
    expect(drafts[0]!.pointsDelta).toBe(50);
  });

  it('Invalid Date → 빈 배열 (예외 없음)', () => {
    const drafts = computeCaptureTokenEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1',
      token: { ...token, expiresAt: new Date('invalid') },
      now: BASE, config,
    });
    expect(drafts).toEqual([]);
  });

  it('같은 토큰 재평가(리플레이) → 동일 키 (원장 dedup)', () => {
    const now = new Date(BASE_EPOCH * 1000 + 400_000);
    const a = computeCaptureTokenEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1', token, now, config,
    });
    const b = computeCaptureTokenEvents({
      eventId: 'e1', hillId: 'hill-1', teamId: 't1', token, now, config,
    });
    expect(a).toEqual(b);
  });
});

// ── validateTokenOwnership (FR-K7) ─────────────────────

describe('validateTokenOwnership', () => {
  it('발급 팀 일치 → true', () => {
    expect(validateTokenOwnership({ teamId: 't1' }, 't1')).toBe(true);
  });

  it('타 팀 토큰 재사용 → false (거부)', () => {
    expect(validateTokenOwnership({ teamId: 't1' }, 't2')).toBe(false);
  });

  it('빈 문자열 팀 ID도 동일 규칙', () => {
    expect(validateTokenOwnership({ teamId: '' }, '')).toBe(true);
    expect(validateTokenOwnership({ teamId: '' }, 't1')).toBe(false);
  });
});

// ── evaluateAutoRelease (FR-K8) ────────────────────────

describe('evaluateAutoRelease', () => {
  it('홀더 없음 → 해제 불필요, 크레딧 0', () => {
    expect(
      evaluateAutoRelease({ ownerTeamId: null, heldSince: BASE, now: BASE, graceMin: 10 }),
    ).toEqual({ release: false, creditSeconds: 0 });
  });

  it('홀더 있음 + 시작 시각 불명(null) → 보수적: 해제 안 함, 크레딧 0', () => {
    expect(
      evaluateAutoRelease({ ownerTeamId: 't1', heldSince: null, now: BASE, graceMin: 10 }),
    ).toEqual({ release: false, creditSeconds: 0 });
  });

  it('유예 기간 미만 → 아직 해제 안 함, 누적 정수초 보고', () => {
    const r = evaluateAutoRelease({
      ownerTeamId: 't1', heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 300_000), // 5분
      graceMin: 10,
    });
    expect(r).toEqual({ release: false, creditSeconds: 300 });
  });

  it('정확히 유예 기간 도달 → 해제 (경계 포함)', () => {
    const r = evaluateAutoRelease({
      ownerTeamId: 't1', heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 600_000), // 정확히 10분
      graceMin: 10,
    });
    expect(r.release).toBe(true);
    expect(r.creditSeconds).toBe(600);
  });

  it('유예 초과 → 해제, 홀딩 크레딧 = 경과 정수초', () => {
    const r = evaluateAutoRelease({
      ownerTeamId: 't1', heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 900_500), // 900.5초
      graceMin: 10,
    });
    expect(r.release).toBe(true);
    expect(r.creditSeconds).toBe(900); // 서브초 버림
  });

  it('유예 0분 → 즉시 해제', () => {
    const r = evaluateAutoRelease({
      ownerTeamId: 't1', heldSince: BASE, now: BASE, graceMin: 0,
    });
    expect(r).toEqual({ release: true, creditSeconds: 0 });
  });

  it('서브초 유예(0.5분 = 30초) → 경계 정확', () => {
    const before = evaluateAutoRelease({
      ownerTeamId: 't1', heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 29_000), graceMin: 0.5,
    });
    expect(before.release).toBe(false);
    const after = evaluateAutoRelease({
      ownerTeamId: 't1', heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 + 31_000), graceMin: 0.5,
    });
    expect(after.release).toBe(true);
    expect(after.creditSeconds).toBe(31);
  });

  it('now < heldSince (시각 역행) → 경과 0 클램프', () => {
    const r = evaluateAutoRelease({
      ownerTeamId: 't1', heldSince: BASE,
      now: new Date(BASE_EPOCH * 1000 - 60_000), graceMin: 10,
    });
    expect(r).toEqual({ release: false, creditSeconds: 0 });
  });

  it('비유한 graceMin → 0(즉시 해제) 처리 (방어)', () => {
    const r = evaluateAutoRelease({
      ownerTeamId: 't1', heldSince: BASE, now: BASE, graceMin: NaN,
    });
    expect(r.release).toBe(true);
  });

  it('Invalid Date → 해제 안 함 (방어)', () => {
    const r = evaluateAutoRelease({
      ownerTeamId: 't1', heldSince: BASE, now: new Date('invalid'), graceMin: 10,
    });
    expect(r).toEqual({ release: false, creditSeconds: 0 });
  });
});

// ── evaluateKingFileState (FR-K9) ──────────────────────

describe('evaluateKingFileState', () => {
  it('파일 없음/판독 불가(null) → corrupted', () => {
    expect(evaluateKingFileState(null)).toEqual({ state: 'corrupted', teamName: null });
  });

  it('빈 문자열/공백만 → empty (팀명 미기재)', () => {
    expect(evaluateKingFileState('')).toEqual({ state: 'empty', teamName: null });
    expect(evaluateKingFileState('   \n\t ')).toEqual({ state: 'empty', teamName: null });
  });

  it('팀명 기재 → valid, 팀명 = trim(내용)', () => {
    expect(evaluateKingFileState('team-alpha')).toEqual({
      state: 'valid', teamName: 'team-alpha',
    });
    expect(evaluateKingFileState('  team-beta \n')).toEqual({
      state: 'valid', teamName: 'team-beta',
    });
  });
});

// ── computeCorruptedIntervalEvents (FR-K9) ─────────────

describe('computeCorruptedIntervalEvents', () => {
  const intervalStart = BASE;
  const intervalEnd = new Date(BASE_EPOCH * 1000 + 60_000);

  it('corrupted → 점수 이벤트 없음 + 관리자 알림 제안', () => {
    const r = computeCorruptedIntervalEvents({
      eventId: 'e1', hillId: 'hill-1', hillName: 'Main Hill',
      intervalStart, intervalEnd,
      evaluation: { state: 'corrupted', teamName: null },
    });
    expect(r.events).toEqual([]); // FR-K9: 손상 인터벌에는 점수 없음
    expect(r.notification).not.toBeNull();
    expect(r.notification!.channel).toBe('announcement');
    expect(r.notification!.message).toContain('Main Hill');
    expect(r.notification!.metadata).toMatchObject({
      hillId: 'hill-1', eventId: 'e1', state: 'corrupted',
    });
  });

  it('empty → 점수 이벤트 없음 + 알림 제안 (팀명 기재 권고)', () => {
    const r = computeCorruptedIntervalEvents({
      eventId: 'e1', hillId: 'hill-1', hillName: 'Main Hill',
      intervalStart, intervalEnd,
      evaluation: { state: 'empty', teamName: null },
    });
    expect(r.events).toEqual([]);
    expect(r.notification!.message).toContain('no team name');
  });

  it('valid → 이벤트 없음, 알림 없음 (점수는 홀딩 엔진 담당)', () => {
    const r = computeCorruptedIntervalEvents({
      eventId: 'e1', hillId: 'hill-1', hillName: 'Main Hill',
      intervalStart, intervalEnd,
      evaluation: { state: 'valid', teamName: 'team-alpha' },
    });
    expect(r.events).toEqual([]);
    expect(r.notification).toBeNull();
  });
});

// ── computeRotationEvents (FR-K4) ──────────────────────

describe('computeRotationEvents', () => {
  const hills = [
    { id: 'h1', name: 'Hill One' },
    { id: 'h2', name: 'Hill Two' },
    { id: 'h3', name: 'Hill Three' },
  ];
  const rotation = { enabled: true, intervalMin: 30 };
  const eventStart = BASE;

  it('로테이션 비활성 → 모든 언덕 활성', () => {
    const r = computeRotationEvents({
      hills, rotation: { enabled: false, intervalMin: 30 }, eventStart,
      now: new Date(BASE_EPOCH * 1000 + 7200_000),
    });
    expect(r.activeHillIds).toEqual(['h1', 'h2', 'h3']);
    expect(r.rotated).toBe(false);
    expect(r.reason).toBe('rotation_disabled');
  });

  it('윈도우 0 (이벤트 시작) → 첫 언덕, 아직 로테이션 안 됨', () => {
    const r = computeRotationEvents({ hills, rotation, eventStart, now: eventStart });
    expect(r.activeHillIds).toEqual(['h1']);
    expect(r.rotated).toBe(false);
    expect(r.reason).toBe('rotation_initial_window');
  });

  it('윈도우 내 임의 시각 → 같은 언덕 (경계 전)', () => {
    const r = computeRotationEvents({
      hills, rotation, eventStart,
      now: new Date(BASE_EPOCH * 1000 + 29 * 60_000 + 59_000), // 29분 59초
    });
    expect(r.activeHillIds).toEqual(['h1']);
    expect(r.rotated).toBe(false);
  });

  it('윈도우 경계 → 다음 언덕으로 교체, rotated true', () => {
    const r = computeRotationEvents({
      hills, rotation, eventStart,
      now: new Date(BASE_EPOCH * 1000 + 30 * 60_000), // 정확히 30분
    });
    expect(r.activeHillIds).toEqual(['h2']);
    expect(r.rotated).toBe(true);
    expect(r.reason).toBe('rotation_active');
  });

  it('윈도우 순환: 60분 → h3, 90분 → h1 (래핑), 120분 → h2', () => {
    for (const [min, expected] of [[60, 'h3'], [90, 'h1'], [120, 'h2']] as const) {
      const r = computeRotationEvents({
        hills, rotation, eventStart,
        now: new Date(BASE_EPOCH * 1000 + min * 60_000),
      });
      expect(r.activeHillIds).toEqual([expected]);
      expect(r.rotated).toBe(true);
    }
  });

  it('이벤트 시작 전 시각(now < eventStart) → 윈도우 0 클램프', () => {
    const r = computeRotationEvents({
      hills, rotation, eventStart,
      now: new Date(BASE_EPOCH * 1000 - 3600_000),
    });
    expect(r.activeHillIds).toEqual(['h1']);
    expect(r.rotated).toBe(false);
  });

  it('언덕 목록 비어있음 → 빈 배열 (예외 없음)', () => {
    const r = computeRotationEvents({
      hills: [], rotation, eventStart, now: eventStart,
    });
    expect(r).toEqual({ activeHillIds: [], rotated: false, reason: 'no_hills' });
  });

  it('잘못된 intervalMin(0/비유한) → 전체 언덕 활성 (방어)', () => {
    for (const intervalMin of [0, -5, NaN, Infinity]) {
      const r = computeRotationEvents({
        hills, rotation: { enabled: true, intervalMin }, eventStart, now: eventStart,
      });
      expect(r.activeHillIds).toEqual(['h1', 'h2', 'h3']);
      expect(r.reason).toBe('invalid_rotation_config');
    }
  });

  it('언덕 1개 → 항상 같은 언덕', () => {
    const r = computeRotationEvents({
      hills: [{ id: 'solo', name: 'Solo' }], rotation, eventStart,
      now: new Date(BASE_EPOCH * 1000 + 999 * 60_000),
    });
    expect(r.activeHillIds).toEqual(['solo']);
    expect(r.rotated).toBe(true);
  });
});

// 현실적인 날짜 범위 — Date 한계(연 275760) 부근은 밀리초 연산 시 오버플로
// (Invalid Date) 위험이 있어 속성 테스트는 2020~2035 범위로 제한한다.
const realisticDateArb = fc.date({
  noInvalidDate: true,
  min: new Date('2020-01-01T00:00:00Z'),
  max: new Date('2035-01-01T00:00:00Z'),
});

// ── P3: evaluateCapture 퍼즈 (예외 없음) ───────────────

// 런타임 미지정 조건 타입(예: 'custom')도 퍼즈 대상 — TS 유니온 밖의 값을
// 캐스팅으로 주입한다 (엔진은 unknown 조건에 대해 예외 없이 미캡처 반환).
const conditionArb = fc.oneof(
  fc.record({ type: fc.constant('service_healthy' as const), serviceId: fc.string() }),
  fc.record({ type: fc.constant('flag_submit' as const), challengeId: fc.string() }),
  fc.record({ type: fc.string() }),
) as fc.Arbitrary<Hill['captureCondition']>;

// 서비스 status는 열거값 + 임의 문자열(런타임 우회)을 퍼즈한다 — 엔진은
// 등식 비교만 하므로 미지정 문자열도 예외를 던지지 않는다.
const statusArb = fc.oneof(
  fc.constantFrom<ServiceStatus>(
    'stopped', 'starting', 'running', 'unhealthy', 'stopped_by_user',
  ),
  fc.string(),
) as fc.Arbitrary<ServiceStatus>;

const contextArb: fc.Arbitrary<Parameters<typeof evaluateCapture>[1]> = fc.record({
  service: fc.option(
    fc.record({
      status: statusArb,
      lastCheckOk: fc.oneof(fc.boolean(), fc.constant(null)),
    }),
    { nil: undefined },
  ),
  flagSubmission: fc.option(
    fc.record({
      correct: fc.boolean(),
      normalized: fc.string(),
      expected: fc.option(fc.string(), { nil: undefined }),
    }),
    { nil: undefined },
  ),
  history: fc.option(
    fc.array(fc.record({ ok: fc.boolean() }), { maxLength: 6 }),
    { nil: undefined },
  ),
});

describe('P3: evaluateCapture는 어떤 조건/컨텍스트 조합에서도 예외 없이 반환', () => {
  it('결과 형태 불변식: captured boolean + reason string', () => {
    fc.assert(
      fc.property(conditionArb, contextArb, (condition, context) => {
        const r = evaluateCapture(condition, context);
        expect(typeof r.captured).toBe('boolean');
        expect(typeof r.reason).toBe('string');
        expect(r.reason.length).toBeGreaterThan(0);
      }),
      { numRuns: 300 },
    );
  });

  it('조건/컨텍스트 중 하나가 undefined여도 예외 없음', () => {
    fc.assert(
      fc.property(
        fc.option(conditionArb, { nil: undefined }),
        fc.option(contextArb, { nil: undefined }),
        (condition, context) => {
          const r = evaluateCapture(
            condition as Hill['captureCondition'],
            context ?? {},
          );
          expect(typeof r.captured).toBe('boolean');
        },
      ),
      { numRuns: 100 },
    );
  });
});

// ── P2: computeHoldPointsEvents 속성 (노 드리프트·폭증 없음) ──

describe('P2: computeHoldPointsEvents 속성', () => {
  // endAligned 계약: 크레딧 종료는 60초 에폭 경계로 절단된다 (창 delta의
  // 실행 시점 독립성 — 부분 창은 다음 배치로 이연, 유실 아님).
  const alignedEnd = (d: Date): number =>
    Math.floor(d.getTime() / 60_000) * 60_000;

  it('임의 경과 시간 → 총점 === rate × (정렬 경계까지의 정수초), 초안 수 ≤ ceil(경과/60)+1', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100 }), // holdRatePerSec (정수 — 데이터 모델)
        realisticDateArb, // 시작
        fc.integer({ min: 0, max: 7200 }), // 경과 정수초
        fc.integer({ min: 0, max: 7200 }), // lastCreditedAt 오프셋(초)
        fc.string({ minLength: 1, maxLength: 12 }), // hillId
        fc.string({ minLength: 1, maxLength: 12 }), // teamId
        fc.string({ minLength: 1, maxLength: 12 }), // eventId
        (rate, start, elapsedSec, offsetSec, hillId, teamId, eventId) => {
          const now = new Date(start.getTime() + elapsedSec * 1000);
          const lastCreditedAt =
            offsetSec > 0 ? new Date(start.getTime() + offsetSec * 1000) : null;
          const drafts = computeHoldPointsEvents({
            eventId, hillId, teamId, holdRatePerSec: rate, heldSince: start, now, lastCreditedAt,
          });

          const effStartMs = lastCreditedAt ? lastCreditedAt.getTime() : start.getTime();
          // 노 드리프트 불변식: 총점 === rate × (endAligned - effStart) 정수초
          const totalWhole = Math.max(
            0,
            Math.floor((alignedEnd(now) - effStartMs) / 1000),
          );
          const total = drafts.reduce((s, d) => s + d.pointsDelta, 0);
          expect(total).toBe(rate * totalWhole);
          // 구현의 seconds 배스가 독립 공식과 정합 (장부 결합 검증)
          const secondsSum = drafts.reduce((s, d) => s + (d.subject.seconds as number), 0);
          expect(secondsSum).toBe(totalWhole);
          // 폭증 방지: 창당 1건 배치
          expect(drafts.length).toBeLessThanOrEqual(Math.ceil(totalWhole / 60) + 1);
          // 키 형식 + 배치 내 유니크
          const keys = drafts.map((d) => d.idempotencyKey);
          expect(new Set(keys).size).toBe(keys.length);
          for (const d of drafts) {
            expect(d.type).toBe('KOTH_HOLD');
            expect(d.pointsDelta).toBe(rate * (d.subject.seconds as number));
            expect(d.idempotencyKey.startsWith(`koth_hold:${hillId}:${teamId}:`)).toBe(true);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('연속 크레딧 2배치 → 배치별 총점 === rate × 지급 정수초, 키 충돌 없음, 드리프트 유한', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 50 }), // rate
        realisticDateArb,
        fc.integer({ min: 2, max: 7200 }), // 전체 경과 정수초
        fc.integer({ min: 1, max: 7199 }), // 배치 분할 지점(초)
        fc.string({ minLength: 1, maxLength: 12 }),
        fc.string({ minLength: 1, maxLength: 12 }),
        (rate, start, totalSec, splitRaw, hillId, teamId) => {
          const split = Math.min(splitRaw, totalSec - 1);
          const end = new Date(start.getTime() + totalSec * 1000);
          const mid = new Date(start.getTime() + split * 1000);

          // 배치 1: [시작, 분할점] — 호출자는 지급 정수초로 lastCreditedAt Advance
          const d1 = computeHoldPointsEvents({
            eventId: 'e', hillId, teamId, holdRatePerSec: rate,
            heldSince: start, now: mid, lastCreditedAt: null,
          });
          const w1 = Math.max(0, Math.floor((alignedEnd(mid) - start.getTime()) / 1000));
          expect(d1.reduce((s, d) => s + d.pointsDelta, 0)).toBe(rate * w1);
          // 지급 정수초(Σ subject.seconds)가 독립 공식과 정합 — 호출자는 이 값으로
          // lastCreditedAt을 전진시키는 계약 (배치 경계 중복/유실 방지).
          expect(d1.reduce((s, d) => s + (d.subject.seconds as number), 0)).toBe(w1);

          const lastCredited2 = new Date(start.getTime() + w1 * 1000);
          const d2 = computeHoldPointsEvents({
            eventId: 'e', hillId, teamId, holdRatePerSec: rate,
            heldSince: start, now: end,
            lastCreditedAt: lastCredited2,
          });
          const w2 = Math.max(
            0,
            Math.floor((alignedEnd(end) - lastCredited2.getTime()) / 1000),
          );
          expect(d2.reduce((s, d) => s + d.pointsDelta, 0)).toBe(rate * w2);
          expect(d2.reduce((s, d) => s + (d.subject.seconds as number), 0)).toBe(w2);

          const all = [...d1, ...d2];
          const total = all.reduce((s, d) => s + d.pointsDelta, 0);
          expect(total).toBe(rate * (w1 + w2)); // 중복 크레딧 없음

          // 드리프트 유한: 배치당 최대 1창(60초) 이연 — 누적 ≤ 전체 정수초,
          // ≥ 전체 - 60초 (부분 창 유실 없음)
          expect(w1 + w2).toBeLessThanOrEqual(totalSec);
          expect(w1 + w2).toBeGreaterThanOrEqual(totalSec - 60);

          // 배치 간 키 충돌 없음 (같은 창을 공유해도 배치 세그먼트로 구분)
          const keys = all.map((d) => d.idempotencyKey);
          expect(new Set(keys).size).toBe(keys.length);
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ── P4: computeRotationEvents 속성 (비어있지 않음·시간 분할) ──

describe('P4: computeRotationEvents 속성', () => {
  const hillsArb = fc.array(
    fc.record({
      id: fc.string({ minLength: 1, maxLength: 10 }),
      name: fc.string({ minLength: 1, maxLength: 10 }),
    }),
    { minLength: 1, maxLength: 8 },
  );

  it('유효 설정 → 활성 언덕 항상 비어있지 않음 + 윈도우=index 매핑', () => {
    fc.assert(
      fc.property(
        hillsArb,
        fc.integer({ min: 1, max: 240 }), // intervalMin
        realisticDateArb, // eventStart
        realisticDateArb, // now
        (hills, intervalMin, eventStart, now) => {
          const r = computeRotationEvents({
            hills,
            rotation: { enabled: true, intervalMin },
            eventStart,
            now,
          });
          // 비어있지 않음
          expect(r.activeHillIds.length).toBeGreaterThan(0);
          // 윈도우 인덱스 = floor(클램프 경과 / 인터벌), 활성 = hills[idx % n]
          const idx = Math.floor(
            Math.max(0, now.getTime() - eventStart.getTime()) / (intervalMin * 60_000),
          );
          expect(r.activeHillIds).toEqual([hills[idx % hills.length]!.id]);
          expect(r.rotated).toBe(idx >= 1);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('시간이 윈도우로 분할됨: 경계 k에서 언덕 k, 경계-1ms에서 동일, 다음 경계에서 언덕 k+1', () => {
    fc.assert(
      fc.property(
        hillsArb,
        fc.integer({ min: 1, max: 120 }),
        realisticDateArb,
        (hills, intervalMin, eventStart) => {
          const windowMs = intervalMin * 60_000;
          for (let k = 0; k <= 2; k++) {
            const boundary = new Date(eventStart.getTime() + k * windowMs);
            const at = computeRotationEvents({
              hills, rotation: { enabled: true, intervalMin }, eventStart, now: boundary,
            });
            const justBefore = computeRotationEvents({
              hills, rotation: { enabled: true, intervalMin }, eventStart,
              now: new Date(boundary.getTime() + windowMs - 1),
            });
            const nextBoundary = computeRotationEvents({
              hills, rotation: { enabled: true, intervalMin }, eventStart,
              now: new Date(boundary.getTime() + windowMs),
            });
            expect(at.activeHillIds).toEqual([hills[k % hills.length]!.id]);
            expect(justBefore.activeHillIds).toEqual([hills[k % hills.length]!.id]);
            expect(nextBoundary.activeHillIds).toEqual([hills[(k + 1) % hills.length]!.id]);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});