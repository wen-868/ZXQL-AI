/**
 * AI 能力解析审计 Entity
 *
 * 对应表: t_ai_capability_resolution（业务库，迁移 029）
 * 每次 Capability Resolver 解析都追加一行 append-only 快照：
 * 输入哈希、各层来源计数、版本引用、合并结果（含禁用与跳过原因）。
 *
 * 负责人: 阿洲(AI底座) | 创建日期: 2026-12-01
 */
import { Column, Entity, Index } from 'typeorm';
import { dialectColumnType, primaryGeneratedColumn } from '../dialect';

@Entity('t_ai_capability_resolution')
@Index('idx_cap_resolution_tenant', ['tenantId', 'employeeId', 'createdAt'])
@Index('idx_cap_resolution_trace', ['auditTraceId'])
export class AiCapabilityResolutionEntity {
  @primaryGeneratedColumn('bigint', { comment: '主键ID' })
  id!: number;

  @Column({ name: 'tenant_id', type: 'varchar', length: 36, comment: '租户ID' })
  tenantId!: string;

  @Column({
    name: 'employee_id',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '员工/用户ID（可选）',
  })
  employeeId!: string | null;

  @Column({
    name: 'audit_trace_id',
    type: dialectColumnType('char', 'varchar'),
    length: 64,
    comment: '审计追踪ID',
  })
  auditTraceId!: string;

  @Column({
    name: 'input_hash',
    type: dialectColumnType('char', 'varchar'),
    length: 64,
    comment: '解析输入哈希（SHA256）',
  })
  inputHash!: string;

  @Column({
    name: 'catalog_version',
    type: 'varchar',
    length: 16,
    comment: '内置能力目录版本',
  })
  catalogVersion!: string;

  @Column({
    name: 'source_counts',
    type: 'json',
    nullable: true,
    comment: '各层来源计数',
  })
  sourceCounts!: Record<string, number> | null;

  @Column({
    name: 'version_refs',
    type: 'json',
    nullable: true,
    comment: '解析引用的能力版本',
  })
  versionRefs!: Array<Record<string, unknown>> | null;

  @Column({
    name: 'merged',
    type: 'json',
    nullable: true,
    comment: '合并后的能力清单（含禁用与跳过原因）',
  })
  merged!: Record<string, unknown> | null;

  @Column({
    name: 'capability_count',
    type: 'int',
    default: 0,
    comment: '生效能力数',
  })
  capabilityCount!: number;

  @Column({
    name: 'disabled_count',
    type: 'int',
    default: 0,
    comment: '被禁用能力数',
  })
  disabledCount!: number;

  @Column({
    name: 'created_at',
    type: 'datetime',
    default: () => 'CURRENT_TIMESTAMP',
    comment: '解析时间',
  })
  createdAt!: Date;
}
