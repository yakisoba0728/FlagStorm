/**
 * Prometheus 메트릭 노출 (NFR-7 / M5 plan §3.3.3) — prom-client.
 *
 * 노출 메트릭:
 * - http_request_duration_seconds (histogram) — method/route/status_code 라벨
 * - http_requests_total (counter)            — method/route/status_code 라벨
 * - submissions_total (counter)              — event 라벨 (채점 코어에서 증가)
 * - scoring_events_total (counter)           — type 라벨 (원장 append 후 증가)
 * - active_teams (gauge)                     — 스크레이프 시 DB에서 갱신
 *   (제출 이력이 있는 팀 수 — "활동 팀"의 저렴한 프록시)
 *
 * 인증 정책: /metrics는 **비인증**이다 (문서화된 결정 — Prometheus 스크레이퍼는
 * 통상 내부 네트워크에서 동작한다). 외부 노출이 필요하면 리버스 프록시에서
 * IP 제한하거나 METRICS_TOKEN Bearer 검증을 프록시 레이어에서 추가한다.
 *
 * 고카디널리티 방지: route 라벨은 Fastify 등록 경로 패턴(routeOptions.url)을
 * 사용한다 — 원시 URL(경로 파라미터 값 포함)이 아니다.
 */
import type { FastifyInstance } from 'fastify';
import {
  Registry,
  Counter,
  Histogram,
  Gauge,
  collectDefaultMetrics,
} from 'prom-client';
import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { submissions } from '../db/schema.js';

/** 앱 전용 레지스트리 — 기본 레지스트리 중복 등록 문제를 피한다 */
export const metricsRegistry = new Registry();

/** 프로세스 기본 메트릭 (cpu/memory/eventloop 등) */
collectDefaultMetrics({ register: metricsRegistry });

/** HTTP 요청 지연 히스토그램 (초) */
export const httpRequestDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.01, 0.05, 0.1, 0.15, 0.3, 0.5, 1, 2.5, 5, 10],
  registers: [metricsRegistry],
});

/** HTTP 요청 카운터 */
export const httpRequestsTotal = new Counter({
  name: 'http_requests_total',
  help: 'Total HTTP requests',
  labelNames: ['method', 'route', 'status_code'],
  registers: [metricsRegistry],
});

/** 제출 요청 카운터 (이벤트별) — submitFlag 코어가 증가시킨다 */
export const submissionsTotal = new Counter({
  name: 'submissions_total',
  help: 'Total flag submissions processed',
  labelNames: ['event'],
  registers: [metricsRegistry],
});

/** 채점 이벤트 카운터 (원장 append 타입별) */
export const scoringEventsTotal = new Counter({
  name: 'scoring_events_total',
  help: 'Total scoring events appended to the ledger',
  labelNames: ['type'],
  registers: [metricsRegistry],
});

/** 활동 팀 게이지 — /metrics 스크레이프 시 갱신된다 */
export const activeTeamsGauge = new Gauge({
  name: 'active_teams',
  help: 'Teams with at least one submission (activity proxy)',
  registers: [metricsRegistry],
});

/**
 * 메트릭 배선 — buildApp이 호출한다:
 * a. onRequest/onResponse 훅으로 http_request_duration_seconds +
 *    http_requests_total 기록 (라우트 패턴 라벨)
 * b. GET /metrics — Prometheus 텍스트 포맷 (비인증)
 */
export function registerMetrics(app: FastifyInstance, db: Db): void {
  const START = Symbol('metricsStart');

  app.addHook('onRequest', async (req) => {
    (req as unknown as Record<symbol, bigint>)[START] = process.hrtime.bigint();
  });

  app.addHook('onResponse', async (req, reply) => {
    const start = (req as unknown as Record<symbol, bigint>)[START];
    if (start === undefined) return;
    const route = req.routeOptions?.url ?? 'unmatched';
    const labels = {
      method: req.method,
      route,
      status_code: String(reply.statusCode),
    };
    httpRequestsTotal.inc(labels);
    httpRequestDuration.observe(
      labels,
      Number(process.hrtime.bigint() - start) / 1e9,
    );
  });

  app.get('/metrics', async (_req, reply) => {
    // 활동 팀 게이지 갱신 — 스크레이프당 1회 집계 쿼리 (저비용).
    // DB 실패는 스크레이프 전체를 실패시키지 않는다 (이전 게이지 값 유지).
    try {
      const [{ count }] = await db
        .select({
          count: sql<number>`COUNT(DISTINCT ${submissions.teamId})::int`,
        })
        .from(submissions);
      activeTeamsGauge.set(count);
    } catch {
      // 게이지 갱신 실패는 무시 — /metrics는 계속 반환한다
    }
    reply
      .header('Content-Type', metricsRegistry.contentType)
      .send(await metricsRegistry.metrics());
  });
}