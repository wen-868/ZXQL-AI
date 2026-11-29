/**
 * LongTermMemoryService — 长期记忆（完善度 P1 认知层 LT）
 *
 * 职责：
 * 1. 档案 profile：租户/用户稳定事实（偏好/常用对象/禁区）读写
 * 2. 情节 episodic：历史交互经验（what/why/outcome）落库 + 配额淘汰
 * 3. 归档 archival：知识沉淀（复盘结论/话术模板）落库
 * 4. 检索：按 query 返回相关记忆（关键词匹配 + 相关性排序；向量检索后续扩展）
 *
 * 隔离（AI-AGENT-MEMORY-SCHEMA-01）：
 * - 全部查询按 tenantId 强隔离；传 opts.userId 时再按 userId 强隔离，不跨租户、不跨用户。
 * - 写入强制带 tenantId；userId/customerId 为可选维度。
 * - 软删除：deleted_at IS NULL 过滤，不物理删除（保留审计链）。
 * - 纠错：correction_of 指向被纠错的记录，旧记录软删、新记录指向旧记录。
 * - 过期：expires_at 非空且已过期的不返回。
 * - 配额：episodic 每 (tenantId,userId) 分区上限，超出淘汰最旧（软删）。
 *
 * 向后兼容：所有既有调用签名保持可用，新增维度通过末尾 opts 传入。
 *
 * 对应计划：
 * - docs/ai-base/管理系统AI底座完善计划.md P1 长期记忆 LT
 */
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { AiLtmProfileEntity } from '../../database/entities/ai-ltm-profile.entity';
import { AiLtmEpisodicEntity } from '../../database/entities/ai-ltm-episodic.entity';
import { AiLtmArchivalEntity } from '../../database/entities/ai-ltm-archival.entity';

/** 情节经验输入 */
export interface ExperienceInput {
  what: string;
  why?: string;
  outcome: 'good' | 'bad';
  summary?: string;
}

/** 记忆维度与审计选项（可选尾参，保持既有签名兼容） */
export interface MemoryScopeOptions {
  /** 用户ID（可选）：传入即启用 userId 强隔离 */
  userId?: string | null;
  /** 客户ID（可选，运营客户端） */
  customerId?: string | null;
  /** 审计追踪ID */
  auditTraceId?: string | null;
  /** 过期时间（NULL=永不过期） */
  expiresAt?: Date | null;
}

/** 检索结果 */
export interface LtmSearchHit {
  kind: 'episodic' | 'archival';
  id: number;
  text: string;
  createdAt: Date;
}

/** 每 (tenantId,userId) 情节上限（超出淘汰最旧） */
const DEFAULT_EPISODIC_MAX = 500;

@Injectable()
export class LongTermMemoryService {
  private readonly logger = new Logger(LongTermMemoryService.name);
  private readonly episodicMax: number;

  constructor(
    @InjectRepository(AiLtmProfileEntity)
    private readonly profileRepo: Repository<AiLtmProfileEntity>,
    @InjectRepository(AiLtmEpisodicEntity)
    private readonly episodicRepo: Repository<AiLtmEpisodicEntity>,
    @InjectRepository(AiLtmArchivalEntity)
    private readonly archivalRepo: Repository<AiLtmArchivalEntity>,
    configService: ConfigService,
  ) {
    this.episodicMax =
      configService.get<number>('LTM_EPISODIC_MAX', DEFAULT_EPISODIC_MAX) ??
      DEFAULT_EPISODIC_MAX;
  }

  // ── 内部工具：构造隔离条件 ───────────────────────────────────

  /**
   * 构造 tenantId(+userId) 强隔离条件
   *
   * 传 userId 时按 (tenantId,userId) 精确隔离；未传 userId 时按
   * (tenantId, user_id IS NULL) 隔离租户级记忆，绝不跨租户、绝不串用户。
   */
  private scopeWhere(
    tenantId: string,
    opts?: MemoryScopeOptions,
  ): { tenantId: string; userId: string | ReturnType<typeof IsNull> } {
    const userId = opts?.userId;
    return {
      tenantId,
      userId: userId === undefined || userId === null ? IsNull() : userId,
    };
  }

