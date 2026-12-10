/**
 * FlagStorm M1 부하 테스트 — NFR-1 제출 경로 (REST, Bearer 세션 토큰).
 *
 * 시나리오 (SCENARIO 환경 변수):
 *  - "ramp"      : ramping-vus RAMP_START→RAMP_END. 각 VU는 고정 팀 1개에 바인딩
 *                  (__VU % 팀 수) → "N VU = N 동시 제출 팀" 모델. 팀당 ~1회/초 제출.
 *  - "sustained" : constant-arrival-rate RATE 회/초 × DURATION. NFR-1 피크 처리율
 *                  (초당 100 제출 지속) 검증. 반복마다 무작위 팀 선택.
 *
 * setup()이 REST API로 시드: organizer 1명 + 이벤트(live) + 문제 10개 + 플레이어
 * SEED_TEAMS명(각자 팀 생성, 팀별 세션 토큰 반환).
 *
 * 인증 주의: 서버 extractToken은 쿠키(flagstorm_session)를 Bearer보다 우선한다.
 * k6는 VU별 쿠키 저리를 자동 유지하므로, 신원이 중요한 setup 호출에는 명시적
 * Cookie 헤더를 함께 보내 저리의 쿠키보다 명시적 쿠키가 이기도록 한다.
 * 로드 단계는 저리가 비어 있어 Bearer만으로도 결정론적이다.
 *
 * 제출 페이로드: 오답 60% / 정답 40% (현실적 mixes). 문제당 정답 1회 제약
 * (submissions_one_correct_uid, FR-J8)으로 반복 정답 제출은 409 — 의도된 동작이며
 * 결과 분포에 포함해 보고한다.
 *
 * 실행 예:
 *   SCENARIO=ramp SEED_TEAMS=200 k6 run loadtest/k6-load.js
 *   SCENARIO=sustained RATE=100 DURATION=2m SEED_TEAMS=500 k6 run loadtest/k6-load.js
 *
 * 환경 변수:
 *   BASE_URL (기본 http://localhost:3001), SEED_TEAMS (기본 200),
 *   RAMP_START (기본 50), RAMP_END (기본 200), RATE (기본 100), DURATION (기본 2m),
 *   RUN_TAG (기본 lt — 이벤트 슬러그 접미사, 실행별 충돌 방지)
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:3001';
const TEAMS = parseInt(__ENV.SEED_TEAMS || '200', 10);
const SCENARIO = __ENV.SCENARIO || 'ramp';
const RAMP_START = parseInt(__ENV.RAMP_START || '50', 10);
const RAMP_END = parseInt(__ENV.RAMP_END || '200', 10);
const RATE = parseInt(__ENV.RATE || '100', 10);
const DURATION = __ENV.DURATION || '2m';
const RUN_TAG = (__ENV.RUN_TAG || 'lt').toLowerCase().replace(/[^a-z0-9-]/g, '');

const JSON_HEADERS = { headers: { 'Content-Type': 'application/json' } };

/** 명시적 Cookie + Bearer 병행 — 쿠키 저리와 무관하게 결정론적 신원 */
function authHeaders(token) {
  return {
    headers: {
      'Content-Type': 'application/json',
      Cookie: `flagstorm_session=${token}`,
      Authorization: `Bearer ${token}`,
    },
  };
}

const CHALLENGE_DEFS = [
  { slug: 'warmup', title: 'Warmup', category: 'General', points: 100 },
  { slug: 'crypto-basic', title: 'Crypto Basic', category: 'Cryptography', points: 200 },
  { slug: 'crypto-hard', title: 'Crypto Hard', category: 'Cryptography', points: 400 },
  { slug: 'web-basic', title: 'Web Basic', category: 'Web', points: 200 },
  { slug: 'web-hard', title: 'Web Hard', category: 'Web', points: 400 },
  { slug: 'pwn-basic', title: 'Pwn Basic', category: 'Binary', points: 300 },
  { slug: 'pwn-hard', title: 'Pwn Hard', category: 'Binary', points: 500 },
  { slug: 'forensics-basic', title: 'Forensics Basic', category: 'Forensics', points: 250 },
  { slug: 'rev-basic', title: 'Reversing Basic', category: 'Reverse Engineering', points: 300 },
  { slug: 'misc-final', title: 'Misc Final', category: 'Miscellaneous', points: 500 },
];

