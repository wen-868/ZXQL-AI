/**
 * AI 总台能力市场 · 审计链 Entity
 *
 * 对应表: t_ai_capability_audit（业务库，迁移 027）
 * append-only：只插入、不更新、不删除。同一业务动作的 audit_trace_id
 * 贯穿候选/版本/评测/审核/绑定五表，构成可追溯的来源治理链。
 *
 * 负责人: 阿坚 | 创建日期: 2026-12-01
 */
import { Column, Entity, Index } from 'typeorm';
import { dialectColumnType, primaryGeneratedColumn } from '../dialect';

/** 审计实体类型 */
export const CAPABILITY_AUDIT_ENTITY_TYPES = [
  'candidate',
  'version',
  'evaluation',
  'review',
  'binding',
] as const;

/** 审计动作 */
export const CAPABILITY_AUDIT_ACTIONS = [
  'create',
  'submit',
  'evaluate',
  'review',
  'bind',
  'revoke',
  'retire',
] as const;

export type CapabilityAuditEntityType =
  (typeof CAPABILITY_AUDIT_ENTITY_TYPES)[number];
export type CapabilityAuditAction =
  (typeof CAPABILITY_AUDIT_ACTIONS)[number];

@Entity('t_ai_capability_audit')
@Index('idx_cap_audit_trace', ['auditTraceId'])
@Index('idx_cap_audit_entity', ['entityType', 'entityId'])
@Index('idx_cap_audit_tenant_time', ['tenantId', 'createdAt'])
export class AiCapabilityAuditEntity {
  @primaryGeneratedColumn('bigint', { comment: '主键ID' })
  id!: number;

  @Column({ name: 'tenant_id', type: 'varchar', length: 36, comment: '租户ID' })
  tenantId!: string;

  @Column({
    name: 'audit_trace_id',
    type: dialectColumnType('char', 'varchar'),
    length: 64,
    comment: '审计追踪ID',
  })
  auditTraceId!: string;

  @Column({
    name: 'entity_type',
    type: 'varchar',
    length: 32,
    comment: '实体类型：candidate/version/evaluation/review/binding',
  })
  entityType!: string;

  @Column({ name: 'entity_id', type: 'bigint', comment: '实体ID' })
  entityId!: number;

  @Column({
    name: 'action',
    type: 'varchar',
    length: 32,
    comment: '动作：create/submit/evaluate/review/bind/revoke/retire',
  })
  action!: string;

  @Column({
    name: 'from_status',
    type: 'varchar',
    length: 16,
    nullable: true,
    comment: '变更前状态',
  })
  fromStatus!: string | null;

  @Column({
    name: 'to_status',
    type: 'varchar',
    length: 16,
    nullable: true,
    comment: '变更后状态',
  })
  toStatus!: string | null;

  @Column({
    name: 'source_kind',
    type: 'varchar',
    length: 32,
    nullable: true,
    comment: '来源类别',
  })
  sourceKind!: string | null;

  @Column({
    name: 'source_ref',
    type: 'varchar',
    length: 160,
    nullable: true,
    comment: '来源引用',
  })
  sourceRef!: string | null;

  @Column({
    name: 'operator_id',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '操作人ID',
  })
  operatorId!: string | null;

  @Column({
    name: 'operator_name',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '操作人名称',
  })
  operatorName!: string | null;

  @Column({
    name: 'detail',
    type: 'json',
    nullable: true,
    comment: '动作明细（不含敏感信息）',
  })
  detail!: Record<string, unknown> | null;

  @Column({
    name: 'created_at',
    type: 'datetime',
    default: () => 'CURRENT_TIMESTAMP',
    comment: '创建时间',
  })
  createdAt!: Date;
}