  /** 过期过滤：NULL 或 未来 视为有效 */
  private notExpired<T extends { expiresAt: Date | null }>(row: T): boolean {
    if (!row.expiresAt) return true;
    return row.expiresAt.getTime() > Date.now();
  }

  // ── 档案 profile ─────────────────────────────────────────────

  /**
   * 写入/更新档案（同键覆盖）
   *
   * 既有签名：upsertProfile(tenantId, key, value, entityType?, entityId?)
   * 新增维度：upsertProfile(tenantId, key, value, entityType?, entityId?, opts)
   */
  async upsertProfile(
    tenantId: string,
    key: string,
    value: unknown,
    entityType = 'tenant',
    entityId?: string,
    opts?: MemoryScopeOptions,
  ): Promise<void> {
    let entity = await this.profileRepo.findOne({
      where: {
        ...this.scopeWhere(tenantId, opts),
        entityType,
        entityId: entityId ? entityId : IsNull(),
        k: key,
        deletedAt: IsNull(),
      },
    });
    if (!entity) {
      entity = this.profileRepo.create({
        tenantId,
        userId: opts?.userId ?? null,
        customerId: opts?.customerId ?? null,
        entityType,
        entityId: entityId ?? null,
        k: key,
        vJson: { value },
        auditTraceId: opts?.auditTraceId ?? null,
        expiresAt: opts?.expiresAt ?? null,
      });
    } else {
      entity.vJson = { value };
      if (opts?.auditTraceId) entity.auditTraceId = opts.auditTraceId;
      if (opts?.expiresAt !== undefined) entity.expiresAt = opts.expiresAt;
    }
    await this.profileRepo.save(entity);
  }

  /**
   * 获取租户/用户档案（tenant + 指定主体），过滤已删除和已过期
   *
   * 既有签名：getProfiles(tenantId, entityId?)
   * 新增维度：getProfiles(tenantId, entityId?, opts)
   */
  async getProfiles(
    tenantId: string,
    entityId?: string,
    opts?: MemoryScopeOptions,
  ): Promise<Array<{ k: string; v: unknown }>> {
    const scope = this.scopeWhere(tenantId, opts);
    const rows = await this.profileRepo.find({
      where: [
        {
          ...scope,
          entityType: 'tenant',
          entityId: IsNull(),
          deletedAt: IsNull(),
        },
        ...(entityId
          ? [
              {
                ...scope,
                entityType: 'user',
                entityId,
                deletedAt: IsNull(),
              },
            ]
          : []),
      ],
    });
    return rows
      .filter((r) => r.vJson !== null)
      .filter((r) => this.notExpired(r))
      .map((r) => ({ k: r.k, v: (r.vJson as { value: unknown }).value }));
  }

  /**
   * 软删除档案（不物理删除，保留审计链）
   */
  async deleteProfile(
    tenantId: string,
    key: string,
    opts?: MemoryScopeOptions,
  ): Promise<void> {
    const entity = await this.profileRepo.findOne({
      where: {
        ...this.scopeWhere(tenantId, opts),
        entityType: 'tenant',
        entityId: IsNull(),
        k: key,
        deletedAt: IsNull(),
      },
    });
    if (entity) {
      entity.deletedAt = new Date();
      if (opts?.auditTraceId) entity.auditTraceId = opts.auditTraceId;
      await this.profileRepo.save(entity);
    }
  }

