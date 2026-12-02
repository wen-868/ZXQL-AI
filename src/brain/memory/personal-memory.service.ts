/**
 * PersonalMemoryService — 个人记忆读写闭环
 *
 * 职责（AI-AGENT-PERSONAL-MEMORY-01）：
 * 1. 个性化事实抽取：从对话/事件文本中抽取稳定事实（称呼、偏好、常用对象等）
 * 2. 写入：按 (tenantId, userId) 双维隔离落库，带来源引用与置信度
 * 3. 读取：按作用域（personal/tenant/global）分层返回，过滤软删与过期
 * 4. 纠错：旧事实软删 + 新事实 correction_of 指向旧事实，审计链完整
 * 5. 过期：expires_at 到期自动不返回，提供清理入口
 *
 * 隔离铁律：
 * - 写入必须带 tenantId；个人事实必须带 userId（缺 userId 直接拒绝，不降级为租户级）
 * - 读取按 tenantId + userId 精确匹配，绝不跨租户、绝不串用户
 * - 不物理删除，只软删（deleted_at）
 *
 * 底层复用 LongTermMemoryService（profile 表），本服务只做个人记忆语义层，
 * 不修改 LTM 既有签名，避免影响 context-builder / orchestrator 等调用方。
 *
 * 负责人: 阿洲(AI底座) | 创建日期: 2026-12-01
 */
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { AiLtmProfileEntity } from '../../database/entities/ai-ltm-profile.entity';

/** 个人记忆作用域 */
export type MemoryScope = 'personal' | 'tenant' | 'global';

/** 抽取到的一条事实 */
export interface ExtractedFact {
  /** 事实键（如「称呼」「口味偏好」） */
  key: string;
  /** 事实值 */
  value: unknown;
  /** 置信度 0.00-1.00 */
  confidence: number;
  /** 来源引用 */
  sourceRef?: string;
}

/** 写入选项 */
export interface WriteFactOptions {
  /** 作用域，默认 personal */
  scope?: MemoryScope;
  /** 过期时间 */
  expiresAt?: Date | null;
  /** 审计追踪ID */
  auditTraceId?: string | null;
}

/** 读取选项 */
export interface ReadFactsOptions {
  /** 作用域过滤，不传=personal */
  scope?: MemoryScope;
  /** 是否包含已过期事实（默认否） */
  includeExpired?: boolean;
}

/** 抽取规则：键 → 触发词（命中即视为该键的事实候选） */
const EXTRACTION_RULES: Array<{
  key: string;
  patterns: RegExp[];
  confidence: number;
}> = [
  {
    key: '称呼',
    patterns: [
      /我叫([^，。！？\s]{1,20})/,
      /叫我([^，。！？\s]{1,20})/,
      /我是([^，。！？\s]{1,20})/,
    ],
    confidence: 0.9,
  },
  {
    key: '口味偏好',
    patterns: [
      /我(?:喜欢|爱喝|偏好)([^，。！？\s]{1,20})/,
      /(?:不喝|不喜欢)([^，。！？\s]{1,20})/,
    ],
    confidence: 0.7,
  },
  {
    key: '常用对象',
    patterns: [/我(?:常|经常)(?:买|用|订)([^，。！？\s]{1,20})/],
    confidence: 0.75,
  },
  {
    key: '联系方式',
    patterns: [/我的?(?:电话|手机|微信)是([0-9A-Za-z@._-]{5,40})/],
    confidence: 0.85,
  },
];

/** 单用户个人记忆上限 */
const DEFAULT_PERSONAL_MAX = 200;

@Injectable()
export class PersonalMemoryService {
  private readonly logger = new Logger(PersonalMemoryService.name);
  private readonly personalMax = DEFAULT_PERSONAL_MAX;

  constructor(
    @InjectRepository(AiLtmProfileEntity)
    private readonly profileRepo: Repository<AiLtmProfileEntity>,
  ) {}

  // ── 抽取 ─────────────────────────────────────────────────────

