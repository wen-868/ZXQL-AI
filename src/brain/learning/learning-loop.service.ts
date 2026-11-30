/**
 * LearningLoopService — 学习回路（纠错/采纳/评分/经验回流 + 效果回采）
 *
 * 职责（AI-AGENT-LEARNING-LOOP-01）：
 * 1. 事件回流：纠错（correction）/采纳（adoption）/评分（rating）事件结构化落 t_ai_learning_log，
 *    带去重键，同键不重复回流（幂等）。
 * 2. 经验写入：事件沉淀为可复用的经验记录（t_ai_learning_experience），带来源、置信度、审计链。
 * 3. 效果回采：经验被命中/正向/负向时累加计数并重算效果分，形成可评测的闭环数据链路。
 * 4. 纠错链路：旧经验软删、新经验 correction_of 指向旧经验，审计链完整。
 *
 * 隔离铁律：
 * - 写入必须带 tenantId；读取按 tenantId 强隔离。
 * - 传 userId 时按 (tenantId, userId) 精确隔离；不传 userId 时只取租户级（user_id IS NULL）记录，
 *   绝不跨租户、绝不串用户。
 * - 不物理删除，只软删（deleted_at）。
 *
 * 底层复用 LongTermMemoryService / PersonalMemoryService，不修改二者既有签名。
 *
 * 负责人: 阿洲(AI底座) | 创建日期: 2026-12-01
 */
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { AiLearningLogEntity } from '../../database/entities/ai-learning-log.entity';
import { AiLearningExperienceEntity } from '../../database/entities/ai-learning-experience.entity';
import { PersonalMemoryService } from '../memory/personal-memory.service';

/** 学习事件信号 */
export type LearningSignalType =
  'correction' | 'adoption' | 'rating' | 'experience';

/** 事件回流入参 */
export interface LearningEventInput {
  /** 事件信号类型 */
  signal: LearningSignalType;
  /** 任务/意图名 */
  taskName?: string;
  /** 关联的个人记忆键 */
  memoryKey?: string;
  /** 关联经验ID */
  expId?: number;
  /** 效果方向 */
  effect?: 'positive' | 'negative';
  /** 评分（0-100，rating 信号必填） */
  score?: number;
  /** 备注 */
  note?: string;
  /** 来源引用（会话ID/事件ID） */
  sourceRef?: string;
  /** 去重键（同键不重复回流） */
  dedupKey?: string;
  /** 审计追踪ID */
  auditTraceId?: string;
}

/** 经验写入入参 */
export interface ExperienceWriteInput {
  /** 经验类型 */
  expType: LearningSignalType;
  /** 来源类别 */
  sourceKind: 'personal_memory' | 'episodic' | 'archival' | 'manual';
  /** 来源引用 */
  sourceRef?: string;
  /** 关联个人记忆键 */
  memoryKey?: string;
  /** 经验内容 */
  payload?: Record<string, unknown>;
  /** 置信度 0.00-1.00 */
  confidence?: number;
  /** 审计追踪ID */
  auditTraceId?: string;
  /** 过期时间 */
  expiresAt?: Date | null;
}

/** 效果回采结果 */
export interface EffectReapResult {
  expId: number;
  hitCount: number;
  successCount: number;
  failCount: number;
  effectScore: number | null;
}

/** 效果汇总（可评测口径） */
export interface EffectSummary {
  total: number;
  active: number;
  hitCount: number;
  successCount: number;
  failCount: number;
  avgEffectScore: number | null;
  successRate: number | null;
}

/** 事件回流结果 */
export interface RecordEventResult {
  recorded: boolean;
  deduped: boolean;
  id: number | null;
}

/** 评分合法区间 */
const MIN_SCORE = 0;
const MAX_SCORE = 100;

@Injectable()
export class LearningLoopService {
  private readonly logger = new Logger(LearningLoopService.name);

  constructor(
    @InjectRepository(AiLearningLogEntity)
    private readonly logRepo: Repository<AiLearningLogEntity>,
    @InjectRepository(AiLearningExperienceEntity)
    private readonly expRepo: Repository<AiLearningExperienceEntity>,
    private readonly personalMemory: PersonalMemoryService,
  ) {}

  // ── 内部工具：双维隔离条件 ───────────────────────────────────

  /**
   * 构造 (tenantId, userId) 双维隔离条件
   *
   * 传 userId 时精确匹配该用户；不传时只取租户级记录（user_id IS NULL），
   * 绝不把别的用户记录当租户级返回。
   */
  private scopeWhere(
    tenantId: string,
    userId?: string | null,
  ): { tenantId: string; userId: string | ReturnType<typeof IsNull> } {
    return {
      tenantId,
      userId: userId === undefined || userId === null ? IsNull() : userId,
    };
  }

