/**
 * Cyber Range 네이티브 채점 엔진 (순수 함수 — DB/부수효과 없음, FR-C1..C4).
 *
 * 이 모듈은 레인지 도메인 입력을 받아 채점 이벤트 초안(ScoringEventDraft 호환)을
 * 계산한다. 영속화는 호출자(API/워커 계층)의 책임이며, 초안은 결정적 멱등성 키를
 * 가진다 (같은 입력 → 같은 키, ADR-004). 공격방어(engines/attackdefense.ts)와
 * 동일한 패턴: 순수 계산 + 멱등 키 + 방어적 입력 처리(예외 대신 빈 배열/기본값).
 *
 * 채점 3종 (§3.1.4):
 * - 목표 점수(RANGE_OBJECTIVE_POINT): 키 `range-obj:{teamId}:{templateId}:{version}:{objectiveId}`
 *   — 템플릿 버전이 키에 포함되므로 템플릿 업데이트 후 동일 목표 재채점이
 *   새 버전으로 따로 지급된다 (버저닝 전략과 정합).
 * - 업틱 보너스(RANGE_UPTIME_BONUS): 헬스체크 워커가 헬시 윈도우를 누적하고
 *   시간당 플러시. 키 `range-up:{teamId}:{windowStartIso}` — 윈도우 시작이
 *   결정적이면 재시도/리플레이 안전.
 * - 쿼터 페널티(RANGE_QUOTA_PENALTY): 초과 정책(FR-C3)에 따른 강제 재시작마다
 *   1회. 키 `range-pen:{instanceId}:{restartCount}` — 재시작 횟수가 키에
 *   포함되므로 재시작마다 별도 페널티, 같은 재시작의 재시도는 멱등.
 */
import { z } from 'zod';
import type { ScoringEventDraft } from '../ledger/types.js';
import type { InstanceSpec } from '../providers/types.js';
import type {
  CyberRangeConfig,
  RangeNode,
  RangeObjective,
  RangeQuota,
  RangeScoringEventType,
} from '../api/m5-types.js';

/**
 * 레인지 채점 초안 — 공유 ScoringEventDraft의 확장.
 * 공유 ScoringEventType에 RANGE_* 3종이 추가되면(Wave 2 프로모션) 이 별칭은
 * 공유 타입과 구조적으로 동일해진다. interface extends 대신 Omit+intersection을
 * 쓰는 이유: 더 넓은 유니온으로의 확장은 extends에서 불변성 오류가 난다.
 */
export type CyberRangeDraft = Omit<ScoringEventDraft, 'type'> & {
  type: ScoringEventDraft['type'] | RangeScoringEventType;
};

// ─────────────────────────────────────────────
// 설정 기본값 (§3.1.6)
// ─────────────────────────────────────────────

/** 이벤트 설정 cyberRange 섹션 기본값 (plan §3.1.6) */
export const DEFAULT_CYBER_RANGE_CONFIG: CyberRangeConfig = {
  instanceTtl: { idleStopMin: 60, destroyHr: 12 },
  maxConcurrentEnvironments: 1,
  quotas: { cpu: '1', memoryMb: 512, diskMb: 1024 },
  overrunPolicy: 'restart',
  scoring: { enabled: true, uptimeBonusPerHour: 10, quotaPenaltyPoints: 5 },
};

/**
 * 이벤트 설정에서 cyberRange 섹션을 추출해 기본값과 병합한다.
 * 공유 EventConfig에 cyberRange가 아직 없으므로 unknown 입력을 받는다
 * (호출자는 event.config를 그대로 전달).
 *
 * 프로토타입 오염: 입력은 이벤트 config JSONB(DB 직격)라 `__proto__` 키를
 * 가질 수 있다. 객체 스프레드는 `__proto__`를 프로토타입 setter가 아닌
 * 일반 own 데이터 프로퍼티로 복사(CreateDataProperty 시맨틱)하므로
 * 오염하지 않는다. 구조적 클론(structuredClone)은 DEFAULT 상수의 중첩
 * 객체를 공유하지 않도록 보호한다.
 */