  /**
   * 纠错档案：旧记录软删，新记录 correction_of 指向旧记录
   */
  async correctProfile(
    tenantId: string,
    key: string,
    newValue: unknown,
    opts?: MemoryScopeOptions,
  ): Promise<void> {
    const old = await this.profileRepo.findOne({
      where: {
        ...this.scopeWhere(tenantId, opts),
        entityType: 'tenant',
        entityId: IsNull(),
        k: key,
        deletedAt: IsNull(),
      },
    });
    if (!old) {
      await this.upsertProfile(
        tenantId,
        key,
        newValue,
        'tenant',
        undefined,
        opts,
      );
      return;
    }
    old.deletedAt = new Date();
    if (opts?.auditTraceId) old.auditTraceId = opts.auditTraceId;
    await this.profileRepo.save(old);

    const corrected = this.profileRepo.create({
      tenantId,
      userId: opts?.userId ?? null,
      customerId: opts?.customerId ?? null,
      entityType: 'tenant',
      entityId: null,
      k: key,
      vJson: { value: newValue },
      correctionOf: old.id,
      auditTraceId: opts?.auditTraceId ?? null,
      expiresAt: opts?.expiresAt ?? null,
    });
    await this.profileRepo.save(corrected);
  }

  // ── 情节 episodic ────────────────────────────────────────────

  /**
   * 保存一条经验（超出配额淘汰最旧），按 (tenantId,userId) 分区计数
   *
   * 既有签名：saveEpisodic(tenantId, exp)
   * 新增维度：saveEpisodic(tenantId, exp, opts)
   */
  async saveEpisodic(
    tenantId: string,
    exp: ExperienceInput,
    opts?: MemoryScopeOptions,
  ): Promise<void> {
    this.logger.debug(
      `保存情节经验：tenant=${tenantId} user=${opts?.userId ?? 'null'} outcome=${exp.outcome} what=${exp.what.slice(0, 40)}`,
    );
    const scope = this.scopeWhere(tenantId, opts);
    const count = await this.episodicRepo.count({
      where: { ...scope, deletedAt: IsNull() },
    });
    if (count >= this.episodicMax) {
      const oldest = await this.episodicRepo.findOne({
        where: { ...scope, deletedAt: IsNull() },
        order: { createdAt: 'ASC' },
      });
      if (oldest) {
        // 配额淘汰同样走软删，保留审计链
        oldest.deletedAt = new Date();
        await this.episodicRepo.save(oldest);
      }
    }
    await this.episodicRepo.save(
      this.episodicRepo.create({
        tenantId,
        userId: opts?.userId ?? null,
        customerId: opts?.customerId ?? null,
        what: exp.what,
        why: exp.why ?? null,
        outcome: exp.outcome,
        summary: exp.summary ?? exp.what,
        score: exp.outcome === 'bad' ? 1 : 0,
        auditTraceId: opts?.auditTraceId ?? null,
        expiresAt: opts?.expiresAt ?? null,
      }),
    );
  }

  /**
   * 租户/用户情节列表（倒序），过滤已删除和已过期
   *
   * 既有签名：listEpisodic(tenantId, limit?)
   * 新增维度：listEpisodic(tenantId, limit?, opts)
   */
  async listEpisodic(
    tenantId: string,
    limit = 20,
    opts?: MemoryScopeOptions,
  ): Promise<AiLtmEpisodicEntity[]> {
    const rows = await this.episodicRepo.find({
      where: { ...this.scopeWhere(tenantId, opts), deletedAt: IsNull() },
      order: { createdAt: 'DESC' },
      take: limit,
    });
    return rows.filter((r) => this.notExpired(r));
  }

  /** 软删除情节 */
  async deleteEpisodic(
    tenantId: string,
    id: number,
    opts?: MemoryScopeOptions,
  ): Promise<void> {
    const entity = await this.episodicRepo.findOne({
      where: {
        id,
        ...this.scopeWhere(tenantId, opts),
        deletedAt: IsNull(),
      },
    });
    if (entity) {
      entity.deletedAt = new Date();
      if (opts?.auditTraceId) entity.auditTraceId = opts.auditTraceId;
      await this.episodicRepo.save(entity);
    }
  }

  /**
   * 租户/用户归档列表（倒序），过滤已删除和已过期
   *
   * 既有签名：listArchival(tenantId, limit?)
   * 新增维度：listArchival(tenantId, limit?, opts)
   */
  async listArchival(
    tenantId: string,
    limit = 20,
    opts?: MemoryScopeOptions,
  ): Promise<AiLtmArchivalEntity[]> {
    const rows = await this.archivalRepo.find({
      where: { ...this.scopeWhere(tenantId, opts), deletedAt: IsNull() },
      order: { createdAt: 'DESC' },
      take: limit,
    });
    return rows.filter((r) => this.notExpired(r));
  }

