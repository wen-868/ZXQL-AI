/**
 * CapabilityResolverService — 能力解析器（AI-AGENT-CAPABILITY-DISTRIBUTION-01）
 *
 * 职责：把五层能力来源合并成一份可审计的运行时能力清单。
 *
 * 层次与优先级（数值越大越优先，按 capabilityKey 覆盖）：
 *   central(0)   平台内置能力目录（常量，随代码发布）
 *   knowledge(5) 知识规则域（knowledge/*.md 覆盖的业务域）
 *   tenant(10)   租户默认绑定（t_ai_capability_binding: tenant_default）
 *   employee(20) 员工绑定（bind_type=employee, bind_target=employeeId）
 *   memory(30)   个人记忆里的能力偏好（enable/disable，最高优先级）
 *
 * 合并规则：
 * - 同 key 高层覆盖低层；被 memory 禁用的 key 保留在 disabled 列表（可审计）
 * - 绑定只有「版本 active 且候选/版本同租户」才进入解析（底层 resolveForTarget 已过滤）
 * - 每次解析（非 dryRun）追加一行 t_ai_capability_resolution 快照：
 *   输入哈希 + 各层计数 + 版本引用 + 合并结果（含禁用与跳过原因）
 *
 * 隔离与 fail-closed：
 * - tenantId 必填；所有查询按 tenantId 强隔离，跨租户绑定/记忆不可见
 * - employeeId 为空时不进入员工层与记忆层（不把租户级数据冒充成个人能力）
 * - 记忆值结构非法 → 记入 skips，不静默忽略、不猜测
 * - 知识域加载失败 → 记入 skips，解析继续（知识是增强层，不阻断）
 *
 * 负责人: 阿洲(AI底座) | 创建日期: 2026-12-01
 */
import { randomUUID } from 'crypto';
import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AiCapabilityResolutionEntity } from '../database/entities/ai-capability-resolution.entity';
import { CapabilityMarketService, sha256Of } from './capability-market.service';
import { PersonalMemoryService } from '../brain/memory/personal-memory.service';
import { KnowledgeRulesService } from '../brain/knowledge-rules.service';

/** 内置能力目录版本（目录变化必须升版本，快照据此可追溯） */
export const RESOLVER_CATALOG_VERSION = 'v1';

/** 能力来源层 */
export type CapabilityLayer =
  'central' | 'knowledge' | 'tenant' | 'employee' | 'memory';

/** 层优先级（越大越优先） */
export const LAYER_PRIORITY: Readonly<Record<CapabilityLayer, number>> =
  Object.freeze({
    central: 0,
    knowledge: 5,
    tenant: 10,
    employee: 20,
    memory: 30,
  });

/** 内置能力目录（平台级、租户无关） */
export const CENTRAL_CAPABILITIES: ReadonlyArray<{
  key: string;
  kind: string;
  payload: Record<string, unknown>;
}> = Object.freeze([
  { key: 'memory.personal', kind: 'memory', payload: { scope: 'personal' } },
  { key: 'knowledge.rules', kind: 'knowledge', payload: { mode: 'inject' } },
  { key: 'audit.ledger', kind: 'audit', payload: { appendOnly: true } },
  {
    key: 'tools.write-guard',
    kind: 'guard',
    payload: { mode: 'fail-closed' },
  },
]);

/** 个人记忆里承载能力偏好的事实键 */
export const MEMORY_CAPABILITY_KEY = 'capability_prefs';

/** 版本引用（来自能力市场绑定） */
export interface CapabilityVersionRef {
  candidateId: number;
  versionId: number;
  version: string;
  specHash: string;
}

/** 解析出的单条能力 */
export interface ResolvedCapability {
  key: string;
  kind: string;
  enabled: boolean;
  source: CapabilityLayer;
  priority: number;
  payload: Record<string, unknown>;
  versionRef?: CapabilityVersionRef;
}

/** 被跳过的来源（保留原因，便于审计） */
export interface ResolutionSkip {
  layer: CapabilityLayer;
  key?: string;
  reason: string;
}

/** 各层来源计数 */
export type LayerCounts = Record<CapabilityLayer, number>;

/** 解析结果 */
export interface CapabilityResolution {
  tenantId: string;
  employeeId: string | null;
  catalogVersion: string;
  auditTraceId: string;
  auditPersisted: boolean;
  resolvedAt: string;
  inputHash: string;
  sourceCounts: LayerCounts;
  capabilities: ResolvedCapability[];
  disabled: ResolvedCapability[];
  versionRefs: CapabilityVersionRef[];
  skips: ResolutionSkip[];
}

