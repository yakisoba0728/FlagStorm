import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { promoteToOrganizer, registerViaUi } from './helpers';

/**
 * FlagStorm M4/M5 브라우저 E2E — Hybrid + Cyber Range + Training + 관전 모드.
 *
 * 헌장 §5 "7개 모드 모두 실제 E2E 시나리오로 검증" 게이트의 잔여 커버리지:
 * 기존 4개 스펙(jeopardy/team-flow/attack-defense/king-of-the-hill)이 커버하지
 * 않는 세 모드 + 비로그인 관전 경로를 브라우저 수준에서 검증한다.
 * (그동안 이 세 모드는 서버 통합 테스트(hybrid-flow T9, m5-routes)만 존재.)
 *
 * 전략: 이벤트/리소스 시드는 API(page.request — 세션 쿠키 공유), 사용자
 * 표면 검증은 UI. 역할 승격 배경은 helpers.ts 참조 (F4 게이트).
 *
 * 전제: 서버 localhost:3000 / 웹 localhost:5173 이미 기동.
 * 증거 스크린샷은 .omc/reviews/screenshots에 저장한다.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 증거 스크린샷 저장 위치: <repo>/.omc/reviews/screenshots */
const SHOTS = path.resolve(HERE, '../../.omc/reviews/screenshots');

/** 실행 단위 고유 접미사 — 같은 DB에 반복 실행해도 slug/email 충돌 없음 */
const RUN = Date.now().toString(36);

const PASSWORD = 'e2e-password-123';