  /** 过期过滤：NULL 或 未来 视为有效（仅用于带 expires_at 的经验表） */
  private notExpired(row: { expiresAt?: Date | null }): boolean {
    if (!row.expiresAt) return true;
    return row.expiresAt.getTime() > Date.now();
  }

  /** 效果分：正向减负向归一，无样本返回 null */
  private computeEffectScore(
    successCount: number,
    failCount: number,
  ): number | null {
    const total = successCount + failCount;
    if (total <= 0) return null;
    return Number((((successCount - failCount) / total) * 100).toFixed(2));
  }

  // ── 事件回流 ─────────────────────────────────────────────────

  /**
   * 回流一条学习事件（纠错/采纳/评分）
   *
   * 幂等：传 dedupKey 时同 (tenantId, dedupKey) 已存在则不再写入，返回 deduped=true。
   */
  async recordEvent(
    tenantId: string,
    userId: string | null | undefined,
    event: LearningEventInput,
  ): Promise<RecordEventResult> {
    if (!tenantId) throw new Error('recordEvent: tenantId 必填');
    if (!event || !event.signal) {
      throw new Error('recordEvent: signal 必填');
    }
    if (event.signal === 'rating') {
      const s = event.score;
      if (typeof s !== 'number' || Number.isNaN(s)) {
        throw new Error('recordEvent: rating 信号必须提供数值 score');
      }
      if (s < MIN_SCORE || s > MAX_SCORE) {
        throw new Error(
          `recordEvent: score 超出区间 [${MIN_SCORE}, ${MAX_SCORE}]`,
        );
      }
    }

    if (event.dedupKey) {
      const dup = await this.logRepo.findOne({
        where: { tenantId, dedupKey: event.dedupKey },
      });
      if (dup) {
        return { recorded: false, deduped: true, id: dup.id ?? null };
      }
    }

    const note =
      event.note ??
      [
        event.taskName ? `任务「${event.taskName}」` : null,
        event.memoryKey ? `记忆键「${event.memoryKey}」` : null,
      ]
        .filter(Boolean)
        .join(' ');

    const saved = await this.logRepo.save(
      this.logRepo.create({
        tenantId,
        userId: userId ?? null,
        signalType: event.signal,
        expId: event.expId ?? null,
        hintKey: event.memoryKey ?? null,
        effect: event.effect ?? null,
        score: typeof event.score === 'number' ? event.score.toFixed(2) : null,
        note: note ? note.slice(0, 500) : null,
        sourceRef: event.sourceRef ?? null,
        dedupKey: event.dedupKey ?? null,
      }),
    );

    this.logger.debug(
      `学习事件回流：tenant=${tenantId} user=${userId ?? 'null'} signal=${event.signal}`,
    );
    return { recorded: true, deduped: false, id: saved.id ?? null };
  }

  /** 纠错事件：旧事实被纠正 */
  async recordCorrection(
    tenantId: string,
    userId: string | null | undefined,
    input: { memoryKey: string; note?: string; dedupKey?: string },
  ): Promise<RecordEventResult> {
    return this.recordEvent(tenantId, userId, {
      signal: 'correction',
      memoryKey: input.memoryKey,
      note: input.note,
      dedupKey: input.dedupKey,
    });
  }

  /** 采纳事件：经验/建议被采纳 */
  async recordAdoption(
    tenantId: string,
    userId: string | null | undefined,
    input: {
      expId?: number;
      memoryKey?: string;
      note?: string;
      dedupKey?: string;
    },
  ): Promise<RecordEventResult> {
    return this.recordEvent(tenantId, userId, {
      signal: 'adoption',
      expId: input.expId,
      memoryKey: input.memoryKey,
      effect: 'positive',
      note: input.note,
      dedupKey: input.dedupKey,
    });
  }

  /** 评分事件：用户对结果打分 0-100 */
  async recordRating(
    tenantId: string,
    userId: string | null | undefined,
    input: { score: number; expId?: number; note?: string; dedupKey?: string },
  ): Promise<RecordEventResult> {
    return this.recordEvent(tenantId, userId, {
      signal: 'rating',
      score: input.score,
      expId: input.expId,
      note: input.note,
      dedupKey: input.dedupKey,
    });
  }

  /** 按 (tenant, user) 读事件流（倒序），默认过滤已过期 */
  async listEvents(
    tenantId: string,
    userId: string | null | undefined,
    opts: { limit?: number; signal?: LearningSignalType } = {},
  ): Promise<AiLearningLogEntity[]> {
    if (!tenantId) throw new Error('listEvents: tenantId 必填');
    const where: Record<string, unknown> = this.scopeWhere(tenantId, userId);
    if (opts.signal) where.signalType = opts.signal;
    const rows = await this.logRepo.find({
      where,
      order: { appliedAt: 'DESC' },
      take: opts.limit ?? 50,
    });
    // 事件日志表无 expires_at 维度（事件本身即审计事实，不设过期）
    return rows;
  }

