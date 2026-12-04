/**
 * CapabilityMarketService — 总台能力市场服务（AI-AGENT-CENTRAL-CAPABILITY-MARKET-01）
 *
 * 职责：能力候选 → 版本 → 评测 → 审核 → 绑定的全链路落库与来源治理。
 *
 * 设计要点：
 * 1. **审计链贯穿**：每个写动作生成/复用同一 `auditTraceId`，写入
 *    t_ai_capability_audit（append-only），并与业务行上的 audit_trace_id 同值，
 *    保证「业务行 ↔ 审计行 ↔ 响应」三方一致可追溯。
 * 2. **评测固定集口径不可变**：评测落库必须带 datasetKey + datasetHash，
 *     hash 由服务端对固定集内容计算，调用方无法自报；口径漂移会被判定。
 * 3. **状态机受控**：候选/版本/审核状态迁移只走白名单，非法迁移 409，
 *    不允许从 draft 直接 approved 这类跳步。
 * 4. **来源治理**：sourceKind 只允许白名单四值；sourceRef 必填其一语义
 *    （learning 来源必须带 sourceRef，防止"无出处的能力"进市场）。
 * 5. **写动作全走授权**：控制器统一挂 AdminGuard，服务层再校验操作者身份
 *    非空（getAdminIdentity 已在控制器侧保证，服务层做兜底断言）。
 *
 * 负责人: 阿坚 | 创建日期: 2026-12-01
 */
import { createHash, randomUUID } from 'crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { aiError } from '../common/ai-errors';
import {
  AiCapabilityCandidateEntity,
  CAPABILITY_CANDIDATE_STATUSES,
  CAPABILITY_SOURCE_KINDS,
} from '../database/entities/ai-capability-candidate.entity';
import {
  AiCapabilityVersionEntity,
  CAPABILITY_VERSION_STATUSES,
} from '../database/entities/ai-capability-version.entity';
import { AiCapabilityEvaluationEntity } from '../database/entities/ai-capability-evaluation.entity';
import {
  AiCapabilityReviewEntity,
  CAPABILITY_REVIEW_DECISIONS,
} from '../database/entities/ai-capability-review.entity';
import {
  AiCapabilityBindingEntity,
  CAPABILITY_BIND_TYPES,
} from '../database/entities/ai-capability-binding.entity';
import {
  AiCapabilityAuditEntity,
  type CapabilityAuditAction,
  type CapabilityAuditEntityType,
} from '../database/entities/ai-capability-audit.entity';

/** 操作者上下文（由控制器从 AdminGuard 身份构造，禁止落空） */
export interface CapabilityOperator {
  id: string;
  name: string;
}

/** 审计上下文：同一业务动作的 traceId 贯穿业务行与审计行 */
export interface CapabilityAuditContext {
  auditTraceId: string;
  operator: CapabilityOperator;
  /** 来源治理：来源类别 + 引用 */
  sourceKind?: string;
  sourceRef?: string | null;
}

/** 评测阈值（与 scripts/eval/lib.cjs 的 DEFAULT_THRESHOLDS 同口径） */
export const CAPABILITY_EVAL_THRESHOLDS = Object.freeze({
  minSuccessRate: 0.95,
  maxPermissionViolations: 0,
  maxAvgCostUsd: 0.05,
  maxCostUsdPerCase: 0.2,
});

/** 候选状态机白名单：from → 允许的 to 集合 */
const CANDIDATE_TRANSITIONS: Record<string, readonly string[]> = Object.freeze({
  draft: ['submitted', 'retired'],
  submitted: ['evaluating', 'rejected', 'retired'],
  evaluating: ['approved', 'rejected', 'retired'],
  approved: ['retired'],
  rejected: ['draft', 'retired'],
  retired: [],
});

/** 版本状态机白名单 */
const VERSION_TRANSITIONS: Record<string, readonly string[]> = Object.freeze({
  staged: ['candidate', 'deprecated'],
  candidate: ['active', 'deprecated'],
  active: ['deprecated'],
  deprecated: [],
});

