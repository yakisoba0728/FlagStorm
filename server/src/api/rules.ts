/**
 * 커스텀 채점 규칙 API (M4 T6 — docs/04-m4-plan.md §5.2, FR-CU4).
 *
 * 라우트 (prefix `/api`, 이벤트 스코프):
 * - POST /events/:slug/rules/simulate — 규칙 시뮬레이터 (순수 평가, 영속화 없음)
 *
 * 시뮬레이터 시맨틱 (M4 §3.5/§5.2):
 * - `evaluateRules`(engines/rules.ts) 순수 함수를 직접 호출한다 — 원장 미기록,
 *   감사 로그 미기록, 이벤트 수정 없음. 응답은 예상 결과 3종:
 *   {events: SimulatedScoringEvent[], notifications, suppressed}.
 * - `rules` 생략 시 이벤트의 현재 규칙(event.scoringRules)을 사용한다.
 * - suppressed에는 사이클/깊이 상한/한계 초과 억제가 reason과 함께 포함된다
 *   (§3.5.2/§3.5.3) — 시뮬레이터 UI가 억제 사유를 표시한다.
 * - 한계(suppressed: max_activations/max_points_per_hour)를 재현하려면 본문
 *   `context.usage`에 RuleUsageState-shaped 값을 전달한다 (선택):
 *   `{usage: {activations: Record<string, number>, pointsLastHour: Record<string, number>}}`.
 *   미제공 시 한계 검사는 생략된다 (evaluateRules 계약 — 순수 함수 유지).
 *
 * 규칙 저장(CRUD)은 기존 PATCH /api/events/:slug (events.ts)가 담당한다 —
 * 이 모듈은 시뮬레이션 전용이며 저장 경로를 중복하지 않는다.
 */
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { RuleSimulateRequest, RuleSimulateResponse, ScoringRule } from '@flagstorm/shared';
import { scoringRuleInputSchema } from '@flagstorm/shared';
import type { AppDeps, AppOptions } from '../app.js';
import type { RuleUsageState } from '../engines/types.js';
import { evaluateRules } from '../engines/rules.js';
import { assertEventWriter, badRequest, findEventBySlug } from './helpers.js';
import { requireAuth } from './auth.js';

// ─────────────────────────────────────────────
// Zod 스키마 (시뮬레이터 본문 — NFR-6 런타임 검증)
// ─────────────────────────────────────────────

/** RuleUsageState 런타임 검증 (선택 — context.usage로 전달) */
const ruleUsageStateSchema = z.object({
  activations: z.record(z.string(), z.number().int().min(0)),
  pointsLastHour: z.record(z.string(), z.number()),
});

/**
 * 시뮬레이터 본문. 규칙은 shared 확장 스키마(priority/limits/emit_trigger 포함)로
 * 검증한다 — PATCH /events/:slug의 규칙 저장 스키마와 동일한 DSL 계약.
 */
const simulateRequestSchema = z.object({
  rules: z.array(scoringRuleInputSchema).optional(),
  trigger: z.enum([
    'flag_submitted',
    'service_check_ok',
    'service_check_fail',
    'hill_captured',
    'hill_released',
    'phase_started',
    'time_elapsed',
    'manual',
  ]),
  subject: z.record(z.string(), z.unknown()),
  context: z
    .object({
      usage: ruleUsageStateSchema.optional(),
    })
    .catchall(z.unknown())
    .optional(),
});

/**
 * 시뮬레이션 기본 subject 보강 — eventId/uniqueRef가 없으면 이벤트 컨텍스트로
 * 채운다 (evaluateRules의 초안 계약 필드: eventId/teamId는 subject에서 읽는다).
 * 결정성: 시뮬레이션은 원장에 기록하지 않으므로 uniqueRef 충돌이 무해하다.
 */
function withSimulateDefaults(
  subject: Record<string, unknown>,
  eventId: string,
): Record<string, unknown> {
  return {
    eventId,
    uniqueRef: 'simulate',
    ...subject,
  };
}

/** 평가 결과 → 시뮬레이터 응답 DTO 매핑 (영속화 없음 — 초안 형태 그대로) */
function toSimulateResponse(
  result: ReturnType<typeof evaluateRules>,
): RuleSimulateResponse {
  return {
    events: result.events.map((draft) => ({
      eventId: draft.eventId,
      teamId: draft.teamId,
      type: draft.type,
      source: draft.source,
      pointsDelta: draft.pointsDelta,
      idempotencyKey: draft.idempotencyKey,
      subject: draft.subject,
    })),
    notifications: result.notifications,
    suppressed: result.suppressed ?? [],
  };
}

// ─────────────────────────────────────────────
// 라우트 플러그인
// ─────────────────────────────────────────────

/**
 * 규칙 시뮬레이터 라우트 — challenges.ts/hills.ts와 동일 패턴: 팩토리가
 * FastifyPluginAsync를 반환하고 앱이 `/api` prefix로 등록한다.
 */
export function rulesRoutes(deps: AppDeps, _options: AppOptions): FastifyPluginAsync {
  const { db } = deps;

  return async function rulesPlugin(app: FastifyInstance) {
    // POST /api/events/:slug/rules/simulate — 순수 규칙 평가 (영속화 없음)
    app.post<{ Params: { slug: string } }>(
      '/events/:slug/rules/simulate',
      { preHandler: requireAuth(app) },
      async (req) => {
        const event = await findEventBySlug(db, req.params.slug, app);
        const user = req.user;
        if (!user) throw app.httpErrors.unauthorized();
        assertEventWriter(app, user, event);
        const parsed = simulateRequestSchema.safeParse(req.body ?? {});
        if (!parsed.success) throw badRequest(app, parsed.error);
        const body = parsed.data;

        // rules 생략 시 이벤트의 현재 규칙 사용 (§5.2)
        const rules: ScoringRule[] = body.rules
          ? (body.rules as ScoringRule[])
          : ((event.scoringRules ?? []) as ScoringRule[]);

        // 한계 검사 상태 (선택) — 미제공 시 evaluateRules가 한계 검사 생략
        const usage: RuleUsageState | undefined = body.context?.usage
          ? (body.context.usage as RuleUsageState)
          : undefined;

        const result = evaluateRules(
          rules,
          {
            trigger: body.trigger,
            subject: withSimulateDefaults(body.subject, event.id),
            context: body.context,
          },
          usage !== undefined ? { usage } : {},
        );

        // 영속화 없음: 원장 append/감사 로그/이벤트 수정 없음 (FR-CU4 순수 평가)
        return toSimulateResponse(result);
      },
    );
  };
}

/**
 * 편의 래퍼 — buildApp 외부(테스트/스크립트)에서 rules 라우트를 등록한다.
 * 사용법: `registerRulesRoutes(app, deps, options)` (buildApp과 동일하게
 * `/api` prefix로 등록된다).
 */
export function registerRulesRoutes(
  app: FastifyInstance,
  deps: AppDeps,
  options: AppOptions,
): void {
  void app.register(rulesRoutes(deps, options), { prefix: '/api' });
}

/** 시뮬레이터 본문 타입 재수출 (클라이언트 계약 참조용) */
export type { RuleSimulateRequest };