  /**
   * 从文本中抽取个性化事实
   *
   * 纯函数式：不落库，便于单测与复用。同一 key 多次命中取置信度最高者。
   */
  extractFacts(text: string, sourceRef?: string): ExtractedFact[] {
    if (typeof text !== 'string' || text.trim() === '') return [];
    const byKey = new Map<string, ExtractedFact>();
    for (const rule of EXTRACTION_RULES) {
      for (const p of rule.patterns) {
        const m = p.exec(text);
        if (m && m[1]) {
          const value = m[1].trim();
          if (!value) continue;
          const prev = byKey.get(rule.key);
          if (!prev || rule.confidence > prev.confidence) {
            byKey.set(rule.key, {
              key: rule.key,
              value,
              confidence: rule.confidence,
              sourceRef,
            });
          }
        }
      }
    }
    return Array.from(byKey.values());
  }

  // ── 写入 ─────────────────────────────────────────────────────

  /**
   * 写入一条个人事实
   *
   * 强制 tenantId + userId；缺 userId 直接抛错，绝不降级为租户级。
   * 同 (tenant,user,key) 已存在则覆盖（保持原记录，更新值）。
   */
  async writeFact(
    tenantId: string,
    userId: string | null | undefined,
    fact: ExtractedFact,
    opts: WriteFactOptions = {},
  ): Promise<void> {
    if (!tenantId) throw new Error('writeFact: tenantId 必填');
    if (!userId)
      throw new Error('writeFact: userId 必填（个人记忆不得写入租户级）');
    if (!fact || !fact.key) throw new Error('writeFact: fact.key 必填');

    const scope: MemoryScope = opts.scope ?? 'personal';

    // 配额：按 (tenant,user,scope=personal) 计数
    const count = await this.profileRepo.count({
      where: {
        tenantId,
        userId,
        scope: 'personal',
        deletedAt: IsNull(),
      },
    });
    if (count >= this.personalMax) {
      const oldest = await this.profileRepo.findOne({
        where: { tenantId, userId, scope: 'personal', deletedAt: IsNull() },
        order: { createdAt: 'ASC' },
      });
      if (oldest) {
        oldest.deletedAt = new Date();
        await this.profileRepo.save(oldest);
      }
    }

    const existing = await this.profileRepo.findOne({
      where: {
        tenantId,
        userId,
        scope,
        k: fact.key,
        entityType: 'user',
        entityId: userId,
        deletedAt: IsNull(),
      },
    });

    if (existing) {
      existing.vJson = { value: fact.value };
      existing.confidence = fact.confidence.toFixed(2);
      existing.sourceRef = fact.sourceRef ?? existing.sourceRef;
      existing.extractedAt = new Date();
      if (opts.expiresAt !== undefined) existing.expiresAt = opts.expiresAt;
      if (opts.auditTraceId) existing.auditTraceId = opts.auditTraceId;
      await this.profileRepo.save(existing);
      return;
    }

    await this.profileRepo.save(
      this.profileRepo.create({
        tenantId,
        userId,
        customerId: null,
        entityType: 'user',
        entityId: userId,
        k: fact.key,
        vJson: { value: fact.value },
        scope,
        confidence: fact.confidence.toFixed(2),
        sourceRef: fact.sourceRef ?? null,
        extractedAt: new Date(),
        expiresAt: opts.expiresAt ?? null,
        auditTraceId: opts.auditTraceId ?? null,
        deletedAt: null,
      }),
    );
    this.logger.debug(
      `个人事实写入：tenant=${tenantId} user=${userId} key=${fact.key} conf=${fact.confidence}`,
    );
  }

  /**
   * 抽取并写入（闭环入口）
   *
   * 返回实际写入的事实条数，便于调用方记录。
   */
  async extractAndWrite(
    tenantId: string,
    userId: string | null | undefined,
    text: string,
    opts: WriteFactOptions & { sourceRef?: string } = {},
  ): Promise<number> {
    const facts = this.extractFacts(text, opts.sourceRef);
    for (const f of facts) {
      await this.writeFact(tenantId, userId, f, opts);
    }
    return facts.length;
  }

  // ── 读取 ─────────────────────────────────────────────────────