test('hybrid flow: phases → start/complete 전이 → 제출 → 페이즈 스냅샷 → 리더보드 (FR-H1..H6)', async ({
  page,
}) => {
  const slug = `e2e-hybrid-${RUN}`;
  await registerViaUi(page, 'E2E Hybrid', `e2e-hybrid-${RUN}@flagstorm.test`, PASSWORD);
  await promoteToOrganizer(`e2e-hybrid-${RUN}@flagstorm.test`);

  // ── 1. 하이브리드 이벤트 생성 (weighted 집계 + 자동 진행) ──
  const eventRes = await page.request.post('/api/events', {
    data: {
      slug,
      name: `E2E Hybrid ${RUN}`,
      modes: ['hybrid'],
      config: { hybrid: { aggregateStrategy: 'weighted', autoAdvance: true } },
    },
  });
  expect(eventRes.status()).toBe(201);

  // ── 2. 페이즈 2개 구성 (FR-H1: 예선=Jeopardy, 본선=KoTH; FR-H2 가중치 40/60) ──
  const putRes = await page.request.put(`/api/events/${slug}/phases`, {
    data: {
      phases: [
        {
          slug: 'qualifier',
          name: 'Qualifier',
          mode: 'jeopardy',
          order: 1,
          config: {
            scoring: { weight: 40 },
            qualifier: { advanceTopN: 1 },
            startBonus: 30,
          },
        },
        {
          slug: 'finals',
          name: 'Finals',
          mode: 'koth',
          order: 2,
          config: { scoring: { weight: 60 }, startBonus: 25 },
        },
      ],
    },
  });
  expect(putRes.status()).toBe(200);
  const phases = (await putRes.json()).phases as Array<{ id: string; slug: string }>;
  const qualifierId = phases.find((p) => p.slug === 'qualifier')!.id;
  const finalsId = phases.find((p) => p.slug === 'finals')!.id;

  // ── 3. 이벤트 live 전이 (워커 시동 + 제출 게이트) — 페이즈 PUT은 그 전에
  //     수행해야 한다 (PUT 게이트: 드래프트 계열 이벤트만 교체 가능) ──
  const liveRes = await page.request.patch(`/api/events/${slug}/status`, {
    data: { status: 'live' },
  });
  expect(liveRes.status()).toBe(200);

  // ── 4. 문제 + 팀 시드 (페이즈 시작 전에 팀이 존재해야 startBonus가
  //     PHASE_BONUS로 지급된다) ──
  const challengeRes = await page.request.post(`/api/events/${slug}/challenges`, {
    data: {
      slug: 'hybrid-welcome',
      title: 'Hybrid Welcome',
      description: 'Challenge for the hybrid qualifier phase.',
      category: 'web',
      points: 100,
      status: 'published',
      config: { flag: { type: 'static', value: `FLAGSTORM{hybrid-${RUN}}` } },
    },
  });
  expect(challengeRes.status()).toBe(201);
  const teamRes = await page.request.post(`/api/events/${slug}/teams`, {
    data: { name: 'Hybrid Squad' },
  });
  expect(teamRes.status()).toBe(201);
  const team = await teamRes.json();

  // ── 5. 예선 시작 (FR-H3: 수동 전이 — startBonus PHASE_BONUS 지급) ──
  const startRes = await page.request.post(
    `/api/events/${slug}/phases/${qualifierId}/transition`,
    { data: { action: 'start' } },
  );
  expect(startRes.status()).toBe(200);
  expect((await startRes.json()).phase.status).toBe('active');

  // ── 6. 정답 제출 (참가자 점수) ──
  const submitRes = await page.request.post(
    `/api/events/${slug}/challenges/hybrid-welcome/submit`,
    {
      data: {
        idempotencyKey: `hybrid-${RUN}`,
        payload: `FLAGSTORM{hybrid-${RUN}}`,
      },
    },
  );
  expect(submitRes.status()).toBe(200);
  expect((await submitRes.json()).submission.result).toBe('correct');

  // ── 7. 페이즈 리더보드: FLAG_SOLVED 100 + PHASE_BONUS 30 = 130 (FR-H4) ──
  const plbRes = await page.request.get(
    `/api/events/${slug}/phases/${qualifierId}/leaderboard`,
  );
  expect(plbRes.status()).toBe(200);
  const plb = await plbRes.json();
  const qualifierEntry = plb.entries.find(
    (e: { teamId: string }) => e.teamId === team.id,
  );
  expect(qualifierEntry).toBeDefined();
  expect(qualifierEntry.total).toBe(130);

  // ── 8. 예선 종료 → autoAdvance로 본선 자동 시작 (FR-H3/H5) ──
  const completeRes = await page.request.post(
    `/api/events/${slug}/phases/${qualifierId}/transition`,
    { data: { action: 'complete' } },
  );
  expect(completeRes.status()).toBe(200);
  const completeBody = await completeRes.json();
  expect(completeBody.phase.status).toBe('completed');
  expect(completeBody.advancedPhase?.slug).toBe('finals');
  expect(completeBody.advancedPhase?.status).toBe('active');

  // ── 9. 페이즈 스냅샷 불변 보존 (FR-H6) — 순위/진출 판정 포함 ──
  const snapRes = await page.request.get(
    `/api/events/${slug}/phases/${qualifierId}/snapshots`,
  );
  expect(snapRes.status()).toBe(200);
  const snaps = (await snapRes.json()).snapshots as Array<{
    teamId: string;
    total: number;
    rank: number;
    advanced: boolean;
  }>;
  const snap = snaps.find((s) => s.teamId === team.id)!;
  expect(snap.total).toBe(130);
  expect(snap.rank).toBe(1);
  expect(snap.advanced).toBe(true); // advanceTopN=1, 팀 1개 → 진출

  // ── 10. UI: 이벤트 리더보드에 팀 점수 반영 (관전 가능한 최종 상태) ──
  // 총점 구성: FLAG_SOLVED 100 + 예선 PHASE_BONUS 30 + 본선 PHASE_BONUS 25
  // (autoAdvance로 본선이 시작되며 startBonus 25가 추가 지급된다) = 155
  await page.goto(`/events/${slug}/leaderboard`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Leaderboard');
  const teamRow = page.getByRole('row', { name: /Hybrid Squad/ });
  await expect(teamRow).toBeVisible();
  await expect(teamRow).toContainText('155');
  // 증거 스크린샷: 하이브리드 대회 리더보드
  await page.screenshot({
    path: path.join(SHOTS, '10-hybrid-leaderboard.png'),
  });
});

test('cyber range: 템플릿 → 환경 생성 → 시작 액션 → 레인지 페이지 (FR-C1..C4)', async ({
  page,
}) => {
  const slug = `e2e-range-${RUN}`;
  await registerViaUi(page, 'E2E Range', `e2e-range-${RUN}@flagstorm.test`, PASSWORD);
  await promoteToOrganizer(`e2e-range-${RUN}@flagstorm.test`);

  const eventRes = await page.request.post('/api/events', {
    data: { slug, name: `E2E Range ${RUN}`, modes: ['cyber_range'] },
  });
  expect(eventRes.status()).toBe(201);

  // ── 1. 레인지 템플릿 (FR-C1: 토폴로지 + 쿼터 + 목표) ──
  const templateSlug = `e2e-stack-${RUN}`;
  const tplRes = await page.request.post(`/api/events/${slug}/range/templates`, {
    data: {
      slug: templateSlug,
      name: 'E2E Web Stack',
      description: 'E2E range template',
      topology: [
        {
          name: 'web',
          // 실제 프로바이더(DockerProvider)로 생성 가능한 이미지/커맨드 —
          // start 액션이 컨테이너를 실제로 띄운다 (FR-C2 라이프사이클 검증).
          image: 'alpine:3.20',
          command: 'sleep 300',
          ports: [{ internal: 8080, protocol: 'http' }],
          healthcheck: { type: 'http', path: '/health' },
          resources: { cpu: '1', memoryMb: 512 },
        },
      ],
      quotas: { cpu: '1', memoryMb: 512, diskMb: 1024 },
      objectives: [
        { id: 'obj-deploy', title: 'Deploy web', points: 100, check: { type: 'flag' } },
        { id: 'obj-health', title: 'Stay healthy', points: 50, check: { type: 'health' } },
      ],
    },
  });
  expect(tplRes.status()).toBe(201);
  const template = await tplRes.json();
  expect(template.version).toBe(1);
  expect(template.status).toBe('draft');

  // ── 2. 팀 + 환경 생성 (FR-C2: spec_snapshot + 목표 뷰) ──
  const teamRes = await page.request.post(`/api/events/${slug}/teams`, {
    data: { name: 'Range Squad' },
  });
  expect(teamRes.status()).toBe(201);

  const envRes = await page.request.post(`/api/events/${slug}/range/environments`, {
    data: { templateSlug },
  });
  expect(envRes.status()).toBe(201);
  const env = await envRes.json();
  expect(env.instance.kind).toBe('range');
  expect(env.objectives.map((o: { id: string }) => o.id)).toEqual([
    'obj-deploy',
    'obj-health',
  ]);
  expect(env.rangeScore).toBe(0);

  // ── 3. 라이프사이클 액션: start (FR-C2) ──
  const startRes = await page.request.post(
    `/api/range/environments/${env.instance.id}/actions`,
    { data: { action: 'start' } },
  );
  expect(startRes.status()).toBe(200);
  expect((await startRes.json()).environment.instance.status).toBe('running');

  // ── 4. UI: 레인지 페이지 — 환경 카드 + 목표 + 상태 ──
  await page.goto(`/events/${slug}/range`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    `E2E Range ${RUN}`,
  );
  const card = page.getByTestId(`range-env-${env.instance.id}`);
  await expect(card).toBeVisible();
  // 목표 섹션 (FR-C1 목표 뷰)
  await expect(card.getByText('Deploy web')).toBeVisible();
  await expect(card.getByText('Stay healthy')).toBeVisible();
  // 증거 스크린샷: 레인지 환경 카드
  await page.screenshot({ path: path.join(SHOTS, '11-range-environment.png') });
});

test('training: 학습 경로 → 진행 advance → 레벨/XP/경로 UI (FR-T1..T5)', async ({
  page,
}) => {
  const slug = `e2e-training-${RUN}`;
  await registerViaUi(page, 'E2E Training', `e2e-training-${RUN}@flagstorm.test`, PASSWORD);
  await promoteToOrganizer(`e2e-training-${RUN}@flagstorm.test`);

  const eventRes = await page.request.post('/api/events', {
    data: { slug, name: `E2E Training ${RUN}`, modes: ['training'] },
  });
  expect(eventRes.status()).toBe(201);

  // ── 1. 문제 + 학습 경로 (FR-T3: 경로 = 문제 시퀀스 + 공개 정책) ──
  const challengeRes = await page.request.post(`/api/events/${slug}/challenges`, {
    data: {
      slug: 'training-warmup',
      title: 'Training Warmup',
      description: 'First training challenge.',
      category: 'misc',
      points: 100,
      status: 'published',
      config: { flag: { type: 'static', value: `FLAGSTORM{training-${RUN}}` } },
    },
  });
  expect(challengeRes.status()).toBe(201);
  const challenge = await challengeRes.json();

  const pathSlug = `e2e-path-${RUN}`;
  const pathRes = await page.request.post(
    `/api/events/${slug}/training/paths`,
    {
      data: {
        slug: pathSlug,
        name: 'E2E Learning Path',
        description: 'A path for the E2E run',
        difficulty: 'beginner',
        challenges: [
          {
            challengeId: challenge.id,
            order: 1,
            solutionReveal: { type: 'after_solve' },
          },
        ],
        xpPolicy: { solveXp: 80, revealXp: 40 },
      },
    },
  );
  expect(pathRes.status()).toBe(200);

  // ── 2. 진행 advance: solve → XP 80 (FR-T5: 감쇠 없음), 레벨 1 ──
  const advanceRes = await page.request.post(
    `/api/training/progress/${pathSlug}/advance`,
    {
      data: { challengeId: challenge.id, outcome: 'solve', eventSlug: slug },
    },
  );
  expect(advanceRes.status()).toBe(200);
  const advance = await advanceRes.json();
  expect(advance.row.status).toBe('solved');
  expect(advance.row.xpAwarded).toBe(80);
  expect(advance.xpTotal).toBe(80);
  expect(advance.level.level).toBe(1);

  // ── 3. UI: 교육 페이지 — 레벨 카드 + 학습 경로 진행 ──
  await page.goto(`/events/${slug}/training`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    `E2E Training ${RUN}`,
  );
  // 레벨 카드 (FR-T1: 순위 없이 레벨/XP로 추적)
  const levelCard = page.getByTestId('training-level-card');
  await expect(levelCard).toBeVisible();
  await expect(levelCard).toContainText('Beginner');
  await expect(levelCard).toContainText('Level 1');
  await expect(levelCard).toContainText('80 XP total');
  // 학습 경로 카드 (FR-T3) — 진행 1/1 (solve 1개 / 전체 1개)
  const pathCard = page.getByTestId(`training-path-${pathSlug}`);
  await expect(pathCard).toBeVisible();
  await expect(pathCard).toContainText('E2E Learning Path');
  // 진행률 바 (progressbar 시맨틱 — NFR-4) + 통계 텍스트
  await expect(pathCard.getByTestId('training-path-progress')).toHaveAttribute(
    'aria-valuenow',
    '100',
  );
  await expect(pathCard.getByTestId('training-path-stats')).toContainText('1/1');
  // 증거 스크린샷: 교육 모드 진행 화면
  await page.screenshot({ path: path.join(SHOTS, '12-training-progress.png') });
});

test('spectator: 비로그인 관전 — 공개 리더보드 + 라이브 피드 (FR-K6/관전 모드)', async ({
  browser,
}) => {
  const slug = `e2e-watch-${RUN}`;

  // 주최자: 회원가입 + 이벤트/문제/팀/제출 시드 (공개 읽기 가능한 상태)
  const hostPage = await browser.newPage();
  await registerViaUi(hostPage, 'E2E Host', `e2e-watch-${RUN}@flagstorm.test`, PASSWORD);
  await promoteToOrganizer(`e2e-watch-${RUN}@flagstorm.test`);

  const eventRes = await hostPage.request.post('/api/events', {
    data: { slug, name: `E2E Watch ${RUN}`, modes: ['jeopardy'] },
  });
  expect(eventRes.status()).toBe(201);
  await hostPage.request.post(`/api/events/${slug}/challenges`, {
    data: {
      slug: 'watch-chal',
      title: 'Watch Challenge',
      description: 'Challenge for the spectator flow.',
      category: 'misc',
      points: 100,
      status: 'published',
      config: { flag: { type: 'static', value: `FLAGSTORM{watch-${RUN}}` } },
    },
  });
  await hostPage.request.post(`/api/events/${slug}/teams`, {
    data: { name: 'Watch Squad' },
  });
  await hostPage.request.post(
    `/api/events/${slug}/challenges/watch-chal/submit`,
    {
      data: {
        idempotencyKey: `watch-${RUN}`,
        payload: `FLAGSTORM{watch-${RUN}}`,
      },
    },
  );

  // 관전자: 완전히 새로운(비로그인) 브라우저 컨텍스트 — 쿠키/세션 없음
  const watchContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5173',
  });
  const watchPage = await watchContext.newPage();
  await watchPage.goto(`/events/${slug}/watch`);

  // 공개 관전 화면: 비로그인 접근 허용 (인증 리다이렉트 없음)
  await expect(watchPage.getByRole('heading', { level: 1 })).toContainText(
    'Spectator view',
  );
  // 공개 리더보드 섹션 + 시드된 팀 점수
  await expect(watchPage.getByText('Public leaderboard')).toBeVisible();
  await expect(watchPage.getByText('Watch Squad')).toBeVisible();
  // 라이브 피드 섹션 (실시간 피드 영역 — FR-R1/K6)
  await expect(watchPage.getByText('Live feed')).toBeVisible();
  // 증거 스크린샷: 비로그인 관전 화면
  await watchPage.screenshot({ path: path.join(SHOTS, '13-spectator-watch.png') });

  await watchContext.close();
  await hostPage.close();
});