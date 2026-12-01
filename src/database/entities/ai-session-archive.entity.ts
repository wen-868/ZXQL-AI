/**
 * AI 会话冷备归档 Entity（A4，文档 12.5）
 *
 * 对应表: t_ai_session_archive
 * L2 冷存储：Redis 热记忆（1h TTL）之外的完整对话历史归档，
 * 供审计回溯与用户查看历史（保留 90 天后归档清理）。
 *
 * 负责人: AI底座 | 创建日期: 2026-08-25
 */
import { Column, Entity, Index } from 'typeorm';
import { primaryGeneratedColumn } from '../dialect';

@Entity('t_ai_session_archive')
export class AiSessionArchiveEntity {
  @primaryGeneratedColumn('bigint', { comment: '主键ID' })
  id!: number;

  /** 会话 ID */
  @Index('idx_archive_session')
  @Column({
    name: 'session_id',
    type: 'varchar',
    length: 64,
    comment: '会话 ID',
  })
  sessionId!: string;

  /** 租户 ID */
  @Index('idx_archive_tenant_user')
  @Column({ name: 'tenant_id', type: 'varchar', length: 32, comment: '租户ID' })
  tenantId!: string;

  /** 用户 ID */
  @Column({
    name: 'user_id',
    type: 'varchar',
    length: 32,
    nullable: true,
    comment: '用户 ID',
  })
  userId!: string | null;

  /** 完整对话消息（JSON 数组） */
  @Column({
    name: 'messages_json',
    type: 'json',
    nullable: true,
    comment: '完整对话消息',
  })
  messagesJson!: Array<Record<string, unknown>> | null;

  /** 消息条数 */
  @Column({
    name: 'message_count',
    type: 'int',
    default: 0,
    comment: '消息条数',
  })
  messageCount!: number;

  /** 会话开始时间 */
  @Column({
    name: 'started_at',
    type: 'datetime',
    nullable: true,
    comment: '会话开始时间',
  })
  startedAt!: Date | null;

  /** 最后活跃时间 */
  @Column({
    name: 'ended_at',
    type: 'datetime',
    nullable: true,
    comment: '最后活跃时间',
  })
  endedAt!: Date | null;

  /** 会话标题（可重命名；NULL 表示未命名，由前端按时间兜底显示） */
  @Column({
    name: 'title',
    type: 'varchar',
    length: 200,
    nullable: true,
    comment: '会话标题',
  })
  title!: string | null;

  /** 是否已归档（0=未归档，1=已归档） */
  @Column({
    name: 'archived',
    type: 'tinyint',
    default: 0,
    comment: '是否已归档（0/1）',
  })
  archived!: number;

  /** 归档时间（NULL=未归档） */
  @Column({
    name: 'archived_at',
    type: 'datetime',
    precision: 3,
    nullable: true,
    comment: '归档时间',
  })
  archivedAt!: Date | null;

  /** 是否已软删（0=未删，1=已软删；软删可恢复，不物理删） */
  @Column({
    name: 'deleted',
    type: 'tinyint',
    default: 0,
    comment: '是否已软删（0/1）',
  })
  deleted!: number;

  /** 软删时间（NULL=未删） */
  @Column({
    name: 'deleted_at',
    type: 'datetime',
    precision: 3,
    nullable: true,
    comment: '软删时间',
  })
  deletedAt!: Date | null;

  /** 最后更新时间（重命名/归档/恢复/删除均刷新） */
  @Column({
    name: 'updated_at',
    type: 'datetime',
    precision: 3,
    default: () => 'CURRENT_TIMESTAMP(3)',
    onUpdate: 'CURRENT_TIMESTAMP(3)',
    comment: '最后更新时间',
  })
  updatedAt!: Date;

  @Column({
    name: 'created_at',
    type: 'datetime',
    default: () => 'CURRENT_TIMESTAMP',
    comment: '创建时间',
  })
  createdAt!: Date;
}