export function getCyberRangeConfig(eventConfig: unknown): CyberRangeConfig {
  const raw = (eventConfig as { cyberRange?: Partial<CyberRangeConfig> } | null)
    ?.cyberRange;
  if (raw === null || raw === undefined) {
    return structuredClone(DEFAULT_CYBER_RANGE_CONFIG);
  }
  // 섹션 단위 부분 지정 허용 — 기본값과 얕은 병합(섹션 내 중첩은 기본값 유지)
  return {
    ...structuredClone(DEFAULT_CYBER_RANGE_CONFIG),
    ...structuredClone(raw),
    instanceTtl: {
      ...DEFAULT_CYBER_RANGE_CONFIG.instanceTtl,
      ...(raw.instanceTtl ?? {}),
    },
    quotas: { ...DEFAULT_CYBER_RANGE_CONFIG.quotas, ...(raw.quotas ?? {}) },
    scoring: { ...DEFAULT_CYBER_RANGE_CONFIG.scoring, ...(raw.scoring ?? {}) },
  };
}

// ─────────────────────────────────────────────
// 템플릿 zod 검증 (FR-C1 — 단위 테스트 대상)
// ─────────────────────────────────────────────

/** 노드 쿼터 스키마 — cpu는 docker CPUShares 문자열, diskMb는 advisory */
export const rangeQuotaSchema = z.object({
  cpu: z.string().min(1).max(20).optional(),
  memoryMb: z.number().int().positive().max(1048576).optional(),
  diskMb: z.number().int().positive().max(10485760).optional(),
});

/** 목표 완료 판정 스키마 */
export const rangeObjectiveCheckSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('flag') }),
  z.object({ type: z.literal('health') }),
  z.object({ type: z.literal('manual') }),
]);

/** 레인지 목표 스키마 */
export const rangeObjectiveSchema = z.object({
  id: z.string().min(1).max(100),
  title: z.string().min(1).max(200),
  points: z.number().int().min(0).max(100000),
  check: rangeObjectiveCheckSchema,
});

/** 토폴로지 노드 스키마 */
export const rangeNodeSchema = z.object({
  name: z.string().min(1).max(100),
  image: z.string().max(300).optional(),
  command: z.string().max(2000).optional(),
  ports: z
    .array(
      z.object({
        internal: z.number().int().min(1).max(65535),
        protocol: z.enum(['http', 'tcp', 'udp']),
      }),
    )
    .optional(),
  healthcheck: z
    .object({
      type: z.enum(['http', 'tcp']),
      path: z.string().max(500).optional(),
      expectStatus: z.number().int().min(100).max(599).optional(),
      expectBody: z.string().max(500).optional(),
      port: z.number().int().min(1).max(65535).optional(),
    })
    .optional(),
  resources: rangeQuotaSchema.optional(),
});

/** 레인지 템플릿 본문 스키마 (생성/업데이트 입력) */
export const rangeTemplateBodySchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'slug must be lowercase alphanumeric with dashes'),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).nullish(),
  topology: z.array(rangeNodeSchema).min(1).max(32),
  quotas: rangeQuotaSchema,
  objectives: z.array(rangeObjectiveSchema).min(0).max(64),
});

/** 템플릿 상태 스키마 */
export const rangeTemplateStatusSchema = z.enum([
  'draft',
  'published',
  'archived',
]);

// ─────────────────────────────────────────────
// 목표 점수 (FR-C1 objectives 채점)
// ─────────────────────────────────────────────

/** computeObjectivePointEvents 입력 */
export interface ObjectivePointInput {
  eventId: string;
  teamId: string;
  /** 템플릿 식별자 — 멱등 키 구성 요소 */
  templateId: string;
  /** 템플릿 버전 — 키에 포함되어 버전별 목표 점수를 분리한다 */
  templateVersion: number;
  objective: Pick<RangeObjective, 'id' | 'title' | 'points'>;
}

/**
 * 목표 1건 완료에 대한 채점 이벤트 초안 (FR-C1).
 *
 * 생성 규칙: RANGE_OBJECTIVE_POINT 1건.
 * - delta = objective.points (비유한 값은 0)
 * - 키 `range-obj:{teamId}:{templateId}:{version}:{objectiveId}` —
 *   같은 팀/템플릿/버전/목표는 멱등 (원장 UNIQUE 키가 중복 지급 차단).
 * - 점수 0인 목표도 초안을 반환한다 (성공 기록으로 원장에 남아 감사에 활용).
 *   호출자가 점수 0 목표를 지급하지 않으려면 points > 0 필터링 가능.
 */
export function computeObjectivePointEvents(
  input: ObjectivePointInput,
): CyberRangeDraft[] {
  const points = Number.isFinite(input.objective.points)
    ? Math.floor(input.objective.points)
    : 0;
  const version = Number.isFinite(input.templateVersion)
    ? Math.floor(input.templateVersion)
    : 1;
  return [
    {
      eventId: input.eventId,
      teamId: input.teamId,
      type: 'RANGE_OBJECTIVE_POINT',
      source: 'native',
      pointsDelta: points,
      idempotencyKey: `range-obj:${input.teamId}:${input.templateId}:${version}:${input.objective.id}`,
      subject: {
        mode: 'cyber_range',
        templateId: input.templateId,
        templateVersion: version,
        objectiveId: input.objective.id,
        objectiveTitle: input.objective.title,
        check: 'declared_by_template',
      },
    },
  ];
}

