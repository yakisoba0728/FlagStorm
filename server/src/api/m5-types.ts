/**
 * M5 타입 호환 계층 — 프로모션 완료 (M5 통합).
 *
 * M5 도메인 타입은 shared/src/types.ts로, Drizzle 테이블은
 * server/src/db/schema.ts로 프로모션되었다 (docs/05-m5-plan.md §4).
 * 이 모듈은 re-export만 제공하며, ranges.ts/training.ts/engines는
 * 이 경로의 import를 그대로 유지한다 (서명 안정성).
 *
 *  - 도메인/DTO 타입: @flagstorm/shared
 *    (레인지 템플릿/목표/쿼터/채점, training 경로/진행/배지/레벨)
 *  - Drizzle 테이블 + Row 타입: ../db/schema.js
 *    (range_templates, training_progress, badges, user_badges,
 *     backup_snapshots + instances.spec_snapshot 컬럼)
 *  - RangeSnapshotResult: 프로바이더 계약의 InstanceSnapshot 별칭
 *    (snapshotInstance 선택 메서드의 반환 — providers/types.ts)
 */

// ── 도메인/DTO 타입 (shared 정본) ─────────────────────────

export type {
  // 레인지 (FR-C1..C4)
  RangeObjectiveCheckType,
  RangeObjectiveCheck,
  RangeObjective,
  RangeQuota,
  RangeNode,
  RangeTemplateBody,
  CyberRangeConfig,
  RangeScoringEventType,
  RangeEnvironmentAction,
  RangeTemplateView,
  RangeEnvironmentView,
  // Training (FR-T1..T5)
  TrainingDifficulty,
  SolutionRevealPolicy,
  TrainingPathChallenge,
  TrainingXpPolicy,
  TrainingPath,
  TrainingEventConfig,
  TrainingProgressStatus,
  TrainingProgressView,
  BadgeDefinitionView,
  UserBadgeView,
  TrainingLevel,
  TrainingProgressResponse,
  TrainingBadgesResponse,
} from '@flagstorm/shared';

// ── 프로바이더 스냅샷 별칭 ─────────────────────────────────

import type { InstanceSnapshot } from '../providers/types.js';

/**
 * 스냅샷 결과 (프로바이더 선택 메서드 snapshotInstance의 반환).
 * 프로바이더 계약의 InstanceSnapshot과 동일 형태 — {ref, metadata}.
 */
export type RangeSnapshotResult = InstanceSnapshot;

// ── Drizzle 테이블 + Row 타입 (schema.ts 정본) ─────────────

export {
  rangeTemplates,
  trainingProgress,
  badges,
  userBadges,
  backupSnapshots,
} from '../db/schema.js';

export type {
  RangeTemplateRow,
  TrainingProgressRow,
  BadgeRow,
  UserBadgeRow,
  BackupSnapshotRow,
} from '../db/schema.js';