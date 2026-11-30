/**
 * AI 总台能力市场 · 能力审核 Entity
 *
 * 对应表: t_ai_capability_review（业务库，迁移 027）
 * 人工审核留痕：必须引用评测结论（evaluation_id），
 * 审核人取管理端身份，不允许匿名审核。
 *
 * 负责人: 阿坚 | 创建日期: 2026-12-01
 */
import { Column, Entity, Index } from 'typeorm';
import { dialectColumnType, primaryGeneratedColumn } from '../dialect';

/** 审核结论：approved（通过）/ rejected（驳回）/ changes_requested（要求修改） */
export const CAPABILITY_REVIEW_DECISIONS = [
  'approved',
  'rejected',
  'changes_requested',
] as const;

export type CapabilityReviewDecision =
  (typeof CAPABILITY_REVIEW_DECISIONS)[number];

@Entity('t_ai_capability_review')
@Index('idx_cap_review_candidate', ['candidateId', 'createdAt'])
@Index('idx_cap_review_version', ['versionId'])
@Index('idx_cap_review_decision', ['decision'])
@Index('idx_cap_review_trace', ['auditTraceId'])
export class AiCapabilityReviewEntity {
  @primaryGeneratedColumn('bigint', { comment: '主键ID' })
  id!: number;

  @Column({ name: 'tenant_id', type: 'varchar', length: 36, comment: '租户ID' })
  tenantId!: string;

  @Column({ name: 'candidate_id', type: 'bigint', comment: '候选ID' })
  candidateId!: number;

  @Column({ name: 'version_id', type: 'bigint', comment: '被审核版本ID' })
  versionId!: number;

  @Column({
    name: 'evaluation_id',
    type: 'bigint',
    nullable: true,
    comment: '依据的评测ID',
  })
  evaluationId!: number | null;

  @Column({
    name: 'decision',
    type: 'varchar',
    length: 24,
    comment: '审核结论：approved/rejected/changes_requested',
  })
  decision!: string;

  @Column({
    name: 'reason',
    type: 'varchar',
    length: 500,
    nullable: true,
    comment: '审核意见',
  })
  reason!: string | null;

  @Column({
    name: 'reviewer_id',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '审核人ID',
  })
  reviewerId!: string | null;

  @Column({
    name: 'reviewer_name',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '审核人名称',
  })
  reviewerName!: string | null;

  @Column({
    name: 'audit_trace_id',
    type: dialectColumnType('char', 'varchar'),
    length: 64,
    nullable: true,
    comment: '审计追踪ID',
  })
  auditTraceId!: string | null;

  @Column({
    name: 'created_at',
    type: 'datetime',
    default: () => 'CURRENT_TIMESTAMP',
    comment: '创建时间',
  })
  createdAt!: Date;
}