/**
 * 목표 완료 판정의 순수 상태 머신 (FR-C1 check 타입별).
 *
 * - 'flag': 컨텍스트에 `flag` 문자열이 있고(비어있지 않음) 기대값과 일치하면
 *   완료. 기대값 미지정 시 임의의 비어있지 않은 플래그로 완료 (템플릿이
 *   이벤트 시크릿 HMAC 검증을 위임하는 경우).
 * - 'health': 컨텍스트 `healthy === true`이면 완료.
 * - 'manual': 컨텍스트 `manualComplete === true`이면 완료 (강사/조직자 확인).
 * 그 외는 미완료 + 사유 문자열 반환.
 */
export function evaluateObjectiveCheck(
  check: { type: 'flag' | 'health' | 'manual' },
  context: Record<string, unknown>,
): { complete: boolean; reason: string } {
  switch (check.type) {
    case 'flag': {
      const flag = context.flag;
      if (typeof flag !== 'string' || flag.length === 0) {
        return { complete: false, reason: 'flag_missing' };
      }
      const expected = context.expectedFlag;
      if (typeof expected === 'string' && expected.length > 0) {
        return flag === expected
          ? { complete: true, reason: 'flag_match' }
          : { complete: false, reason: 'flag_mismatch' };
      }
      return { complete: true, reason: 'flag_provided' };
    }
    case 'health': {
      return context.healthy === true
        ? { complete: true, reason: 'health_ok' }
        : { complete: false, reason: 'health_not_ok' };
    }
    case 'manual': {
      return context.manualComplete === true
        ? { complete: true, reason: 'manual_verified' }
        : { complete: false, reason: 'manual_pending' };
    }
    default:
      return { complete: false, reason: 'unknown_check_type' };
  }
}

// ─────────────────────────────────────────────
// 업틱 보너스 (FR-C3 헬시 윈도우 → §3.1.4 시간당 플러시)
// ─────────────────────────────────────────────

/** computeUptimeBonusEvents 입력 */
export interface UptimeBonusInput {
  eventId: string;
  teamId: string;
  /** 헬시 누적 윈도우의 시작 시각 — 멱등 키의 결정적 성분 */
  windowStart: Date;
  /** 윈도우 내 헬시 시간(분) — 헬스체크 워커가 누적 */
  healthyMinutes: number;
  /** 시간당 보너스 점수 (CyberRangeConfig.scoring.uptimeBonusPerHour) */
  uptimeBonusPerHour: number;
}

/**
 * 업틱 보너스 채점 이벤트 초안 (§3.1.4).
 *
 * 생성 규칙: 계산된 보너스(delta)가 1점 이상일 때 RANGE_UPTIME_BONUS 1건.
 * - delta = floor(uptimeBonusPerHour × healthyMinutes / 60)
 *   (예: 10/시간 요율이면 헬시 6분 이상이어야 1점 — 짧은 윈도우는 무음)
 * - 키 `range-up:{teamId}:{windowStartIso}` — 같은 윈도우 재플러시는 멱등.
 * - 헬시 시간 0 이하 / 비유한 값 / Invalid Date / delta ≤ 0이면 빈 배열.
 */
export function computeUptimeBonusEvents(
  input: UptimeBonusInput,
): CyberRangeDraft[] {
  if (
    !Number.isFinite(input.healthyMinutes) ||
    input.healthyMinutes <= 0 ||
    !Number.isFinite(input.uptimeBonusPerHour) ||
    Number.isNaN(input.windowStart.getTime())
  ) {
    return [];
  }
  const delta = Math.floor(
    (input.uptimeBonusPerHour * input.healthyMinutes) / 60,
  );
  if (delta <= 0) {
    return [];
  }
  return [
    {
      eventId: input.eventId,
      teamId: input.teamId,
      type: 'RANGE_UPTIME_BONUS',
      source: 'native',
      pointsDelta: delta,
      idempotencyKey: `range-up:${input.teamId}:${input.windowStart.toISOString()}`,
      subject: {
        mode: 'cyber_range',
        windowStart: input.windowStart.toISOString(),
        healthyMinutes: input.healthyMinutes,
        uptimeBonusPerHour: input.uptimeBonusPerHour,
      },
    },
  ];
}