/** 시드: organizer + 이벤트(live) + 문제 10개 + 플레이어 TEAMS명(팀 생성) */
export function setup() {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '')
    .slice(0, 12);
  // 슬러그 규칙: ^[a-z0-9-]{3,40}$
  const eventSlug = `lt-${RUN_TAG}-${stamp}`.slice(0, 40);

  // 1) organizer 등록
  let res = http.post(
    `${BASE}/api/auth/register`,
    JSON.stringify({
      email: `organizer-${stamp}@loadtest.local`,
      password: 'LoadTestPass123',
      displayName: 'LoadTest Organizer',
    }),
    JSON_HEADERS,
  );
  check(res, { 'setup: register organizer 201': (r) => r.status === 201 });
  const organizer = authHeaders(res.json('token'));

  // 2) 이벤트 생성 (팀당 제출 한도 600/분 — 부하 테스트용 상향)
  res = http.post(
    `${BASE}/api/events`,
    JSON.stringify({
      slug: eventSlug,
      name: 'M1 Load Test Event',
      description: 'Seeded by loadtest/k6-load.js for NFR-1 measurement',
      modes: ['jeopardy'],
      config: { rateLimits: { submissionsPerMinPerTeam: 600 } },
    }),
    organizer,
  );
  check(res, { 'setup: create event 201': (r) => r.status === 201 });

  // 3) 상태 전이 draft → published → live
  res = http.patch(
    `${BASE}/api/events/${eventSlug}/status`,
    JSON.stringify({ status: 'published' }),
    organizer,
  );
  check(res, { 'setup: event published 200': (r) => r.status === 200 });
  res = http.patch(
    `${BASE}/api/events/${eventSlug}/status`,
    JSON.stringify({ status: 'live' }),
    organizer,
  );
  check(res, { 'setup: event live 200': (r) => r.status === 200 });

  // 4) 문제 10개 (정적 플래그)
  const challenges = [];
  for (const c of CHALLENGE_DEFS) {
    res = http.post(
      `${BASE}/api/events/${eventSlug}/challenges`,
      JSON.stringify({
        slug: c.slug,
        title: c.title,
        description: `Load test challenge: ${c.title}`,
        category: c.category,
        points: c.points,
        config: {
          flag: { type: 'static', value: `FLAGSTORM{${eventSlug}_${c.slug}_flag}` },
        },
      }),
      organizer,
    );
    check(res, { [`setup: challenge ${c.slug} 201`]: (r) => r.status === 201 });
    challenges.push({ slug: c.slug, flag: `FLAGSTORM{${eventSlug}_${c.slug}_flag}` });
  }

  // 5) 플레이어 병렬 등록 (서버측 argon2 해시가 병목 — 8코어에서 배치 처리)
  const regRequests = [];
  for (let i = 0; i < TEAMS; i++) {
    regRequests.push({
      method: 'POST',
      url: `${BASE}/api/auth/register`,
      body: JSON.stringify({
        email: `player${i}-${stamp}@loadtest.local`,
        password: 'LoadTestPass123',
        displayName: `Load Test Player ${i}`,
      }),
      params: JSON_HEADERS,
    });
  }
  const regRes = http.batch(regRequests);
  const registered = regRes.filter((r) => r.status === 201);
  check(
    { registered: registered.length },
    { 'setup: all players registered': (v) => v.registered === TEAMS },
  );

  // 6) 팀 생성 — 요청별 명시적 Cookie로 신원 결정론화 (쿠키 저리 우회)
  const teamRequests = registered.map((r, i) => ({
    method: 'POST',
    url: `${BASE}/api/events/${eventSlug}/teams`,
    body: JSON.stringify({ name: `Load Test Team ${i}` }),
    params: authHeaders(r.json('token')),
  }));
  const teamRes = http.batch(teamRequests);
  const created = teamRes.filter((r) => r.status === 201);
  check(
    { created: created.length },
    { 'setup: all teams created': (v) => v.created === TEAMS },
  );

  // 등록 응답과 팀 응답 인덱스 매핑 (필터로 순서 보존)
  let regIdx = 0;
  const teams = [];
  for (const r of teamRes) {
    if (r.status !== 201) continue;
    teams.push({ slug: r.json('slug'), token: registered[regIdx].json('token') });
    regIdx++;
  }

  console.log(
    `setup done: event=${eventSlug} challenges=${challenges.length} teams=${teams.length}`,
  );
  return { base: BASE, eventSlug, challenges, teams };
}

function scenarios() {
  if (SCENARIO === 'sustained') {
    return {
      submit: {
        executor: 'constant-arrival-rate',
        rate: RATE,
        timeUnit: '1s',
        duration: DURATION,
        preAllocatedVUs: Math.min(200, Math.max(50, RATE)),
        maxVUs: 600,
      },
    };
  }
  return {
    submit: {
      executor: 'ramping-vus',
      startVUs: RAMP_START,
      stages: [
        { duration: '30s', target: RAMP_START },
        { duration: '60s', target: RAMP_END },
        { duration: '60s', target: RAMP_END },
      ],
    },
  };
}

export const options = {
  scenarios: scenarios(),
  thresholds: {
    // NFR-1: p95 제출 응답 < 150ms (p99은 이월치 — 요약에 값이 표시됨)
    'http_req_duration{endpoint:submit}': ['p(95)<150', 'p(99)<400'],
    // 409(문제당 정답 1회)는 정상 비즈니스 응답 — 체크 기준에는 포함,
    // http_req_failed 임계값은 409에 inflate되므로(summary로 분포 보고) 제외.
    checks: ['rate>0.95'],
  },
};

const okCounter = new Counter('submit_status_200');
const conflictCounter = new Counter('submit_status_409');
const errorCounter = new Counter('submit_status_other');

export default function (data) {
  // ramp: VU별 고정 팀 (N VU = N 동시 팀). sustained: 반복마다 무작위 팀.
  const team =
    SCENARIO === 'sustained'
      ? data.teams[Math.floor(Math.random() * data.teams.length)]
      : data.teams[__VU % data.teams.length];
  const challenge = data.challenges[Math.floor(Math.random() * data.challenges.length)];
  // 현실적 혼합: 오답 60% / 정답 40%
  const correct = Math.random() < 0.4;
  const payload = correct
    ? challenge.flag
    : `FLAGSTORM{guess_${challenge.slug}_${__ITER}_${Math.random().toString(36).slice(2, 8)}`;

  const res = http.post(
    `${data.base}/api/events/${data.eventSlug}/challenges/${challenge.slug}/submit`,
    JSON.stringify({
      idempotencyKey: `${team.slug}-${challenge.slug}-${__ITER}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      payload,
    }),
    {
      ...authHeaders(team.token),
      tags: { endpoint: 'submit' },
    },
  );

  if (res.status === 200) okCounter.add(1);
  else if (res.status === 409) conflictCounter.add(1);
  else errorCounter.add(1);

  check(res, {
    'submit handled (200 or 409 one-correct)': (r) =>
      r.status === 200 || r.status === 409,
  });

  // 팀 단위 현실적 제출 cadence (~1회/초) — VU 수 = 동시 제출 팀 수
  sleep(1);
}