  /**
   * 读取个人事实
   *
   * 按 (tenantId, userId, scope) 精确匹配；默认过滤软删与过期。
   */
  async readFacts(
    tenantId: string,
    userId: string | null | undefined,
    opts: ReadFactsOptions = {},
  ): Promise<
    Array<{ key: string; value: unknown; confidence: number | null }>
  > {
    if (!tenantId) throw new Error('readFacts: tenantId 必填');
    if (!userId)
      throw new Error('readFacts: userId 必填（个人记忆不得跨用户读取）');

    const scope: MemoryScope = opts.scope ?? 'personal';
    const rows = await this.profileRepo.find({
      where: {
        tenantId,
        userId,
        scope,
        deletedAt: IsNull(),
      },
      order: { extractedAt: 'DESC' },
    });

    const now = Date.now();
    return rows
      .filter((r) => {
        if (opts.includeExpired) return true;
        if (!r.expiresAt) return true;
        return r.expiresAt.getTime() > now;
      })
      .filter((r) => r.vJson !== null)
      .map((r) => ({
        key: r.k,
        value: (r.vJson as { value: unknown }).value,
        confidence: r.confidence === null ? null : Number(r.confidence),
      }));
  }

  /** 读取单条事实（不存在返回 null） */
  async readFact(
    tenantId: string,
    userId: string | null | undefined,
    key: string,
  ): Promise<{
    key: string;
    value: unknown;
    confidence: number | null;
  } | null> {
    const all = await this.readFacts(tenantId, userId, { scope: 'personal' });
    return all.find((f) => f.key === key) ?? null;
  }

  // ── 纠错 ─────────────────────────────────────────────────────

  /**
   * 纠正一条事实：旧记录软删，新记录 correction_of 指向旧记录
   */
  async correctFact(
    tenantId: string,
    userId: string | null | undefined,
    key: string,
    newValue: unknown,
    opts: WriteFactOptions = {},
  ): Promise<boolean> {
    if (!tenantId) throw new Error('correctFact: tenantId 必填');
    if (!userId) throw new Error('correctFact: userId 必填');

    const old = await this.profileRepo.findOne({
      where: {
        tenantId,
        userId,
        scope: opts.scope ?? 'personal',
        k: key,
        entityType: 'user',
        entityId: userId,
        deletedAt: IsNull(),
      },
    });
    if (!old) return false;

    old.deletedAt = new Date();
    if (opts.auditTraceId) old.auditTraceId = opts.auditTraceId;
    await this.profileRepo.save(old);

    await this.profileRepo.save(
      this.profileRepo.create({
        tenantId,
        userId,
        customerId: null,
        entityType: 'user',
        entityId: userId,
        k: key,
        vJson: { value: newValue },
        scope: opts.scope ?? 'personal',
        confidence: old.confidence,
        sourceRef: old.sourceRef,
        extractedAt: new Date(),
        expiresAt: opts.expiresAt ?? old.expiresAt,
        correctionOf: old.id,
        auditTraceId: opts.auditTraceId ?? null,
        deletedAt: null,
      }),
    );
    return true;
  }

  // ── 删除与过期 ───────────────────────────────────────────────

  /** 软删除一条个人事实 */
  async forgetFact(
    tenantId: string,
    userId: string | null | undefined,
    key: string,
    auditTraceId?: string,
  ): Promise<boolean> {
    if (!tenantId) throw new Error('forgetFact: tenantId 必填');
    if (!userId) throw new Error('forgetFact: userId 必填');

    const row = await this.profileRepo.findOne({
      where: {
        tenantId,
        userId,
        scope: 'personal',
        k: key,
        entityType: 'user',
        entityId: userId,
        deletedAt: IsNull(),
      },
    });
    if (!row) return false;
    row.deletedAt = new Date();
    if (auditTraceId) row.auditTraceId = auditTraceId;
    await this.profileRepo.save(row);
    return true;
  }

  /** 清空某用户的全部个人事实（软删） */
  async forgetAll(
    tenantId: string,
    userId: string | null | undefined,
    auditTraceId?: string,
  ): Promise<number> {
    if (!tenantId) throw new Error('forgetAll: tenantId 必填');
    if (!userId) throw new Error('forgetAll: userId 必填');

    const rows = await this.profileRepo.find({
      where: { tenantId, userId, scope: 'personal', deletedAt: IsNull() },
    });
    const now = new Date();
    for (const r of rows) {
      r.deletedAt = now;
      if (auditTraceId) r.auditTraceId = auditTraceId;
    }
    if (rows.length > 0) await this.profileRepo.save(rows);
    return rows.length;
  }
}
