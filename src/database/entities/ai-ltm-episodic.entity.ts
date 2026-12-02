/**
 * AI 长期记忆-情节 Entity
 *
 * 对应表: t_ai_ltm_episodic（迁移 024）
 * 存储历史交互摘要与成败经验（what/why/outcome）。
 *
 * 负责人: 阿洲(AI底座) | 创建日期: 2026-11-30
 */
import { Entity, Column, Index } from 'typeorm';
import { primaryGeneratedColumn } from '../dialect';

@Entity('t_ai_ltm_episodic')
export class AiLtmEpisodicEntity {
  @primaryGeneratedColumn('bigint', { comment: '主键ID' })
  id!: number;

  @Index('idx_ltm_episodic_tenant')
  @Column({ name: 'tenant_id', type: 'varchar', length: 36, comment: '租户ID' })
  tenantId!: string;

  @Index('idx_ltm_episodic_user')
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
    name: 'summary',
    type: 'varchar',
    length: 1000,
    nullable: true,
    comment: '经验摘要',
  })
  summary!: string | null;

  @Column({
    name: 'what',
    type: 'varchar',
    length: 1000,
    nullable: true,
    comment: '发生了什么',
  })
  what!: string | null;

  @Column({
    name: 'why',
    type: 'varchar',
    length: 1000,
    nullable: true,
    comment: '原因',
  })
  why!: string | null;

  @Column({
    name: 'outcome',
    type: 'varchar',
    length: 32,
    nullable: true,
    comment: 'good/bad',
  })
  outcome!: string | null;

  @Column({ name: 'score', type: 'int', default: 0, comment: '重要度评分' })
  score!: number;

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
    comment: '纠错来源ID',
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

  @Column({
    name: 'created_at',
    type: 'datetime',
    default: () => 'CURRENT_TIMESTAMP',
    comment: '创建时间',
  })
  createdAt!: Date;
}
