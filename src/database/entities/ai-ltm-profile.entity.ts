/**
 * AI 长期记忆-档案 Entity
 *
 * 对应表: t_ai_ltm_profile（迁移 024）
 * 存储租户/用户稳定事实：偏好、常用对象、品牌调性、禁区。
 *
 * 负责人: 阿洲(AI底座) | 创建日期: 2026-11-30
 */
import { Entity, Column, Index } from 'typeorm';
import { primaryGeneratedColumn } from '../dialect';

@Entity('t_ai_ltm_profile')
export class AiLtmProfileEntity {
  @primaryGeneratedColumn('bigint', { comment: '主键ID' })
  id!: number;

  @Index('idx_ltm_profile_tenant')
  @Column({ name: 'tenant_id', type: 'varchar', length: 36, comment: '租户ID' })
  tenantId!: string;

  @Index('idx_ltm_profile_user')
  @Column({
    name: 'user_id',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '用户ID（可选）',
  })
  userId!: string | null;

  @Column({
    name: 'customer_id',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '客户ID（可选，运营客户端）',
  })
  customerId!: string | null;

  @Column({
    name: 'entity_type',
    type: 'varchar',
    length: 32,
    default: 'tenant',
    comment: '主体类型',
  })
  entityType!: string;

  @Column({
    name: 'entity_id',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '主体ID',
  })
  entityId!: string | null;

  @Column({ name: 'k', type: 'varchar', length: 128, comment: '档案键' })
  k!: string;

  @Column({
    name: 'v_json',
    type: 'json',
    nullable: true,
    comment: '档案值',
  })
  vJson!: Record<string, unknown> | null;

  @Column({
    name: 'deleted_at',
    type: 'datetime',
    nullable: true,
    comment: '软删时间（NULL=未删）',
  })
  deletedAt!: Date | null;

  @Column({
    name: 'correction_of',
    type: 'bigint',
    nullable: true,
    comment: '纠错来源ID（指向被纠错的记录）',
  })
  correctionOf!: number | null;

  @Column({
    name: 'audit_trace_id',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '审计追踪ID',
  })
  auditTraceId!: string | null;

  @Column({
    name: 'expires_at',
    type: 'datetime',
    nullable: true,
    comment: '过期时间（NULL=永不过期）',
  })
  expiresAt!: Date | null;

  @Index('idx_ltm_profile_tenant_user_scope')
  @Column({
    name: 'scope',
    type: 'varchar',
    length: 32,
    default: 'tenant',
    comment: '作用域：personal/tenant/global',
  })
  scope!: string;

  @Column({
    name: 'confidence',
    type: 'decimal',
    precision: 3,
    scale: 2,
    nullable: true,
    comment: '置信度 0.00-1.00',
  })
  confidence!: string | null;

  @Column({
    name: 'source_ref',
    type: 'varchar',
    length: 128,
    nullable: true,
    comment: '事实来源引用（会话ID/事件ID）',
  })
  sourceRef!: string | null;

  @Column({
    name: 'extracted_at',
    type: 'datetime',
    nullable: true,
    comment: '事实抽取时间',
  })
  extractedAt!: Date | null;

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
