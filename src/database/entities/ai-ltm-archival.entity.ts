/**
 * AI 长期记忆-归档 Entity
 *
 * 对应表: t_ai_ltm_archival（迁移 024）
 * 存储文档/知识沉淀（选品库、话术模板、复盘结论）。
 *
 * 负责人: 阿洲(AI底座) | 创建日期: 2026-11-30
 */
import { Entity, Column, Index } from 'typeorm';
import { primaryGeneratedColumn } from '../dialect';

@Entity('t_ai_ltm_archival')
export class AiLtmArchivalEntity {
  @primaryGeneratedColumn('bigint', { comment: '主键ID' })
  id!: number;

  @Index('idx_ltm_archival_tenant')
  @Column({ name: 'tenant_id', type: 'varchar', length: 36, comment: '租户ID' })
  tenantId!: string;

  @Index('idx_ltm_archival_user')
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

  @Column({ name: 'title', type: 'varchar', length: 255, comment: '标题' })
  title!: string;

  @Column({
    name: 'body',
    type: 'text',
    nullable: true,
    comment: '正文',
  })
  body!: string | null;

  @Column({
    name: 'source',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '来源',
  })
  source!: string | null;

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