// ─────────────────────────────────────────────
// 쿼터 페널티 (FR-C3 초과 정책)
// ─────────────────────────────────────────────

/** computeQuotaPenaltyEvents 입력 */
export interface QuotaPenaltyInput {
  eventId: string;
  teamId: string;
  instanceId: string;
  /** 현재 재시작 횟수 — 키에 포함되어 재시작마다 별도 페널티 */
  restartCount: number;
  /** 재시작당 페널티 점수 (CyberRangeConfig.scoring.quotaPenaltyPoints) */
  quotaPenaltyPoints: number;
}

/**
 * 쿼터 초과 페널티 채점 이벤트 초안 (§3.1.4, FR-C3 초과 정책).
 *
 * 생성 규칙: RANGE_QUOTA_PENALTY 1건 (강제 재시작 시).
 * - delta = -floor(quotaPenaltyPoints) (음수)
 * - 키 `range-pen:{instanceId}:{restartCount}` — 같은 재시작의 재시도는
 *   멱등, 다음 재시작은 새 키로 별도 지급.
 * - 페널티 점수 0 이하 / 비유한 값 / 재시작 횟수 1 미만이면 빈 배열.
 */
export function computeQuotaPenaltyEvents(
  input: QuotaPenaltyInput,
): CyberRangeDraft[] {
  if (
    !Number.isFinite(input.quotaPenaltyPoints) ||
    input.quotaPenaltyPoints <= 0 ||
    !Number.isFinite(input.restartCount) ||
    input.restartCount < 1
  ) {
    return [];
  }
  const restartCount = Math.floor(input.restartCount);
  const delta = -Math.floor(input.quotaPenaltyPoints);
  return [
    {
      eventId: input.eventId,
      teamId: input.teamId,
      type: 'RANGE_QUOTA_PENALTY',
      source: 'native',
      pointsDelta: delta,
      idempotencyKey: `range-pen:${input.instanceId}:${restartCount}`,
      subject: {
        mode: 'cyber_range',
        instanceId: input.instanceId,
        restartCount,
        quotaPenaltyPoints: input.quotaPenaltyPoints,
      },
    },
  ];
}

// ─────────────────────────────────────────────
// 템플릿 → 인스턴스 스펙 변환 (FR-C2 라이프사이클)
// ─────────────────────────────────────────────

/**
 * 토폴로지 노드 1개를 RunnerProvider InstanceSpec로 변환한다 (순수).
 * 환경당 1개 인스턴스 모델: 프라이머리 노드(첫 노드)의 image/command/ports/
 * healthcheck/resources를 스펙으로 쓰고, 전체 토폴로지는 호출자가
 * instances.spec_snapshot에 함께 저장한다 (버저닝 — §3.1.1).
 */
export function templateNodeToSpec(
  eventId: string,
  teamId: string,
  instanceName: string,
  node: RangeNode,
  defaultQuotas: RangeQuota,
): InstanceSpec {
  const resources = {
    cpu: node.resources?.cpu ?? defaultQuotas.cpu,
    memoryMb: node.resources?.memoryMb ?? defaultQuotas.memoryMb,
    diskMb: node.resources?.diskMb ?? defaultQuotas.diskMb,
  };
  return {
    eventId,
    teamId,
    kind: 'range',
    name: instanceName,
    image: node.image,
    command: node.command,
    ports: node.ports,
    healthcheck: node.healthcheck,
    resources:
      resources.cpu !== undefined ||
      resources.memoryMb !== undefined ||
      resources.diskMb !== undefined
        ? resources
        : undefined,
  };
}

/**
 * 이벤트별 레인지 쿼터 합계 (FR-C3 집계 — 관리자 대시보드/gauge 메트릭용).
 * 라이브 레인지 인스턴수의 노드 쿼터를 합산한다. 비유한 값은 0으로 취급.
 */
export function aggregateRangeQuotas(
  nodes: Array<{ resources?: RangeQuota }>,
  defaultQuotas: RangeQuota,
): RangeQuota {
  let cpuCount = 0;
  let memoryMb = 0;
  let diskMb = 0;
  for (const node of nodes) {
    const q = node.resources ?? defaultQuotas;
    cpuCount += Number.isFinite(parseFloat(q.cpu ?? '')) ? parseFloat(q.cpu!) : 1;
    memoryMb += Number.isFinite(q.memoryMb) ? q.memoryMb! : 0;
    diskMb += Number.isFinite(q.diskMb) ? q.diskMb! : 0;
  }
  return { cpu: String(cpuCount), memoryMb, diskMb };
}