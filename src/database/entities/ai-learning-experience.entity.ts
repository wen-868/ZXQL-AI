/**
 * AI 学习经验回流 Entity
 *
 * 对应表: t_ai_learning_experience（迁移 026）
 * 存储纠错/采纳/评分事件沉淀出的经验，并承载效果回采计数（命中/正向/负向/效果分）。
 *
 * 负责人: 阿洲(AI底座) | 创建日期: 2026-12-01
 */
import { Entity, Column, Index } from 'typeorm';
import { primaryGeneratedColumn } from '../dialect';

@Entity('t_ai_learning_experience')
export class AiLearningExperienceEntity {
  @primaryGeneratedColumn('bigint', { comment: '主键ID' })
  id!: number;

  @Index('idx_learning_exp_tenant_user')
  @Column({ name: 'tenant_id', type: 'varchar', length: 36, comment: '租户ID' })
  tenantId!: string;

  @Index('idx_learning_exp_tenant_user')
  @Column({
    name: 'user_id',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '员工/用户ID（可选，启用即双维隔离）',
  })
  userId!: string | null;

  @Index('idx_learning_exp_type')
  @Column({
    name: 'exp_type',
    type: 'varchar',
    length: 32,
    comment: '经验类型：correction/adoption/rating/experience',
  })
  expType!: string;

  @Index('idx_learning_exp_source')
  @Column({
    name: 'source_kind',
    type: 'varchar',
    length: 32,
    comment: '来源类别：personal_memory/episodic/archival/manual',
  })
  sourceKind!: string;

  @Index('idx_learning_exp_source')
  @Column({
    name: 'source_ref',
    type: 'varchar',
    length: 128,
    nullable: true,
    comment: '来源引用（记忆键/情节ID/事件ID）',
  })
  sourceRef!: string | null;

  @Column({
    name: 'memory_key',
    type: 'varchar',
    length: 128,
    nullable: true,
    comment: '关联的个人记忆键',
  })
  memoryKey!: string | null;

  @Column({
    name: 'payload',
    type: 'json',
    nullable: true,
    comment: '经验内容',
  })
  payload!: Record<string, unknown> | null;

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
    name: 'hit_count',
    type: 'int',
    default: 0,
    comment: '效果回采：命中次数',
  })
  hitCount!: number;

  @Column({
    name: 'success_count',
    type: 'int',
    default: 0,
    comment: '效果回采：正向次数',
  })
  successCount!: number;

  @Column({
    name: 'fail_count',
    type: 'int',
    default: 0,
    comment: '效果回采：负向次数',
  })
  failCount!: number;

  @Column({
    name: 'effect_score',
    type: 'decimal',
    precision: 5,
    scale: 2,
    nullable: true,
    comment: '效果分（-100 到 100）',
  })
  effectScore!: string | null;

  @Index('idx_learning_exp_status')
  @Column({
    name: 'status',
    type: 'varchar',
    length: 16,
    default: 'active',
    comment: '状态：active/retired',
  })
  status!: string;

  @Column({
    name: 'correction_of',
    type: 'bigint',
    nullable: true,
    comment: '纠错来源ID（指向被纠错的经验）',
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
    name: 'deleted_at',
    type: 'datetime',
    nullable: true,
    comment: '软删时间（NULL=未删）',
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