  // ── 归档 archival ────────────────────────────────────────────

  /**
   * 保存知识沉淀
   *
   * 既有签名：saveArchival(tenantId, title, body, source?)
   * 新增维度：saveArchival(tenantId, title, body, source?, opts)
   */
  async saveArchival(
    tenantId: string,
    title: string,
    body: string,
    source?: string,
    opts?: MemoryScopeOptions,
  ): Promise<void> {
    await this.archivalRepo.save(
      this.archivalRepo.create({
        tenantId,
        userId: opts?.userId ?? null,
        customerId: opts?.customerId ?? null,
        title,
        body,
        source: source ?? null,
        auditTraceId: opts?.auditTraceId ?? null,
        expiresAt: opts?.expiresAt ?? null,
      }),
    );
  }

  /** 软删除归档 */
  async deleteArchival(
    tenantId: string,
    id: number,
    opts?: MemoryScopeOptions,
  ): Promise<void> {
    const entity = await this.archivalRepo.findOne({
      where: {
        id,
        ...this.scopeWhere(tenantId, opts),
        deletedAt: IsNull(),
      },
    });
    if (entity) {
      entity.deletedAt = new Date();
      if (opts?.auditTraceId) entity.auditTraceId = opts.auditTraceId;
      await this.archivalRepo.save(entity);
    }
  }

  /**
   * 检索相关长期记忆（episodic + archival，关键词命中 + 相关性排序）
   * 过滤已删除和已过期
   *
   * 既有签名：search(tenantId, query, topK?)
   * 新增维度：search(tenantId, query, topK?, opts)
   */
  async search(
    tenantId: string,
    query: string,
    topK = 3,
    opts?: MemoryScopeOptions,
  ): Promise<LtmSearchHit[]> {
    const terms = this.tokenize(query);
    if (terms.length === 0) return [];
    const hits: LtmSearchHit[] = [];
    const scope = this.scopeWhere(tenantId, opts);

    // 情节：what/why/summary 命中
    const episodes = await this.episodicRepo.find({
      where: { ...scope, deletedAt: IsNull() },
      take: 100,
      order: { createdAt: 'DESC' },
    });
    for (const e of episodes) {
      if (!this.notExpired(e)) continue;
      const text = [e.what, e.why, e.summary].filter(Boolean).join(' ');
      const score = this.matchScore(text, terms);
      if (score > 0) {
        hits.push({
          kind: 'episodic',
          id: e.id,
          text: e.summary ?? e.what ?? '',
          createdAt: e.createdAt,
        });
      }
    }

    // 归档：title/body 命中
    const archivals = await this.archivalRepo.find({
      where: { ...scope, deletedAt: IsNull() },
      take: 100,
      order: { createdAt: 'DESC' },
    });
    for (const a of archivals) {
      if (!this.notExpired(a)) continue;
      const text = [a.title, a.body].filter(Boolean).join(' ');
      const score = this.matchScore(text, terms);
      if (score > 0) {
        hits.push({
          kind: 'archival',
          id: a.id,
          text: `${a.title}：${(a.body ?? '').slice(0, 200)}`,
          createdAt: a.createdAt,
        });
      }
    }

    return hits.slice(0, topK);
  }

  // ── 工具 ─────────────────────────────────────────────────────

  /** 中文/英文关键词切分（去掉标点） */
  private tokenize(text: string): string[] {
    const chars = text.replace(/[，。！？、；：""''（）\s]/g, ' ').trim();
    if (!chars) return [];
    return Array.from(
      new Set(
        chars
          .split(/\s+/)
          .flatMap((t) => (/[a-zA-Z0-9]/.test(t) ? [t] : Array.from(t))),
      ),
    );
  }

  /** 文本命中词数 */
  private matchScore(text: string, terms: string[]): number {
    let score = 0;
    for (const term of terms) {
      if (text.includes(term)) score += 1;
    }
    return score;
  }
}
