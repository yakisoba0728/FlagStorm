/**
 * FlagStorm M1 부하 테스트 — 제출→리더보드 반영 지연 (NFR-1: < 2초).
 *
 * 각 반복(iteration)은 서로 다른 문제에 정답을 제출한다 (문제당 정답 1회 제약
 * FR-J8 — 같은 문제에 재제출하면 409가 나고 리더보드 발행이 없다):
 *  1. WS /ws?event=...&token=... 연결 + leaderboard 채널 구독 (onopen 즉시 —
 *     서버는 메시지 리스너를 초기 스냅샷보다 먼저 등록한다)
 *  2. 첫 리더보드 스냅샷의 자사 팀 점수를 baseline으로 기록
 *  3. REST 제출 (정답 플래그) — t0 기록
 *  4. 자사 팀 총점이 baseline보다 올라간 리더보드 WS 메시지 수신 시각 t1
 *  5. reflection_ms = t1 - t0 (Trend로 분포 기록)
 *
 * 실행 예:
 *   k6 run loadtest/k6-reflection.js
 *   ITERATIONS=30 k6 run loadtest/k6-reflection.js
 *
 * 환경 변수: BASE_URL (기본 http://localhost:3001), ITERATIONS (기본 20),
 *           RUN_TAG (기본 ltr — 이벤트 슬러그 접미사)
 */
import http from 'k6/http';
import ws from 'k6/ws';
import { check } from 'k6';
import { Trend } from 'k6/metrics';

const reflectionMs = new Trend('reflection_ms', true);
const submitMs = new Trend('submit_rest_ms', true);

const BASE = __ENV.BASE_URL || 'http://localhost:3001';
const ITERATIONS = parseInt(__ENV.ITERATIONS || '20', 10);
const RUN_TAG = (__ENV.RUN_TAG || 'ltr').toLowerCase().replace(/[^a-z0-9-]/g, '');

const JSON_HEADERS = { headers: { 'Content-Type': 'application/json' } };
// 반복마다 새 문제에 정답 제출 (FR-J8: 문제당 정답 1회 — 재제출 409는 발행 없음)
const NUM_CHALLENGES = Math.max(20, ITERATIONS);

export const options = {
  vus: 1,
  iterations: ITERATIONS,
  thresholds: {
    // NFR-1: 제출→리더보드 반영 < 2초
    reflection_ms: ['p(95)<2000'],
  },
};

/** 최소 시드: organizer + 이벤트(live) + 문제 10개 + 팀 1개 */
export function setup() {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '')
    .slice(0, 12);
  const eventSlug = `ltr-${RUN_TAG}-${stamp}`.slice(0, 40);

  let res = http.post(
    `${BASE}/api/auth/register`,
    JSON.stringify({
      email: `reflect-${stamp}@loadtest.local`,
      password: 'LoadTestPass123',
      displayName: 'Reflection Probe',
    }),
    JSON_HEADERS,
  );
  check(res, { 'setup: register 201': (r) => r.status === 201 });
  const token = res.json('token');
  const auth = {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  };

  res = http.post(
    `${BASE}/api/events`,
    JSON.stringify({
      slug: eventSlug,
      name: 'Reflection Probe Event',
      modes: ['jeopardy'],
    }),
    auth,
  );
  check(res, { 'setup: create event 201': (r) => r.status === 201 });
  res = http.patch(
    `${BASE}/api/events/${eventSlug}/status`,
    JSON.stringify({ status: 'published' }),
    auth,
  );
  check(res, { 'setup: published 200': (r) => r.status === 200 });
  res = http.patch(
    `${BASE}/api/events/${eventSlug}/status`,
    JSON.stringify({ status: 'live' }),
    auth,
  );
  check(res, { 'setup: live 200': (r) => r.status === 200 });

  // 문제 10개 — 반복마다 새 문제에 정답 제출 (FR-J8: 문제당 정답 1회)
  const challenges = [];
  for (let i = 0; i < NUM_CHALLENGES; i++) {
    const slug = `probe-${i}`;
    const flag = `FLAGSTORM{${eventSlug}_probe${i}_flag}`;
    res = http.post(
      `${BASE}/api/events/${eventSlug}/challenges`,
      JSON.stringify({
        slug,
        title: `Probe Challenge ${i}`,
        description: 'Reflection latency probe challenge',
        category: 'General',
        points: 100,
        config: { flag: { type: 'static', value: flag } },
      }),
      auth,
    );
    check(res, { [`setup: challenge ${slug} 201`]: (r) => r.status === 201 });
    challenges.push({ slug, flag });
  }

  res = http.post(
    `${BASE}/api/events/${eventSlug}/teams`,
    JSON.stringify({ name: 'Reflection Team' }),
    auth,
  );
  check(res, { 'setup: team 201': (r) => r.status === 201 });
  const teamSlug = res.json('slug');

  console.log(`setup done: event=${eventSlug} team=${teamSlug} challenges=${challenges.length}`);
  return { base: BASE, eventSlug, challenges, teamSlug, token };
}

export default function (data) {
  const wsUrl = `${data.base.replace(/^http/, 'ws')}/ws?event=${data.eventSlug}&token=${data.token}`;
  const challenge = data.challenges[__ITER % data.challenges.length];
  let baseline = null;
  let submitSentAt = 0;
  let measured = false;

  const res = ws.connect(wsUrl, { tags: { endpoint: 'ws' } }, function (socket) {
    socket.on('open', function () {
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          channels: [{ kind: 'leaderboard', eventSlug: data.eventSlug }],
        }),
      );
    });

    socket.on('message', function (raw) {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch (e) {
        return;
      }
      if (msg.type !== 'leaderboard' || measured) return;

      const entry = msg.entries.find((e) => e.teamSlug === data.teamSlug);
      const total = entry ? entry.total : 0;

      if (baseline === null) {
        // 첫 스냅샷 = 제출 이전 기준선
        baseline = total;
        submitSentAt = Date.now();
        const sub = http.post(
          `${data.base}/api/events/${data.eventSlug}/challenges/${challenge.slug}/submit`,
          JSON.stringify({
            idempotencyKey: `reflect-${__ITER}-${Date.now()}`,
            payload: challenge.flag,
          }),
          {
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${data.token}`,
            },
            tags: { endpoint: 'submit' },
          },
        );
        submitMs.add(sub.timings.duration);
        check(sub, { 'probe: submit 200': (r) => r.status === 200 });
        return;
      }

      if (total > baseline) {
        // 자사 팀 점수가 반영된 리더보드 메시지 수신
        reflectionMs.add(Date.now() - submitSentAt);
        check(null, { 'probe: leaderboard reflected new score': () => true });
        measured = true;
        socket.close();
      }
    });

    socket.on('error', function (e) {
      console.error(`ws error: ${e.error()}`);
    });

    // 안전장치: 10초 내 미측정 시 종료 (무한 대류 방지)
    socket.setTimeout(function () {
      if (!measured) {
        console.error('reflection probe timed out waiting for leaderboard message');
        socket.close();
      }
    }, 10000);
  });

  check(res, { 'probe: ws 101': (r) => r && r.status === 101 });
}