  // ── 经验写入 ─────────────────────────────────────────────────

  /**
   * 写入一条经验
   *
   * 同 (tenant, user, sourceKind, sourceRef, expType) 已存在则更新 payload 与置信度，
   * 不重复新增，保证经验回流幂等。
   */
  async writeExperience(
    tenantId: string,
    userId: string | null | undefined,
    input: ExperienceWriteInput,
  ): Promise<number> {
    if (!tenantId) throw new Error('writeExperience: tenantId 必填');
    if (!input || !input.expType || !input.sourceKind) {
      throw new Error('writeExperience: expType 与 sourceKind 必填');
    }

    const scope = this.scopeWhere(tenantId, userId);
    const existing = input.sourceRef
      ? await this.expRepo.findOne({
          where: {
            ...scope,
            sourceKind: input.sourceKind,
            sourceRef: input.sourceRef,
            expType: input.expType,
            deletedAt: IsNull(),
          },
        })
      : null;

    if (existing) {
      existing.payload = input.payload ?? existing.payload;
      if (input.confidence !== undefined) {
        existing.confidence = input.confidence.toFixed(2);
      }
      if (input.memoryKey) existing.memoryKey = input.memoryKey;
      if (input.auditTraceId) existing.auditTraceId = input.auditTraceId;
      if (input.expiresAt !== undefined) existing.expiresAt = input.expiresAt;
      const saved = await this.expRepo.save(existing);
      return saved.id ?? existing.id;
    }

    const created = await this.expRepo.save(
      this.expRepo.create({
        tenantId,
        userId: userId ?? null,
        expType: input.expType,
        sourceKind: input.sourceKind,
        sourceRef: input.sourceRef ?? null,
        memoryKey: input.memoryKey ?? null,
        payload: input.payload ?? null,
        confidence:
          input.confidence === undefined ? null : input.confidence.toFixed(2),
        hitCount: 0,
        successCount: 0,
        failCount: 0,
        effectScore: null,
        status: 'active',
        correctionOf: null,
        auditTraceId: input.auditTraceId ?? null,
        expiresAt: input.expiresAt ?? null,
        deletedAt: null,
      }),
    );
    this.logger.debug(
      `经验写入：tenant=${tenantId} user=${userId ?? 'null'} type=${input.expType} src=${input.sourceKind}`,
    );
    return created.id;
  }

  /**
   * 从个人记忆闭环采纳一条事实为经验
   *
   * 读不到该事实返回 null（不伪造经验）。
   */
  async adoptFromPersonalMemory(
    tenantId: string,
    userId: string | null | undefined,
    memoryKey: string,
    opts: { auditTraceId?: string } = {},
  ): Promise<number | null> {
    if (!tenantId) throw new Error('adoptFromPersonalMemory: tenantId 必填');
    if (!userId) {
      throw new Error(
        'adoptFromPersonalMemory: userId 必填（个人记忆按用户隔离）',
      );
    }
    const fact = await this.personalMemory.readFact(
      tenantId,
      userId,
      memoryKey,
    );
    if (!fact) return null;

    const expId = await this.writeExperience(tenantId, userId, {
      expType: 'adoption',
      sourceKind: 'personal_memory',
      sourceRef: `${userId}:${memoryKey}`,
      memoryKey,
      payload: { key: fact.key, value: fact.value },
      confidence: fact.confidence ?? undefined,
      auditTraceId: opts.auditTraceId,
    });
    await this.recordAdoption(tenantId, userId, {
      expId,
      memoryKey,
      note: `个人记忆「${memoryKey}」被采纳为经验`,
      dedupKey: `adopt:${userId}:${memoryKey}:${expId}`,
    });
    return expId;
  }

  // ── 效果回采 ─────────────────────────────────────────────────

  /**
   * 回采一次效果：命中 / 正向 / 负向
   *
   * 命中累加 hitCount；正向累加 successCount；负向累加 failCount；
   * 每次回采后按 (success-fail)/(success+fail) 重算效果分。
   * 经验不存在或不属于该 (tenant,user) 返回 null。
   */
  async reapEffect(
    tenantId: string,
    userId: string | null | undefined,
    expId: number,
    result: 'hit' | 'success' | 'fail',
    opts: { auditTraceId?: string } = {},
  ): Promise<EffectReapResult | null> {
    if (!tenantId) throw new Error('reapEffect: tenantId 必填');
    if (!expId) throw new Error('reapEffect: expId 必填');

    const exp = await this.expRepo.findOne({
      where: {
        ...this.scopeWhere(tenantId, userId),
        id: expId,
        deletedAt: IsNull(),
      },
    });
    if (!exp) return null;

    if (result === 'hit') exp.hitCount = (exp.hitCount ?? 0) + 1;
    else if (result === 'success')
      exp.successCount = (exp.successCount ?? 0) + 1;
    else exp.failCount = (exp.failCount ?? 0) + 1;

    const score = this.computeEffectScore(exp.successCount, exp.failCount);
    exp.effectScore = score === null ? null : score.toFixed(2);
    if (opts.auditTraceId) exp.auditTraceId = opts.auditTraceId;
    await this.expRepo.save(exp);

    return {
      expId: exp.id,
      hitCount: exp.hitCount,
      successCount: exp.successCount,
      failCount: exp.failCount,
      effectScore: score,
    };
  }