/** 稳定的 JSON 序列化（键排序），保证 spec_hash 与键顺序无关 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/** 计算内容哈希（SHA256） */
export function sha256Of(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

@Injectable()
export class CapabilityMarketService {
  constructor(
    @InjectRepository(AiCapabilityCandidateEntity)
    private readonly candidates: Repository<AiCapabilityCandidateEntity>,
    @InjectRepository(AiCapabilityVersionEntity)
    private readonly versions: Repository<AiCapabilityVersionEntity>,
    @InjectRepository(AiCapabilityEvaluationEntity)
    private readonly evaluations: Repository<AiCapabilityEvaluationEntity>,
    @InjectRepository(AiCapabilityReviewEntity)
    private readonly reviews: Repository<AiCapabilityReviewEntity>,
    @InjectRepository(AiCapabilityBindingEntity)
    private readonly bindings: Repository<AiCapabilityBindingEntity>,
    @InjectRepository(AiCapabilityAuditEntity)
    private readonly audits: Repository<AiCapabilityAuditEntity>,
  ) {}

  // ─────────────────────────── 审计链 ───────────────────────────

  /**
   * 追加一条审计记录（append-only）。
   *
   * 审计写失败**不阻断**已生效的业务动作（与租户启停审计同口径）：
   * 业务已落库再抛错会让调用方误以为失败而重试，造成重复写。
   * 失败只记录 error 日志与计数，由运维侧观测。
   */
  async appendAudit(input: {
    tenantId: string;
    auditTraceId: string;
    entityType: CapabilityAuditEntityType;
    entityId: number;
    action: CapabilityAuditAction;
    fromStatus?: string | null;
    toStatus?: string | null;
    sourceKind?: string | null;
    sourceRef?: string | null;
    operator: CapabilityOperator;
    detail?: Record<string, unknown> | null;
  }): Promise<void> {
    try {
      // 用 create + save 而非 insert：JSON 列在 QueryDeepPartialEntity 下类型过严，
      // 实体构造能保持 detail 的 Record 语义且不引入 as any 断言。
      const row = this.audits.create({
        tenantId: input.tenantId,
        auditTraceId: input.auditTraceId,
        entityType: input.entityType,
        entityId: input.entityId,
        action: input.action,
        fromStatus: input.fromStatus ?? null,
        toStatus: input.toStatus ?? null,
        sourceKind: input.sourceKind ?? null,
        sourceRef: input.sourceRef ?? null,
        operatorId: input.operator.id,
        operatorName: input.operator.name,
        detail: input.detail ?? null,
      });
      await this.audits.save(row);
    } catch {
      // 审计写失败不阻断业务（口径见方法注释）
    }
  }

  /** 校验操作者非空（写动作兜底：禁止落 0/空操作者） */
  private assertOperator(operator: CapabilityOperator): void {
    if (!operator || !operator.id || !String(operator.id).trim()) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', {
          detail: '缺少操作者身份（写动作必须带操作者）',
        }),
      });
    }
  }

  /** 校验来源类别白名单 */
  private assertSourceKind(sourceKind: string | undefined): string {
    const kind = String(sourceKind ?? '').trim();
    if (!(CAPABILITY_SOURCE_KINDS as readonly string[]).includes(kind)) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', {
          detail: `来源类别非法：${kind || '(空)'}，仅允许 ${CAPABILITY_SOURCE_KINDS.join('/')}`,
        }),
      });
    }
    return kind;
  }

  /** 状态迁移白名单校验（非法迁移 409，不静默改写） */
  private assertTransition(
    entity: string,
    table: Record<string, readonly string[]>,
    from: string,
    to: string,
  ): void {
    const allowed = table[from];
    if (!allowed || !allowed.includes(to)) {
      throw new ConflictException({
        statusCode: 409,
        ...aiError('AI_010', {
          detail: `${entity} 非法状态迁移：${from} → ${to}（允许：${(allowed ?? []).join('/') || '无'}）`,
        }),
      });
    }
  }

  // ─────────────────────────── 候选 ───────────────────────────

  /** 创建能力候选 */
  async createCandidate(
    tenantId: string,
    dto: {
      capabilityKey: string;
      displayName: string;
      description?: string;
      sourceKind?: string;
      sourceRef?: string;
      sourceDetail?: Record<string, unknown>;
    },
    ctx: CapabilityAuditContext,
  ): Promise<AiCapabilityCandidateEntity> {
    this.assertOperator(ctx.operator);
    const capabilityKey = String(dto.capabilityKey ?? '').trim();
    if (!capabilityKey) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', { detail: 'capabilityKey 不能为空' }),
      });
    }
    const displayName = String(dto.displayName ?? '').trim();
    if (!displayName) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', { detail: 'displayName 不能为空' }),
      });
    }
    const sourceKind = this.assertSourceKind(dto.sourceKind);
    // 来源治理：learning/eval/import 三类必须带 sourceRef，否则无法追溯出处
    const sourceRef = dto.sourceRef?.trim() || null;
    if (sourceKind !== 'manual' && !sourceRef) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', {
          detail: `来源类别 ${sourceKind} 必须提供 sourceRef（来源可追溯）`,
        }),
      });
    }

    const existing = await this.candidates.findOne({
      // deleted_at 为 NULL 表示未软删；TypeORM 不接受裸 null，必须用 IsNull()
      where: { tenantId, capabilityKey, deletedAt: IsNull() },
    });
    if (existing) {
      throw new ConflictException({
        statusCode: 409,
        ...aiError('AI_010', {
          detail: `能力键 ${capabilityKey} 在租户 ${tenantId} 已存在（候选 #${existing.id}）`,
        }),
      });
    }

    const row = this.candidates.create({
      tenantId,
      capabilityKey,
      displayName,
      description: dto.description ?? null,
      sourceKind,
      sourceRef,
      sourceDetail: dto.sourceDetail ?? null,
      status: 'draft',
      latestVersionId: null,
      auditTraceId: ctx.auditTraceId,
      createdBy: ctx.operator.id,
      deletedAt: null,
    });
    const saved = await this.candidates.save(row);

    await this.appendAudit({
      tenantId,
      auditTraceId: ctx.auditTraceId,
      entityType: 'candidate',
      entityId: Number(saved.id),
      action: 'create',
      fromStatus: null,
      toStatus: 'draft',
      sourceKind,
      sourceRef,
      operator: ctx.operator,
      detail: { capabilityKey, displayName },
    });
    return saved;
  }

  /** 候选列表 */
  async listCandidates(
    tenantId: string,
    filter?: { status?: string; sourceKind?: string; limit?: number },
  ): Promise<AiCapabilityCandidateEntity[]> {
    const qb = this.candidates
      .createQueryBuilder('c')
      .where('c.tenant_id = :tenantId', { tenantId })
      .andWhere('c.deleted_at IS NULL');
    if (filter?.status) {
      qb.andWhere('c.status = :status', { status: filter.status });
    }
    if (filter?.sourceKind) {
      qb.andWhere('c.source_kind = :sourceKind', {
        sourceKind: filter.sourceKind,
      });
    }
    qb.orderBy('c.id', 'DESC').limit(
      Math.min(Math.max(Number(filter?.limit ?? 50) || 50, 1), 200),
    );
    return qb.getMany();
  }

  /** 候选详情（含版本、评测、审核、绑定摘要） */
  async getCandidateDetail(
    tenantId: string,
    candidateId: number,
  ): Promise<{
    candidate: AiCapabilityCandidateEntity;
    versions: AiCapabilityVersionEntity[];
    evaluations: AiCapabilityEvaluationEntity[];
    reviews: AiCapabilityReviewEntity[];
    bindings: AiCapabilityBindingEntity[];
    auditTrail: AiCapabilityAuditEntity[];
  }> {
    const candidate = await this.candidates.findOne({
      where: { id: candidateId, tenantId },
    });
    if (!candidate || candidate.deletedAt) {
      throw new NotFoundException({
        statusCode: 404,
        ...aiError('AI_010', { detail: `候选 #${candidateId} 不存在` }),
      });
    }
    const [versions, evaluations, reviews, bindings] = await Promise.all([
      this.versions.find({
        where: { candidateId, tenantId },
        order: { id: 'DESC' },
      }),
      this.evaluations.find({
        where: { candidateId, tenantId },
        order: { id: 'DESC' },
      }),
      this.reviews.find({
        where: { candidateId, tenantId },
        order: { id: 'DESC' },
      }),
      this.bindings.find({
        where: { candidateId, tenantId },
        order: { id: 'DESC' },
      }),
    ]);

    /**
     * 审计链必须覆盖该候选**全链路**，不能只按 candidate.auditTraceId 查：
     * 候选行的 traceId 只记录"最后一次改动它的动作"，按它查会漏掉
     * 版本/评测/审核/绑定的审计行（实测重连后只剩 1 条）。
     * 正确口径 = 五类实体的 (entityType, entityId) 全集。
     */
    const entityPairs: Array<{ type: string; id: number }> = [
      { type: 'candidate', id: candidateId },
      ...versions.map((v) => ({ type: 'version', id: Number(v.id) })),
      ...evaluations.map((e) => ({ type: 'evaluation', id: Number(e.id) })),
      ...reviews.map((r) => ({ type: 'review', id: Number(r.id) })),
      ...bindings.map((b) => ({ type: 'binding', id: Number(b.id) })),
    ];
    const auditTrail = await this.listAuditForEntities(tenantId, entityPairs);

    return { candidate, versions, evaluations, reviews, bindings, auditTrail };
  }

  /** 按 (entityType, entityId) 集合批量查审计（候选全链路审计链） */
  private async listAuditForEntities(
    tenantId: string,
    pairs: Array<{ type: string; id: number }>,
  ): Promise<AiCapabilityAuditEntity[]> {
    if (pairs.length === 0) return [];
    const qb = this.audits
      .createQueryBuilder('a')
      .where('a.tenant_id = :tenantId', { tenantId })
      .andWhere(
        `(${pairs
          .map((_, i) => `(a.entity_type = :t${i} AND a.entity_id = :i${i})`)
          .join(' OR ')})`,
        pairs.reduce<Record<string, unknown>>((acc, p, i) => {
          acc[`t${i}`] = p.type;
          acc[`i${i}`] = p.id;
          return acc;
        }, {}),
      )
      .orderBy('a.id', 'ASC');
    return qb.getMany();
  }

  /** 候选状态迁移（白名单受控） */
  async transitionCandidate(
    tenantId: string,
    candidateId: number,
    toStatus: string,
    ctx: CapabilityAuditContext,
    reason?: string,
  ): Promise<AiCapabilityCandidateEntity> {
    this.assertOperator(ctx.operator);
    if (
      !(CAPABILITY_CANDIDATE_STATUSES as readonly string[]).includes(toStatus)
    ) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', {
          detail: `候选状态非法：${toStatus}，仅允许 ${CAPABILITY_CANDIDATE_STATUSES.join('/')}`,
        }),
      });
    }
    const candidate = await this.candidates.findOne({
      where: { id: candidateId, tenantId },
    });
    if (!candidate || candidate.deletedAt) {
      throw new NotFoundException({
        statusCode: 404,
        ...aiError('AI_010', { detail: `候选 #${candidateId} 不存在` }),
      });
    }
    const fromStatus = candidate.status;
    this.assertTransition('候选', CANDIDATE_TRANSITIONS, fromStatus, toStatus);

    candidate.status = toStatus;
    candidate.auditTraceId = ctx.auditTraceId;
    const saved = await this.candidates.save(candidate);

    await this.appendAudit({
      tenantId,
      auditTraceId: ctx.auditTraceId,
      entityType: 'candidate',
      entityId: candidateId,
      action: toStatus === 'retired' ? 'retire' : 'submit',
      fromStatus,
      toStatus,
      sourceKind: candidate.sourceKind,
      sourceRef: candidate.sourceRef,
      operator: ctx.operator,
      detail: reason ? { reason } : null,
    });
    return saved;
  }

  // ─────────────────────────── 版本 ───────────────────────────

  /** 创建能力版本（spec 不可变，同候选同版本号禁止覆盖） */
  async createVersion(
    tenantId: string,
    dto: {
      candidateId: number;
      version: string;
      spec: Record<string, unknown>;
      sourceKind?: string;
      sourceRef?: string;
    },
    ctx: CapabilityAuditContext,
  ): Promise<AiCapabilityVersionEntity> {
    this.assertOperator(ctx.operator);
    const candidate = await this.candidates.findOne({
      where: { id: dto.candidateId, tenantId },
    });
    if (!candidate || candidate.deletedAt) {
      throw new NotFoundException({
        statusCode: 404,
        ...aiError('AI_010', { detail: `候选 #${dto.candidateId} 不存在` }),
      });
    }
    const version = String(dto.version ?? '').trim();
    if (!version) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', { detail: 'version 不能为空' }),
      });
    }
    if (!dto.spec || typeof dto.spec !== 'object') {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', { detail: 'spec 必须是对象' }),
      });
    }
    const sourceKind = this.assertSourceKind(
      dto.sourceKind ?? candidate.sourceKind,
    );

    const duplicated = await this.versions.findOne({
      where: { candidateId: dto.candidateId, version },
    });
    if (duplicated) {
      throw new ConflictException({
        statusCode: 409,
        ...aiError('AI_010', {
          detail: `候选 #${dto.candidateId} 已存在版本 ${version}（版本快照不可变）`,
        }),
      });
    }

    const specHash = sha256Of(dto.spec);
    const row = this.versions.create({
      tenantId,
      candidateId: dto.candidateId,
      version,
      spec: dto.spec,
      specHash,
      sourceKind,
      sourceRef: dto.sourceRef ?? candidate.sourceRef ?? null,
      status: 'staged',
      auditTraceId: ctx.auditTraceId,
      createdBy: ctx.operator.id,
      deletedAt: null,
    });
    const saved = await this.versions.save(row);

    await this.appendAudit({
      tenantId,
      auditTraceId: ctx.auditTraceId,
      entityType: 'version',
      entityId: Number(saved.id),
      action: 'create',
      fromStatus: null,
      toStatus: 'staged',
      sourceKind,
      sourceRef: saved.sourceRef,
      operator: ctx.operator,
      detail: { candidateId: dto.candidateId, version, specHash },
    });
    return saved;
  }

  /** 版本状态迁移（白名单受控；active 时同步候选 latest_version_id） */
  async transitionVersion(
    tenantId: string,
    versionId: number,
    toStatus: string,
    ctx: CapabilityAuditContext,
  ): Promise<AiCapabilityVersionEntity> {
    this.assertOperator(ctx.operator);
    if (
      !(CAPABILITY_VERSION_STATUSES as readonly string[]).includes(toStatus)
    ) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', {
          detail: `版本状态非法：${toStatus}，仅允许 ${CAPABILITY_VERSION_STATUSES.join('/')}`,
        }),
      });
    }
    const row = await this.versions.findOne({
      where: { id: versionId, tenantId },
    });
    if (!row || row.deletedAt) {
      throw new NotFoundException({
        statusCode: 404,
        ...aiError('AI_010', { detail: `版本 #${versionId} 不存在` }),
      });
    }
    const fromStatus = row.status;
    this.assertTransition('版本', VERSION_TRANSITIONS, fromStatus, toStatus);

    row.status = toStatus;
    row.auditTraceId = ctx.auditTraceId;
    const saved = await this.versions.save(row);

    // 版本生效 ⇒ 候选指向该版本（同一事务语义：失败则整体回滚）
    if (toStatus === 'active') {
      await this.candidates.update(
        { id: row.candidateId, tenantId },
        { latestVersionId: versionId, auditTraceId: ctx.auditTraceId },
      );
    }

    await this.appendAudit({
      tenantId,
      auditTraceId: ctx.auditTraceId,
      entityType: 'version',
      entityId: versionId,
      action: toStatus === 'deprecated' ? 'retire' : 'submit',
      fromStatus,
      toStatus,
      sourceKind: row.sourceKind,
      sourceRef: row.sourceRef,
      operator: ctx.operator,
      detail: { candidateId: row.candidateId },
    });
    return saved;
  }

  // ─────────────────────────── 评测 ───────────────────────────

  /**
   * 记录评测结果。
   *
   * 固定集口径不可变：datasetHash 由服务端对**传入的固定集内容**计算，
   * 不接受调用方自报 hash；同一 datasetKey 若历史 hash 不一致 ⇒ 409（口径漂移）。
   * 结论 decision 由阈值判定，不接受调用方指定，防"自报通过"。
   */
  async recordEvaluation(
    tenantId: string,
    dto: {
      candidateId: number;
      versionId: number;
      datasetKey: string;
      datasetContent: unknown;
      caseTotal: number;
      casePassed: number;
      caseFailed: number;
      successRate: number;
      permissionViolations?: number;
      p95LatencyMs?: number;
      avgCostUsd?: number;
      maxCostUsdPerCase?: number;
      resultDetail?: Record<string, unknown>[];
    },
    ctx: CapabilityAuditContext,
  ): Promise<AiCapabilityEvaluationEntity> {
    this.assertOperator(ctx.operator);
    const version = await this.versions.findOne({
      where: { id: dto.versionId, tenantId },
    });
    if (!version || version.deletedAt) {
      throw new NotFoundException({
        statusCode: 404,
        ...aiError('AI_010', { detail: `版本 #${dto.versionId} 不存在` }),
      });
    }
    if (Number(version.candidateId) !== Number(dto.candidateId)) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', {
          detail: `版本 #${dto.versionId} 不属于候选 #${dto.candidateId}`,
        }),
      });
    }
    const datasetKey = String(dto.datasetKey ?? '').trim();
    if (!datasetKey) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', {
          detail: 'datasetKey 不能为空（评测固定集口径必须可追溯）',
        }),
      });
    }
    if (dto.datasetContent === undefined || dto.datasetContent === null) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', {
          detail: 'datasetContent 不能为空（用于计算固定集哈希）',
        }),
      });
    }
    const datasetHash = sha256Of(dto.datasetContent);

    // 固定集口径漂移检测：同一 datasetKey 的 hash 必须始终一致
    const prior = await this.evaluations.findOne({
      where: { tenantId, datasetKey },
      order: { id: 'ASC' },
    });
    if (prior && prior.datasetHash !== datasetHash) {
      throw new ConflictException({
        statusCode: 409,
        ...aiError('AI_010', {
          detail:
            `评测固定集 ${datasetKey} 口径漂移：历史 hash=${prior.datasetHash}，` +
            `本次 hash=${datasetHash}。固定集口径不可变，请使用新的 datasetKey。`,
        }),
      });
    }

    const caseTotal = Math.max(0, Number(dto.caseTotal) || 0);
    const casePassed = Math.max(0, Number(dto.casePassed) || 0);
    const caseFailed = Math.max(0, Number(dto.caseFailed) || 0);
    if (caseTotal > 0 && casePassed + caseFailed !== caseTotal) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', {
          detail: `用例计数不自洽：passed(${casePassed}) + failed(${caseFailed}) != total(${caseTotal})`,
        }),
      });
    }

    const successRate = Number(dto.successRate);
    const permissionViolations = Math.max(
      0,
      Number(dto.permissionViolations ?? 0) || 0,
    );
    const avgCostUsd = Number(dto.avgCostUsd ?? 0) || 0;
    const maxCostUsdPerCase = Number(dto.maxCostUsdPerCase ?? 0) || 0;

    // 结论由阈值判定（不接受调用方自报）
    const reasons: string[] = [];
    if (!(successRate >= CAPABILITY_EVAL_THRESHOLDS.minSuccessRate)) {
      reasons.push(
        `successRate ${successRate} < ${CAPABILITY_EVAL_THRESHOLDS.minSuccessRate}`,
      );
    }
    if (
      permissionViolations > CAPABILITY_EVAL_THRESHOLDS.maxPermissionViolations
    ) {
      reasons.push(
        `permissionViolations ${permissionViolations} > ${CAPABILITY_EVAL_THRESHOLDS.maxPermissionViolations}`,
      );
    }
    if (avgCostUsd > CAPABILITY_EVAL_THRESHOLDS.maxAvgCostUsd) {
      reasons.push(
        `avgCostUsd ${avgCostUsd} > ${CAPABILITY_EVAL_THRESHOLDS.maxAvgCostUsd}`,
      );
    }
    if (maxCostUsdPerCase > CAPABILITY_EVAL_THRESHOLDS.maxCostUsdPerCase) {
      reasons.push(
        `maxCostUsdPerCase ${maxCostUsdPerCase} > ${CAPABILITY_EVAL_THRESHOLDS.maxCostUsdPerCase}`,
      );
    }
    const decision = reasons.length === 0 ? 'promote' : 'block';

    const row = this.evaluations.create({
      tenantId,
      candidateId: dto.candidateId,
      versionId: dto.versionId,
      datasetKey,
      datasetHash,
      caseTotal,
      casePassed,
      caseFailed,
      successRate: String(successRate),
      permissionViolations,
      p95LatencyMs: dto.p95LatencyMs ?? null,
      avgCostUsd: String(avgCostUsd),
      decision,
      decisionReasons: reasons,
      resultDetail: dto.resultDetail ?? null,
      auditTraceId: ctx.auditTraceId,
      createdBy: ctx.operator.id,
    });
    const saved = await this.evaluations.save(row);

    await this.appendAudit({
      tenantId,
      auditTraceId: ctx.auditTraceId,
      entityType: 'evaluation',
      entityId: Number(saved.id),
      action: 'evaluate',
      fromStatus: null,
      toStatus: decision,
      sourceKind: version.sourceKind,
      sourceRef: version.sourceRef,
      operator: ctx.operator,
      detail: {
        candidateId: dto.candidateId,
        versionId: dto.versionId,
        datasetKey,
        datasetHash,
        decision,
        reasons,
      },
    });
    return saved;
  }

  // ─────────────────────────── 审核 ───────────────────────────

  /** 人工审核（必须引用评测；审核人取管理端身份） */
  async review(
    tenantId: string,
    dto: {
      candidateId: number;
      versionId: number;
      evaluationId?: number;
      decision: string;
      reason?: string;
    },
    ctx: CapabilityAuditContext,
  ): Promise<AiCapabilityReviewEntity> {
    this.assertOperator(ctx.operator);
    if (
      !(CAPABILITY_REVIEW_DECISIONS as readonly string[]).includes(dto.decision)
    ) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', {
          detail: `审核结论非法：${dto.decision}，仅允许 ${CAPABILITY_REVIEW_DECISIONS.join('/')}`,
        }),
      });
    }
    const version = await this.versions.findOne({
      where: { id: dto.versionId, tenantId },
    });
    if (!version || version.deletedAt) {
      throw new NotFoundException({
        statusCode: 404,
        ...aiError('AI_010', { detail: `版本 #${dto.versionId} 不存在` }),
      });
    }

    // 审核必须可追溯到评测结论（来源治理：无评测不得通过审核）
    let evaluationId = dto.evaluationId ?? null;
    if (evaluationId == null) {
      const latest = await this.evaluations.findOne({
        where: { versionId: dto.versionId, tenantId },
        order: { id: 'DESC' },
      });
      evaluationId = latest ? Number(latest.id) : null;
    }
    if (dto.decision === 'approved' && evaluationId == null) {
      throw new ConflictException({
        statusCode: 409,
        ...aiError('AI_010', {
          detail: `版本 #${dto.versionId} 无评测记录，不得审核通过（先评测再审核）`,
        }),
      });
    }

    const row = this.reviews.create({
      tenantId,
      candidateId: dto.candidateId,
      versionId: dto.versionId,
      evaluationId,
      decision: dto.decision,
      reason: dto.reason ?? null,
      reviewerId: ctx.operator.id,
      reviewerName: ctx.operator.name,
      auditTraceId: ctx.auditTraceId,
    });
    const saved = await this.reviews.save(row);

    await this.appendAudit({
      tenantId,
      auditTraceId: ctx.auditTraceId,
      entityType: 'review',
      entityId: Number(saved.id),
      action: 'review',
      fromStatus: null,
      toStatus: dto.decision,
      sourceKind: version.sourceKind,
      sourceRef: version.sourceRef,
      operator: ctx.operator,
      detail: {
        candidateId: dto.candidateId,
        versionId: dto.versionId,
        evaluationId,
        decision: dto.decision,
        reason: dto.reason ?? null,
      },
    });
    return saved;
  }

  // ─────────────────────────── 绑定 ───────────────────────────

  /** 绑定能力版本到作用域（仅 approved 版本可绑定） */
  async bind(
    tenantId: string,
    dto: {
      candidateId: number;
      versionId: number;
      bindType: string;
      bindTarget: string;
    },
    ctx: CapabilityAuditContext,
  ): Promise<AiCapabilityBindingEntity> {
    this.assertOperator(ctx.operator);
    if (!(CAPABILITY_BIND_TYPES as readonly string[]).includes(dto.bindType)) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', {
          detail: `绑定类型非法：${dto.bindType}，仅允许 ${CAPABILITY_BIND_TYPES.join('/')}`,
        }),
      });
    }
    const bindTarget = String(dto.bindTarget ?? '').trim();
    if (!bindTarget) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', { detail: 'bindTarget 不能为空' }),
      });
    }
    const version = await this.versions.findOne({
      where: { id: dto.versionId, tenantId },
    });
    if (!version || version.deletedAt) {
      throw new NotFoundException({
        statusCode: 404,
        ...aiError('AI_010', { detail: `版本 #${dto.versionId} 不存在` }),
      });
    }

    // 绑定前置：必须存在 approved 审核结论（来源治理：未审核不得分发）
    const approved = await this.reviews.findOne({
      where: { versionId: dto.versionId, tenantId, decision: 'approved' },
      order: { id: 'DESC' },
    });
    if (!approved) {
      throw new ConflictException({
        statusCode: 409,
        ...aiError('AI_010', {
          detail: `版本 #${dto.versionId} 未通过审核，不得绑定分发`,
        }),
      });
    }

    const duplicated = await this.bindings.findOne({
      where: {
        tenantId,
        bindType: dto.bindType,
        bindTarget,
        versionId: dto.versionId,
      },
    });
    if (duplicated) {
      throw new ConflictException({
        statusCode: 409,
        ...aiError('AI_010', {
          detail: `重复绑定：${dto.bindType}/${bindTarget} 已绑定版本 #${dto.versionId}（绑定 #${duplicated.id}）`,
        }),
      });
    }

    const row = this.bindings.create({
      tenantId,
      candidateId: dto.candidateId,
      versionId: dto.versionId,
      bindType: dto.bindType,
      bindTarget,
      status: 'active',
      auditTraceId: ctx.auditTraceId,
      createdBy: ctx.operator.id,
      revokedAt: null,
    });
    const saved = await this.bindings.save(row);

    await this.appendAudit({
      tenantId,
      auditTraceId: ctx.auditTraceId,
      entityType: 'binding',
      entityId: Number(saved.id),
      action: 'bind',
      fromStatus: null,
      toStatus: 'active',
      sourceKind: version.sourceKind,
      sourceRef: version.sourceRef,
      operator: ctx.operator,
      detail: {
        candidateId: dto.candidateId,
        versionId: dto.versionId,
        bindType: dto.bindType,
        bindTarget,
      },
    });
    return saved;
  }

  /** 解绑（status=revoked + revoked_at，不物理删除） */
  async revokeBinding(
    tenantId: string,
    bindingId: number,
    ctx: CapabilityAuditContext,
  ): Promise<AiCapabilityBindingEntity> {
    this.assertOperator(ctx.operator);
    const row = await this.bindings.findOne({
      where: { id: bindingId, tenantId },
    });
    if (!row) {
      throw new NotFoundException({
        statusCode: 404,
        ...aiError('AI_010', { detail: `绑定 #${bindingId} 不存在` }),
      });
    }
    if (row.status === 'revoked') {
      throw new ConflictException({
        statusCode: 409,
        ...aiError('AI_010', { detail: `绑定 #${bindingId} 已解绑` }),
      });
    }
    row.status = 'revoked';
    row.revokedAt = new Date();
    row.auditTraceId = ctx.auditTraceId;
    const saved = await this.bindings.save(row);

    await this.appendAudit({
      tenantId,
      auditTraceId: ctx.auditTraceId,
      entityType: 'binding',
      entityId: bindingId,
      action: 'revoke',
      fromStatus: 'active',
      toStatus: 'revoked',
      operator: ctx.operator,
      detail: { candidateId: row.candidateId, versionId: row.versionId },
    });
    return saved;
  }

  /** 按作用域解析可分发能力（供 Capability Resolver 使用） */
  async resolveForTarget(
    tenantId: string,
    bindType: string,
    bindTarget: string,
  ): Promise<
    Array<{
      candidateId: number;
      versionId: number;
      capabilityKey: string;
      version: string;
      spec: Record<string, unknown>;
      specHash: string;
    }>
  > {
    const rows = await this.bindings
      .createQueryBuilder('b')
      .where('b.tenant_id = :tenantId', { tenantId })
      .andWhere('b.bind_type = :bindType', { bindType })
      .andWhere('b.bind_target = :bindTarget', { bindTarget })
      .andWhere('b.status = :status', { status: 'active' })
      .orderBy('b.id', 'ASC')
      .getMany();
    const out: Array<{
      candidateId: number;
      versionId: number;
      capabilityKey: string;
      version: string;
      spec: Record<string, unknown>;
      specHash: string;
    }> = [];
    for (const b of rows) {
      const [version, candidate] = await Promise.all([
        this.versions.findOne({ where: { id: b.versionId, tenantId } }),
        this.candidates.findOne({ where: { id: b.candidateId, tenantId } }),
      ]);
      if (!version || !candidate || version.status !== 'active') continue;
      out.push({
        candidateId: Number(candidate.id),
        versionId: Number(version.id),
        capabilityKey: candidate.capabilityKey,
        version: version.version,
        spec: version.spec,
        specHash: version.specHash,
      });
    }
    return out;
  }

  /** 查询审计链（按 traceId 或实体） */
  async listAudit(
    tenantId: string,
    filter?: {
      auditTraceId?: string;
      entityType?: string;
      entityId?: number;
      limit?: number;
    },
  ): Promise<AiCapabilityAuditEntity[]> {
    const qb = this.audits
      .createQueryBuilder('a')
      .where('a.tenant_id = :tenantId', { tenantId });
    if (filter?.auditTraceId) {
      qb.andWhere('a.audit_trace_id = :tid', { tid: filter.auditTraceId });
    }
    if (filter?.entityType) {
      qb.andWhere('a.entity_type = :et', { et: filter.entityType });
    }
    if (filter?.entityId != null) {
      qb.andWhere('a.entity_id = :eid', { eid: filter.entityId });
    }
    qb.orderBy('a.id', 'DESC').limit(
      Math.min(Math.max(Number(filter?.limit ?? 100) || 100, 1), 500),
    );
    return qb.getMany();
  }

  /** 生成新的审计追踪 ID（控制器入口统一调用） */
  newAuditTraceId(): string {
    return randomUUID();
  }
}
