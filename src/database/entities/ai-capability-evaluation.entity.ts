/**
 * AI 总台能力市场 · 能力评测 Entity
 *
 * 对应表: t_ai_capability_evaluation（业务库，迁移 027）
 * 评测固定集口径不可变：dataset_key + dataset_hash 双锁，
 * 口径漂移（固定集内容变化）会被 dataset_hash 判定出来，不允许静默换集。
 *
 * 负责人: 阿坚 | 创建日期: 2026-12-01
 */
import { Column, Entity, Index } from 'typeorm';
import { dialectColumnType, primaryGeneratedColumn } from '../dialect';

/** 评测结论：pending（待判）/ promote（可晋级）/ block（阻断） */
export const CAPABILITY_EVALUATION_DECISIONS = [
  'pending',
  'promote',
  'block',
] as const;

export type CapabilityEvaluationDecision =
  (typeof CAPABILITY_EVALUATION_DECISIONS)[number];

@Entity('t_ai_capability_evaluation')
@Index('idx_cap_eval_version', ['versionId', 'createdAt'])
@Index('idx_cap_eval_tenant', ['tenantId', 'datasetKey'])
@Index('idx_cap_eval_decision', ['decision'])
@Index('idx_cap_eval_trace', ['auditTraceId'])
export class AiCapabilityEvaluationEntity {
  @primaryGeneratedColumn('bigint', { comment: '主键ID' })
  id!: number;

  @Column({ name: 'tenant_id', type: 'varchar', length: 36, comment: '租户ID' })
  tenantId!: string;

  @Column({ name: 'candidate_id', type: 'bigint', comment: '候选ID' })
  candidateId!: number;

  @Column({ name: 'version_id', type: 'bigint', comment: '被评测版本ID' })
  versionId!: number;

  @Column({
    name: 'dataset_key',
    type: 'varchar',
    length: 64,
    comment: '固定集键（口径不可变）',
  })
  datasetKey!: string;

  @Column({
    name: 'dataset_hash',
    type: dialectColumnType('char', 'varchar'),
    length: 64,
    comment: '固定集内容哈希（防口径漂移）',
  })
  datasetHash!: string;

  @Column({ name: 'case_total', type: 'int', default: 0, comment: '用例总数' })
  caseTotal!: number;

  @Column({
    name: 'case_passed',
    type: 'int',
    default: 0,
    comment: '通过用例数',
  })
  casePassed!: number;

  @Column({
    name: 'case_failed',
    type: 'int',
    default: 0,
    comment: '失败用例数',
  })
  caseFailed!: number;

  @Column({
    name: 'success_rate',
    type: 'decimal',
    precision: 6,
    scale: 4,
    nullable: true,
    comment: '成功率',
  })
  successRate!: string | null;

  @Column({
    name: 'permission_violations',
    type: 'int',
    default: 0,
    comment: '越权次数',
  })
  permissionViolations!: number;

  @Column({
    name: 'p95_latency_ms',
    type: 'int',
    nullable: true,
    comment: 'P95 延迟毫秒',
  })
  p95LatencyMs!: number | null;

  @Column({
    name: 'avg_cost_usd',
    type: 'decimal',
    precision: 10,
    scale: 6,
    nullable: true,
    comment: '平均成本（美元）',
  })
  avgCostUsd!: string | null;

  @Column({
    name: 'decision',
    type: 'varchar',
    length: 16,
    default: 'pending',
    comment: '结论：pending/promote/block',
  })
  decision!: string;

  @Column({
    name: 'decision_reasons',
    type: 'json',
    nullable: true,
    comment: '结论理由清单',
  })
  decisionReasons!: string[] | null;

  @Column({
    name: 'result_detail',
    type: 'json',
    nullable: true,
    comment: '逐用例结果（可追溯）',
  })
  resultDetail!: Record<string, unknown>[] | null;

  @Column({
    name: 'audit_trace_id',
    type: dialectColumnType('char', 'varchar'),
    length: 64,
    nullable: true,
    comment: '审计追踪ID',
  })
  auditTraceId!: string | null;

  @Column({
    name: 'created_by',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '创建人',
  })
  createdBy!: string | null;

  @Column({
    name: 'created_at',
    type: 'datetime',
    default: () => 'CURRENT_TIMESTAMP',
    comment: '创建时间',
  })
  createdAt!: Date;
}