  /** 读有效经验列表（默认只取 active，过滤软删与过期） */
  async listExperience(
    tenantId: string,
    userId: string | null | undefined,
    opts: {
      limit?: number;
      expType?: LearningSignalType;
      status?: string;
    } = {},
  ): Promise<AiLearningExperienceEntity[]> {
    if (!tenantId) throw new Error('listExperience: tenantId 必填');
    const where: Record<string, unknown> = {
      ...this.scopeWhere(tenantId, userId),
      deletedAt: IsNull(),
    };
    where.status = opts.status ?? 'active';
    if (opts.expType) where.expType = opts.expType;
    const rows = await this.expRepo.find({
      where,
      order: { updatedAt: 'DESC' },
      take: opts.limit ?? 50,
    });
    return rows.filter((r) => this.notExpired(r));
  }

  /** 效果汇总（可评测口径）：按 (tenant, user) 统计 */
  async getEffectSummary(
    tenantId: string,
    userId: string | null | undefined,
  ): Promise<EffectSummary> {
    if (!tenantId) throw new Error('getEffectSummary: tenantId 必填');
    const rows = await this.expRepo.find({
      where: { ...this.scopeWhere(tenantId, userId), deletedAt: IsNull() },
    });
    const active = rows.filter(
      (r) => r.status === 'active' && this.notExpired(r),
    );
    const hitCount = active.reduce((s, r) => s + (r.hitCount ?? 0), 0);
    const successCount = active.reduce((s, r) => s + (r.successCount ?? 0), 0);
    const failCount = active.reduce((s, r) => s + (r.failCount ?? 0), 0);
    const scored = active
      .map((r) => (r.effectScore === null ? null : Number(r.effectScore)))
      .filter((v): v is number => v !== null);
    const totalEffect = successCount + failCount;
    return {
      total: rows.length,
      active: active.length,
      hitCount,
      successCount,
      failCount,
      avgEffectScore:
        scored.length === 0
          ? null
          : Number(
              (scored.reduce((a, b) => a + b, 0) / scored.length).toFixed(2),
            ),
      successRate:
        totalEffect === 0
          ? null
          : Number(((successCount / totalEffect) * 100).toFixed(2)),
    };
  }

  // ── 纠错链路 ─────────────────────────────────────────────────

  /**
   * 纠正一条经验：旧经验软删并置 retired，新经验 correction_of 指向旧经验
   *
   * 返回新经验ID；旧经验不存在返回 null。
   */
  async correctExperience(
    tenantId: string,
    userId: string | null | undefined,
    expId: number,
    patch: {
      payload?: Record<string, unknown>;
      confidence?: number;
      auditTraceId?: string;
    } = {},
  ): Promise<number | null> {
    if (!tenantId) throw new Error('correctExperience: tenantId 必填');
    if (!expId) throw new Error('correctExperience: expId 必填');

    const old = await this.expRepo.findOne({
      where: {
        ...this.scopeWhere(tenantId, userId),
        id: expId,
        deletedAt: IsNull(),
      },
    });
    if (!old) return null;

    old.deletedAt = new Date();
    old.status = 'retired';
    if (patch.auditTraceId) old.auditTraceId = patch.auditTraceId;
    await this.expRepo.save(old);

    const created = await this.expRepo.save(
      this.expRepo.create({
        tenantId,
        userId: userId ?? null,
        expType: old.expType,
        sourceKind: old.sourceKind,
        sourceRef: old.sourceRef,
        memoryKey: old.memoryKey,
        payload: patch.payload ?? old.payload,
        confidence:
          patch.confidence === undefined
            ? old.confidence
            : patch.confidence.toFixed(2),
        hitCount: old.hitCount,
        successCount: old.successCount,
        failCount: old.failCount,
        effectScore: old.effectScore,
        status: 'active',
        correctionOf: old.id,
        auditTraceId: patch.auditTraceId ?? null,
        expiresAt: old.expiresAt,
        deletedAt: null,
      }),
    );
    return created.id;
  }
}
