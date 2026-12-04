/**
 * AI 总台能力市场 · 能力版本 Entity
 *
 * 对应表: t_ai_capability_version（业务库，迁移 027）
 * 同一候选的不可变版本快照；spec_hash 用于防篡改与去重，
 * (candidate_id, version) 唯一，禁止同版本号覆盖。
 *
 * 负责人: 阿坚 | 创建日期: 2026-12-01
 */
import { Column, Entity, Index } from 'typeorm';
import { dialectColumnType, primaryGeneratedColumn } from '../dialect';

/** 版本状态：staged（草稿）→ candidate（可评测）→ active（生效）→ deprecated（下线） */
export const CAPABILITY_VERSION_STATUSES = [
  'staged',
  'candidate',
  'active',
  'deprecated',
] as const;

export type CapabilityVersionStatus =
  (typeof CAPABILITY_VERSION_STATUSES)[number];

@Entity('t_ai_capability_version')
@Index('idx_cap_version_tenant_status', ['tenantId', 'status', 'deletedAt'])
@Index('idx_cap_version_hash', ['specHash'])
@Index('idx_cap_version_trace', ['auditTraceId'])
export class AiCapabilityVersionEntity {
  @primaryGeneratedColumn('bigint', { comment: '主键ID' })
  id!: number;

  @Column({ name: 'tenant_id', type: 'varchar', length: 36, comment: '租户ID' })
  tenantId!: string;

  @Column({ name: 'candidate_id', type: 'bigint', comment: '所属候选ID' })
  candidateId!: number;

  @Column({ name: 'version', type: 'varchar', length: 32, comment: '版本号' })
  version!: string;

  @Column({ name: 'spec', type: 'json', comment: '能力规格（工具清单/契约）' })
  spec!: Record<string, unknown>;

  @Column({
    name: 'spec_hash',
    type: dialectColumnType('char', 'varchar'),
    length: 64,
    comment: '规格内容哈希（SHA256）',
  })
  specHash!: string;

  @Column({
    name: 'source_kind',
    type: 'varchar',
    length: 32,
    comment: '来源类别',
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
    name: 'status',
    type: 'varchar',
    length: 16,
    default: 'staged',
    comment: '状态：staged/candidate/active/deprecated',
  })
  status!: string;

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
