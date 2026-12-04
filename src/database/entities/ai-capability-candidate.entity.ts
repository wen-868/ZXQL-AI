/**
 * AI 总台能力市场 · 能力候选 Entity
 *
 * 对应表: t_ai_capability_candidate（业务库，迁移 027）
 * 一条候选代表"某个来源提出的、可被评测的能力"——市场入口。
 * 来源治理：source_kind/source_ref/source_detail 三件套可追溯到原始出处。
 * 审计链：audit_trace_id 贯穿候选/版本/评测/审核/绑定五表。
 *
 * 负责人: 阿坚 | 创建日期: 2026-12-01
 */
import { Column, Entity, Index } from 'typeorm';
import { dialectColumnType, primaryGeneratedColumn } from '../dialect';

/** 候选状态机：draft → submitted → evaluating → approved/rejected → retired */
export const CAPABILITY_CANDIDATE_STATUSES = [
  'draft',
  'submitted',
  'evaluating',
  'approved',
  'rejected',
  'retired',
] as const;

/** 来源类别（来源治理唯一口径） */
export const CAPABILITY_SOURCE_KINDS = [
  'manual',
  'learning',
  'eval',
  'import',
] as const;

export type CapabilityCandidateStatus =
  (typeof CAPABILITY_CANDIDATE_STATUSES)[number];
export type CapabilitySourceKind = (typeof CAPABILITY_SOURCE_KINDS)[number];

@Entity('t_ai_capability_candidate')
@Index('idx_cap_candidate_status', ['tenantId', 'status', 'deletedAt'])
@Index('idx_cap_candidate_source', ['sourceKind', 'sourceRef'])
@Index('idx_cap_candidate_trace', ['auditTraceId'])
export class AiCapabilityCandidateEntity {
  @primaryGeneratedColumn('bigint', { comment: '主键ID' })
  id!: number;

  @Column({ name: 'tenant_id', type: 'varchar', length: 36, comment: '租户ID' })
  tenantId!: string;

  @Column({
    name: 'capability_key',
    type: 'varchar',
    length: 128,
    comment: '能力键（稳定标识）',
  })
  capabilityKey!: string;

  @Column({
    name: 'display_name',
    type: 'varchar',
    length: 128,
    comment: '展示名',
  })
  displayName!: string;

  @Column({
    name: 'description',
    type: 'text',
    nullable: true,
    comment: '能力说明',
  })
  description!: string | null;

  @Column({
    name: 'source_kind',
    type: 'varchar',
    length: 32,
    comment: '来源类别：manual/learning/eval/import',
  })
  sourceKind!: string;

  @Column({
    name: 'source_ref',
    type: 'varchar',
    length: 160,
    nullable: true,
    comment: '来源引用',
  })
  sourceRef!: string | null;

  @Column({
    name: 'source_detail',
    type: 'json',
    nullable: true,
    comment: '来源明细（可追溯的原始出处快照）',
  })
  sourceDetail!: Record<string, unknown> | null;

  @Column({
    name: 'status',
    type: 'varchar',
    length: 16,
    default: 'draft',
    comment: '状态：draft/submitted/evaluating/approved/rejected/retired',
  })
  status!: string;

  @Column({
    name: 'latest_version_id',
    type: 'bigint',
    nullable: true,
    comment: '当前生效版本ID',
  })
  latestVersionId!: number | null;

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
    name: 'deleted_at',
    type: 'datetime',
    nullable: true,
    comment: '软删时间',
  })
  deletedAt!: Date | null;

  @Column({
    name: 'created_at',
    type: 'datetime',
    default: () => 'CURRENT_TIMESTAMP',
    comment: '创建时间',
  })
  createdAt!: Date;

  @Column({
    name: 'updated_at',
    type: 'datetime',
    default: () => 'CURRENT_TIMESTAMP',
    onUpdate: 'CURRENT_TIMESTAMP',
    comment: '更新时间',
  })
  updatedAt!: Date;
}
