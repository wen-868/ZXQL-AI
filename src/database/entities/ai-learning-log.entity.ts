/**
 * AI 学习回流记录 Entity
 *
 * 对应表: t_ai_learning_log（迁移 159）
 * 自主学习（P2 LN）：经验应用记录 + 采纳评估（positive/negative）。
 *
 * 负责人: 凌舟(AI协助) | 创建日期: 2026-08-15
 */
import { Entity, Column, Index } from 'typeorm';
import { primaryGeneratedColumn } from '../dialect';

@Entity('t_ai_learning_log')
export class AiLearningLogEntity {
  @primaryGeneratedColumn('bigint', { comment: '主键ID' })
  id!: number;

  @Index('idx_learning_tenant')
  @Column({ name: 'tenant_id', type: 'varchar', length: 36, comment: '租户ID' })
  tenantId!: string;

  @Index('idx_learning_tenant_user_signal')
  @Column({
    name: 'user_id',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '员工/用户ID（可选，启用即双维隔离）',
  })
  userId!: string | null;

  @Column({
    name: 'signal_type',
    type: 'varchar',
    length: 32,
    nullable: true,
    comment: '事件信号：correction/adoption/rating/experience',
  })
  signalType!: string | null;

  @Column({
    name: 'score',
    type: 'decimal',
    precision: 5,
    scale: 2,
    nullable: true,
    comment: '评分（0-100，rating 信号用）',
  })
  score!: string | null;

  @Column({
    name: 'source_ref',
    type: 'varchar',
    length: 128,
    nullable: true,
    comment: '事件来源引用（会话ID/记忆键/经验ID）',
  })
  sourceRef!: string | null;

  @Index('idx_learning_dedup')
  @Column({
    name: 'dedup_key',
    type: 'varchar',
    length: 160,
    nullable: true,
    comment: '事件去重键（同键不重复回流）',
  })
  dedupKey!: string | null;

  @Column({
    name: 'exp_id',
    type: 'bigint',
    nullable: true,
    comment: '关联情节经验ID',
  })
  expId!: number | null;

  @Column({
    name: 'hint_key',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '回流提示键',
  })
  hintKey!: string | null;

  @Column({
    name: 'applied_at',
    type: 'datetime',
    default: () => 'CURRENT_TIMESTAMP',
    comment: '应用时间',
  })
  appliedAt!: Date;

  @Column({
    name: 'effect',
    type: 'varchar',
    length: 32,
    nullable: true,
    comment: '效果：positive/negative',
  })
  effect!: string | null;

  @Column({
    name: 'note',
    type: 'varchar',
    length: 500,
    nullable: true,
    comment: '备注',
  })
  note!: string | null;
}
