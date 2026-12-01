/**
 * AI 总台能力市场 · 能力绑定 Entity
 *
 * 对应表: t_ai_capability_binding（业务库，迁移 027）
 * 把某个已审核通过的版本绑定到员工/工具集/租户默认作用域。
 * 唯一键 (tenant_id, bind_type, bind_target, version_id) 防重复绑定；
 * 解绑走 status=revoked + revoked_at，不物理删除（保留可追溯）。
 *
 * 负责人: 阿坚 | 创建日期: 2026-12-01
 */
import { Column, Entity, Index } from 'typeorm';
import { dialectColumnType, primaryGeneratedColumn } from '../dialect';

/** 绑定类型 */
export const CAPABILITY_BIND_TYPES = [
  'employee',
  'toolset',
  'tenant_default',
] as const;

export type CapabilityBindType = (typeof CAPABILITY_BIND_TYPES)[number];

@Entity('t_ai_capability_binding')
@Index('idx_cap_binding_status', ['tenantId', 'status'])
@Index('idx_cap_binding_version', ['versionId'])
@Index('idx_cap_binding_trace', ['auditTraceId'])
export class AiCapabilityBindingEntity {
  @primaryGeneratedColumn('bigint', { comment: '主键ID' })
  id!: number;

  @Column({ name: 'tenant_id', type: 'varchar', length: 36, comment: '租户ID' })
  tenantId!: string;

  @Column({ name: 'candidate_id', type: 'bigint', comment: '候选ID' })
  candidateId!: number;

  @Column({ name: 'version_id', type: 'bigint', comment: '绑定的版本ID' })
  versionId!: number;

  @Column({
    name: 'bind_type',
    type: 'varchar',
    length: 32,
    comment: '绑定类型：employee/toolset/tenant_default',
  })
  bindType!: string;

  @Column({
    name: 'bind_target',
    type: 'varchar',
    length: 128,
    comment: '绑定目标（员工UID/工具集键/tenant）',
  })
  bindTarget!: string;

  @Column({
    name: 'status',
    type: 'varchar',
    length: 16,
    default: 'active',
    comment: '状态：active/revoked',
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
    name: 'revoked_at',
    type: 'datetime',
    nullable: true,
    comment: '解绑时间',
  })
  revokedAt!: Date | null;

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