/** 解析选项 */
export interface ResolveOptions {
  /** 只解析不落审计快照（调试/预演） */
  dryRun?: boolean;
  /** 覆盖知识域（不传则从 KnowledgeRulesService 读取） */
  knowledgeDomains?: string[];
}

/** 把未知值归一为字符串数组（去空、去重） */
function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== 'string') continue;
    const t = v.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

@Injectable()
export class CapabilityResolverService {
  private readonly logger = new Logger(CapabilityResolverService.name);

  constructor(
    @InjectRepository(AiCapabilityResolutionEntity)
    private readonly resolutions: Repository<AiCapabilityResolutionEntity>,
    private readonly market: CapabilityMarketService,
    private readonly personalMemory: PersonalMemoryService,
    @Optional()
    private readonly knowledge?: KnowledgeRulesService,
  ) {}

  /**
   * 解析运行时能力清单
   *
   * @param tenantId   租户（必填，强隔离）
   * @param employeeId 员工/用户（可选；提供才进入员工层与记忆层）
   */
  async resolve(
    tenantId: string,
    employeeId?: string | null,
    opts: ResolveOptions = {},
  ): Promise<CapabilityResolution> {
    const tenant = typeof tenantId === 'string' ? tenantId.trim() : '';
    if (!tenant) {
      throw new BadRequestException({
        statusCode: 400,
        message: '能力解析失败',
        detail: 'tenantId 必填（能力解析按租户强隔离）',
      });
    }
    const employee =
      typeof employeeId === 'string' && employeeId.trim()
        ? employeeId.trim()
        : null;

    const entries: ResolvedCapability[] = [];
    const skips: ResolutionSkip[] = [];
    const sourceCounts: LayerCounts = {
      central: 0,
      knowledge: 0,
      tenant: 0,
      employee: 0,
      memory: 0,
    };

    // ── 中央层 ──────────────────────────────────────────────
    for (const c of CENTRAL_CAPABILITIES) {
      entries.push({
        key: c.key,
        kind: c.kind,
        enabled: true,
        source: 'central',
        priority: LAYER_PRIORITY.central,
        payload: { ...c.payload },
      });
      sourceCounts.central += 1;
    }

    // ── 知识层 ──────────────────────────────────────────────
    let domains: string[] = [];
    if (opts.knowledgeDomains) {
      domains = toStringList(opts.knowledgeDomains);
    } else if (this.knowledge) {
      try {
        domains = this.knowledge
          .listDomains()
          .map((d) => d.domain)
          .filter(Boolean);
      } catch (err) {
        skips.push({
          layer: 'knowledge',
          reason: `knowledge_unavailable: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    for (const domain of domains) {
      entries.push({
        key: `knowledge.${domain}`,
        kind: 'knowledge',
        enabled: true,
        source: 'knowledge',
        priority: LAYER_PRIORITY.knowledge,
        payload: { domain },
      });
      sourceCounts.knowledge += 1;
    }

    // ── 租户层 ──────────────────────────────────────────────
    const tenantBindings = await this.market.resolveForTarget(
      tenant,
      'tenant_default',
      'tenant',
    );
    for (const b of tenantBindings) {
      entries.push({
        key: b.capabilityKey,
        kind: 'capability',
        enabled: true,
        source: 'tenant',
        priority: LAYER_PRIORITY.tenant,
        payload: { spec: b.spec },
        versionRef: this.toVersionRef(b),
      });
      sourceCounts.tenant += 1;
    }

    // ── 员工层 ──────────────────────────────────────────────
    if (employee) {
      const employeeBindings = await this.market.resolveForTarget(
        tenant,
        'employee',
        employee,
      );
      for (const b of employeeBindings) {
        entries.push({
          key: b.capabilityKey,
          kind: 'capability',
          enabled: true,
          source: 'employee',
          priority: LAYER_PRIORITY.employee,
          payload: { spec: b.spec },
          versionRef: this.toVersionRef(b),
        });
        sourceCounts.employee += 1;
      }
    }

    // ── 记忆层 ──────────────────────────────────────────────
    if (employee) {
      const facts = await this.personalMemory.readFacts(tenant, employee, {
        scope: 'personal',
      });
      const pref = facts.find((f) => f.key === MEMORY_CAPABILITY_KEY);
      if (pref) {
        const value = pref.value;
        const isObject =
          value !== null && typeof value === 'object' && !Array.isArray(value);
        if (!isObject) {
          skips.push({
            layer: 'memory',
            key: MEMORY_CAPABILITY_KEY,
            reason:
              'invalid_memory_value: 期望 { enable?: string[], disable?: string[] }',
          });
        } else {
          const obj = value as { enable?: unknown; disable?: unknown };
          for (const key of toStringList(obj.enable)) {
            entries.push({
              key,
              kind: 'capability',
              enabled: true,
              source: 'memory',
              priority: LAYER_PRIORITY.memory,
              payload: { preference: 'enable' },
            });
            sourceCounts.memory += 1;
          }
          for (const key of toStringList(obj.disable)) {
            entries.push({
              key,
              kind: 'capability',
              enabled: false,
              source: 'memory',
              priority: LAYER_PRIORITY.memory,
              payload: { preference: 'disable' },
            });
            sourceCounts.memory += 1;
          }
        }
      }
    }

    // ── 合并：高层覆盖低层（同层后者覆盖前者，保持输入顺序可预期） ──
    const merged = new Map<string, ResolvedCapability>();
    for (const e of entries) {
      const prev = merged.get(e.key);
      if (!prev || e.priority >= prev.priority) {
        merged.set(e.key, e);
      }
    }
    const all = Array.from(merged.values()).sort((a, b) =>
      a.key.localeCompare(b.key),
    );
    const capabilities = all.filter((c) => c.enabled);
    const disabled = all.filter((c) => !c.enabled);

    const versionRefs: CapabilityVersionRef[] = [];
    for (const c of all) {
      if (!c.versionRef) continue;
      if (!versionRefs.some((v) => v.versionId === c.versionRef!.versionId)) {
        versionRefs.push(c.versionRef);
      }
    }
    versionRefs.sort((a, b) => a.versionId - b.versionId);

    const inputHash = sha256Of({
      tenantId: tenant,
      employeeId: employee,
      catalogVersion: RESOLVER_CATALOG_VERSION,
      knowledgeDomains: domains.slice().sort(),
    });
    const auditTraceId = randomUUID();
    const resolvedAt = new Date().toISOString();

    let auditPersisted = false;
    if (!opts.dryRun) {
      try {
        await this.resolutions.save(
          this.resolutions.create({
            tenantId: tenant,
            employeeId: employee,
            auditTraceId,
            inputHash,
            catalogVersion: RESOLVER_CATALOG_VERSION,
            sourceCounts: { ...sourceCounts },
            versionRefs: versionRefs as unknown as Array<
              Record<string, unknown>
            >,
            merged: {
              capabilities,
              disabled,
              skips,
            } as unknown as Record<string, unknown>,
            capabilityCount: capabilities.length,
            disabledCount: disabled.length,
          }),
        );
        auditPersisted = true;
      } catch (err) {
        // 审计写失败不阻断解析（与能力市场 appendAudit 同口径），但如实标记
        this.logger.error(
          `能力解析审计写入失败：tenant=${tenant} employee=${employee ?? 'null'} err=${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    this.logger.debug(
      `能力解析：tenant=${tenant} employee=${employee ?? 'null'} total=${capabilities.length} disabled=${disabled.length} audit=${auditPersisted}`,
    );

    return {
      tenantId: tenant,
      employeeId: employee,
      catalogVersion: RESOLVER_CATALOG_VERSION,
      auditTraceId,
      auditPersisted,
      resolvedAt,
      inputHash,
      sourceCounts,
      capabilities,
      disabled,
      versionRefs,
      skips,
    };
  }

  /** 查询某租户的解析快照（按员工过滤可选），倒序 */
  async listResolutions(
    tenantId: string,
    opts: { employeeId?: string | null; limit?: number } = {},
  ): Promise<AiCapabilityResolutionEntity[]> {
    const tenant = typeof tenantId === 'string' ? tenantId.trim() : '';
    if (!tenant) {
      throw new BadRequestException({
        statusCode: 400,
        message: '查询失败',
        detail: 'tenantId 必填',
      });
    }
    const where: Record<string, unknown> = { tenantId: tenant };
    if (opts.employeeId) where.employeeId = opts.employeeId;
    return this.resolutions.find({
      where,
      order: { id: 'DESC' },
      take: Math.min(Math.max(Number(opts.limit) || 50, 1), 200),
    });
  }

  /** 市场解析结果 → 版本引用 */
  private toVersionRef(b: {
    candidateId: number;
    versionId: number;
    version: string;
    specHash: string;
  }): CapabilityVersionRef {
    return {
      candidateId: b.candidateId,
      versionId: b.versionId,
      version: b.version,
      specHash: b.specHash,
    };
  }
}
