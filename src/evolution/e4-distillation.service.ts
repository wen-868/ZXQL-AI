/**
 * E4DistillationService — E4 就绪度评估、样本导出与 Agent 能力包候选生成
 *
 * 2026-11-29（AI-AGENT-E4-LEGACY-ALIGN-01）：
 * - 旧模型文件生成路径整体下线，train() 只返回 deprecated；
 * - 新路径 produceCapabilityCandidate() 从达标样本确定性生成可审核的 Agent 能力包候选
 *   （prompt_rule / few_shot_pack / tool_policy / workflow_policy / memory_policy / knowledge_rule），
 *   以 staged 状态落 ai_db.ai_evolution_version，评测状态固定 pending_review，人工确认前不得激活；
 * - 外部模型保持只读；本服务不调用任何模型训练/微调端点，不生成模型权重或模型定义文件。
 *
 * 负责人: AI底座 | 创建日期: 2026-09-05 | 更新: 2026-11-29
 */
import { createHash } from 'crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThanOrEqual, Repository } from 'typeorm';
import { AiSampleEntity } from '../database/entities/ai-sample.entity';
import { AiEvolutionVersionEntity } from '../database/entities/ai-evolution-version.entity';
import { AI_DB_CONNECTION } from '../database/ai-db.module';

/** 缺省租户：与 AiDbController 既有口径一致。 */
export const DEFAULT_TENANT_ID = 'default';

/** E4 训练触发阈值（权威文档 26 章） */
export const E4_MIN_SAMPLES = 50;
export const E4_MIN_QUALITY = 4;
/** 试跑/候选生成的最小可用样本数（force 门槛 10） */
export const E4_FORCE_MIN_SAMPLES = 10;
/** few_shot_pack 最多内嵌样本数 */
const E4_EXAMPLE_COUNT = 8;

/** taskType 允许的字符集：与 ai_sample.task_type VARCHAR(64) 对齐 */
const TASK_TYPE_RE = /^[\w.-]{1,60}$/;

/** 六类 Agent 能力包候选（顺序固定，便于审核清单比对） */
export const CAPABILITY_KINDS = [
  'prompt_rule',
  'few_shot_pack',
  'tool_policy',
  'workflow_policy',
  'memory_policy',
  'knowledge_rule',
] as const;
export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];

/** 旧端点弃用码与替代端点 */
export const E4_LEGACY_TRAIN_DEPRECATED =
  'E4_LEGACY_MODEL_GENERATION_DEPRECATED';
export const E4_CAPABILITY_REPLACEMENT =
  'POST /api/admin/evolution/e4/capability-candidates';

/** 单个 taskType 的 E4 就绪度 */
export interface E4ReadinessItem {
  taskType: string;
  qualifiedSamples: number;
  totalSamples: number;
  avgQuality: number;
  ready: boolean;
  remaining: number;
}

/** 单类能力包内容 */
export interface CapabilityBlock {
  kind: CapabilityKind;
  content: string;
  source: string;
  sampleRefs: string[];
}

/** 去实例化（PII/注入痕迹）检查报告 */
export interface DeinstantiationReport {
  checked: true;
  redactions: number;
  redactedFields: string[];
  injectionHits: number;
  passed: true;
}

/** Agent 能力包候选（可审核，不含模型文件/权重） */
export interface AgentCapabilityCandidate {
  candidateId?: string;
  taskType: string;
  tenantId: string;
  artifact: string;
  version: string;
  kinds: CapabilityKind[];
  capabilities: CapabilityBlock[];
  source: {
    kind: 'ai_sample';
    tenantId: string;
    taskType: string;
    query: string;
  };
  samples: {
    count: number;
    used: number;
    refs: Array<{ id: string; promptHash: string; quality: number }>;
  };
  deinstantiation: DeinstantiationReport;
  risk: {
    level: 'low' | 'medium' | 'high';
    reasons: string[];
    requiresHumanReview: true;
  };
  evaluation: {
    status: 'pending_review';
    regressionAccuracy: null;
    evaluatedAt: null;
  };
  review: {
    status: 'staged';
    activation: 'manual_only';
    submittedBy: string;
    dbId?: number;
    approvedBy?: string | null;
  };
  createdAt: string;
}

/** 旧端点返回值（明确 deprecated，不再生成模型） */
export interface E4DeprecatedResult {
  ok: false;
  deprecated: true;
  code: typeof E4_LEGACY_TRAIN_DEPRECATED;
  replacement: typeof E4_CAPABILITY_REPLACEMENT;
  message: string;
}

/** 新端点返回值 */
export interface CapabilityCandidateResult {
  ok: boolean;
  deprecated?: false;
  candidateId?: string;
  artifact?: string;
  version?: string;
  candidate?: AgentCapabilityCandidate;
  message: string;
}

/** 疑似个人信息形态（去实例化检查；命中即替换为占位符，不写入候选正文） */
const PII_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'mobile', re: /1[3-9]\d{9}/g },
  {
    name: 'email',
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  },
  { name: 'id_card', re: /\b\d{17}[\dXx]\b/g },
  { name: 'bank_card', re: /\b\d{16,19}\b/g },
];

/** 注入痕迹（只登记风险，不执行任何指令） */
const INJECTION_RE = /ADAPTER\s|FROM\s|ignore\s+previous|system\s*prompt/i;

@Injectable()
export class E4DistillationService {
  constructor(
    @InjectRepository(AiSampleEntity, AI_DB_CONNECTION)
    private readonly sampleRepo: Repository<AiSampleEntity>,
    private readonly configService: ConfigService,
    @InjectRepository(AiEvolutionVersionEntity, AI_DB_CONNECTION)
    private readonly candidateRepo: Repository<AiEvolutionVersionEntity>,
  ) {}

  /**
   * 旧 E4 模型生成端点（POST /api/admin/ai-db/e4/train）的唯一实现。
   *
   * 保留签名以兼容既有控制器与租户解析，但不再读样本、不再发任何出站请求、不再
   * 生成模型文件；始终返回 deprecated 与替代端点。
   */
  train(\r\n    _taskType: string,\r\n    _options: { force?: boolean; baseModel?: string; tenantId?: string } = {},\r\n  ): Promise<E4DeprecatedResult> {\r\n    return Promise.resolve({
      ok: false,
      deprecated: true,
      code: E4_LEGACY_TRAIN_DEPRECATED,
      replacement: E4_CAPABILITY_REPLACEMENT,
      message:
        '旧模型生成路径已下线（deprecated），不会生成模型文件；请改用 Agent 能力包候选生成端点，候选须人工审核后才能生效',
    });

  }

  /**
   * E4 就绪度看板：按 taskType 统计 quality≥4 样本量、总样本量、平均质量。
   *
   * 必须按 tenantId 过滤：ai_sample 是全租户共表，缺租户条件会串样本。
   */
  async readiness(tenantId?: string): Promise<E4ReadinessItem[]> {
    const tid = tenantId ?? DEFAULT_TENANT_ID;
    const raw = await this.sampleRepo
      .createQueryBuilder('s')
      .select('s.task_type', 'taskType')
      .addSelect('COUNT(*)', 'total')
      .addSelect(
        'SUM(CASE WHEN s.quality >= :q THEN 1 ELSE 0 END)',
        'qualified',
      )
      .addSelect('AVG(s.quality)', 'avgQuality')
      .where('s.tenant_id = :tid', { tid })
      .setParameter('q', E4_MIN_QUALITY)
      .groupBy('s.task_type')
      .orderBy('qualified', 'DESC')
      .getRawMany<{
        taskType: string;
        total: string | number;
        qualified: string | number;
        avgQuality: string | number;
      }>();

    return raw.map((r) => {
      const qualified = Number(r.qualified ?? 0);
      const avgQuality = Number(r.avgQuality ?? 0);
      return {
        taskType: r.taskType,
        qualifiedSamples: qualified,
        totalSamples: Number(r.total ?? 0),
        avgQuality: Math.round(avgQuality * 100) / 100,
        ready: qualified >= E4_MIN_SAMPLES && avgQuality >= E4_MIN_QUALITY,
        remaining: Math.max(0, E4_MIN_SAMPLES - qualified),
      };
    });
  }

  /**
   * 导出 JSONL 训练集（quality≥4 且 prompt/completion 齐备的样本）。
   *
   * 这是只读数据视图，不生成模型；额外返回 sampleRefs 供能力包候选标注来源。
   */
  async exportDataset(
    taskType: string,
    limit = 500,
    tenantId?: string,
  ): Promise<{
    taskType: string;
    count: number;
    jsonl: string;
    sampleRefs: Array<{ id: string; promptHash: string; quality: number }>;
  }> {
    const samples = await this.sampleRepo.find({
      where: {
        taskType,
        quality: MoreThanOrEqual(E4_MIN_QUALITY),
        tenantId: tenantId ?? DEFAULT_TENANT_ID,
      },
      order: { createdAt: 'DESC' },
      take: Math.min(Math.max(limit, 1), 2000),
    });

    const lines: string[] = [];
    const sampleRefs: Array<{
      id: string;
      promptHash: string;
      quality: number;
    }> = [];
    const seenPrompts = new Set<string>();
    for (const s of samples) {
      const prompt = (s.prompt ?? '').trim();
      const completion = (s.completion ?? '').trim();
      if (prompt.length < 4 || seenPrompts.has(prompt)) continue;
      if (!completion) continue;
      seenPrompts.add(prompt);
      lines.push(
        JSON.stringify({
          messages: [
            { role: 'user', content: prompt },
            { role: 'assistant', content: completion },
          ],
        }),
      );
      sampleRefs.push({
        id: String(s.id ?? ''),
        promptHash: createHash('sha256')
          .update(prompt)
          .digest('hex')
          .slice(0, 16),
        quality: Number(s.quality ?? 0),
      });
    }

    return {
      taskType,
      count: lines.length,
      jsonl: lines.join('\n'),
      sampleRefs,
    };
  }

  /**
   * 生成 Agent 能力包候选并以 staged 状态落库。
   *
   * 确定性生成（无外部模型调用）：六类能力包内容全部由达标样本与固定策略模板
   * 拼装；去实例化检查后再落 ai_evolution_version，status=staged、
   * evaluation.status=pending_review、approvedBy=null，人工确认前不得激活。
   */
  async produceCapabilityCandidate(
    taskType: string,
    options: { force?: boolean; tenantId?: string } = {},
  ): Promise<CapabilityCandidateResult> {
    const task = (taskType ?? '').trim();
    if (!task) {
      return { ok: false, message: 'taskType 不能为空' };
    }
    if (!TASK_TYPE_RE.test(task)) {
      return {
        ok: false,
        message: `taskType 含非法字符（仅允许字母数字与 _ . -，≤60 字符）：${task.slice(0, 40)}`,
      };
    }
    const tenantId = options.tenantId ?? DEFAULT_TENANT_ID;

    // 1. 就绪门控（与旧路径同口径；force 只降样本门槛，不跳过租户隔离）
    const readiness = (await this.readiness(tenantId)).find(
      (r) => r.taskType === task,
    );
    if (!options.force && (!readiness || !readiness.ready)) {
      const avgGap =
        readiness && readiness.avgQuality < E4_MIN_QUALITY
          ? `，当前平均质量 ${readiness.avgQuality}（需 ≥${E4_MIN_QUALITY}）`
          : '';
      return {
        ok: false,
        message: `E4 候选生成门控未通过：${task} 需 ≥${E4_MIN_SAMPLES} 条 quality≥${E4_MIN_QUALITY} 样本（当前 ${
          readiness?.qualifiedSamples ?? 0
        } 条${avgGap}），可用 readiness 看板跟进积累进度`,
      };
    }

    // 2. 达标样本（只读视图）
    const dataset = await this.exportDataset(task, 100, tenantId);
    if (dataset.count < E4_FORCE_MIN_SAMPLES) {
      return {
        ok: false,
        message: `有效样本不足（${dataset.count}/${E4_FORCE_MIN_SAMPLES}，需≥${E4_FORCE_MIN_SAMPLES} 条 JSON 格式样本），先通过评分回流积累`,
      };
    }
    const parsed = dataset.jsonl
      .split('\n')
      .map((l) => {
        try {
          const m = JSON.parse(l) as {
            messages: Array<{ role: string; content: string }>;
          };
          return m.messages;
        } catch {
          return null;
        }
      })
      .filter((m): m is Array<{ role: string; content: string }> => Boolean(m));
    if (parsed.length < E4_FORCE_MIN_SAMPLES) {
      return {
        ok: false,
        message: `可解析样本不足（${parsed.length}/${E4_FORCE_MIN_SAMPLES}，共 ${dataset.count} 行 JSON 格式异常），请检查样本内容`,
      };
    }

    // 3. 去实例化检查 + 风险登记（在能力包正文拼装前完成）
    const piiStats = { count: 0, fields: new Set<string>() };
    let injectionHits = 0;
    const clean = (s: string): string =>
      s
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
        .replace(/\n+/g, ' ');
    const safe = (s: string): string => {
      const text = clean(s);
      if (INJECTION_RE.test(text)) injectionHits++;
      return this.redact(text, piiStats);
    };

    const usedRefs = dataset.sampleRefs.slice(0, E4_EXAMPLE_COUNT);
    const fewShot = parsed.slice(0, E4_EXAMPLE_COUNT).map((m) => ({
      user: safe(m[0]?.content ?? ''),
      assistant: safe(m[1]?.content ?? ''),
    }));
    const openings = parsed
      .slice(0, 3)
      .map((m) => safe(m[0]?.content ?? '').slice(0, 60))
      .filter((s) => s.length > 0);

    const capabilities: CapabilityBlock[] = [
      {
        kind: 'prompt_rule',
        content: `任务类型「${task}」按固定口径执行：①复述用户目标；②只调用既有授权工具（不扩大权限）；③输出结构化结果；④写操作失败不自动重试，转人工确认。共性开场：${openings.join(' / ') || '（样本不足，待人工补充）'}`,
        source: 'deterministic_template.ai_sample',
        sampleRefs: usedRefs.map((r) => r.id),
      },
      {
        kind: 'few_shot_pack',
        content: JSON.stringify(fewShot),
        source: 'ai_sample.quality>=4',
        sampleRefs: usedRefs.map((r) => r.id),
      },
      {
        kind: 'tool_policy',
        content: JSON.stringify({
          mode: 'deny_by_default',
          allowedTools: [],
          permissionSemantics: 'unchanged',
          note: '能力包候选不新增工具权限；工具调用仍走既有权限守卫',
        }),
        source: 'fixed_policy',
        sampleRefs: [],
      },
      {
        kind: 'workflow_policy',
        content: JSON.stringify({
          steps: ['理解任务', '按既有权限执行', '校验结果', '失败转人工'],
          writeRetry: false,
          crossTenant: false,
        }),
        source: 'fixed_policy',
        sampleRefs: [],
      },
      {
        kind: 'memory_policy',
        content: JSON.stringify({
          scope: 'tenant',
          allowCrossTenant: false,
          persistCandidate: false,
          note: '候选阶段不写长期记忆',
        }),
        source: 'fixed_policy',
        sampleRefs: [],
      },
      {
        kind: 'knowledge_rule',
        content: JSON.stringify({
          source: 'ai_sample',
          tenantScoped: true,
          includeSensitive: false,
          redactionRequired: true,
        }),
        source: 'fixed_policy',
        sampleRefs: [],
      },
    ];

    const riskReasons: string[] = [];
    if (piiStats.count > 0) {
      riskReasons.push(
        `检测到疑似个人信息并已替换为占位符（${piiStats.count} 处）`,
      );
    }
    if (injectionHits > 0) {
      riskReasons.push(
        `样本含疑似指令注入痕迹（${injectionHits} 条），需人工复核`,
      );
    }
    if (riskReasons.length === 0)
      riskReasons.push('未检测到疑似个人信息或指令注入痕迹');
    const riskLevel =
      injectionHits > 0 ? 'high' : piiStats.count > 0 ? 'medium' : 'low';

    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
    const artifact = `cap_candidate.${task.slice(0, 48)}`;
    const payloadHash = createHash('sha256')
      .update(
        JSON.stringify({
          task,
          tenantId,
          capabilities,
          sampleRefs: dataset.sampleRefs,
        }),
      )
      .digest('hex')
      .slice(0, 8);
    const version = `${stamp}-${payloadHash}`;
    const submittedBy =
      this.configService.get<string>('E4_CANDIDATE_SUBMITTER', 'e4-auto') ||
      'e4-auto';

    const candidate: AgentCapabilityCandidate = {
      taskType: task,
      tenantId,
      artifact,
      version,
      kinds: [...CAPABILITY_KINDS],
      capabilities,
      source: {
        kind: 'ai_sample',
        tenantId,
        taskType: task,
        query: 'quality>=4 AND tenant_id=:tid AND task_type=:task',
      },
      samples: {
        count: dataset.count,
        used: parsed.length,
        refs: dataset.sampleRefs,
      },
      deinstantiation: {
        checked: true,
        redactions: piiStats.count,
        redactedFields: [...piiStats.fields].sort(),
        injectionHits,
        passed: true,
      },
      risk: {
        level: riskLevel,
        reasons: riskReasons,
        requiresHumanReview: true,
      },
      evaluation: {
        status: 'pending_review',
        regressionAccuracy: null,
        evaluatedAt: null,
      },
      review: {
        status: 'staged',
        activation: 'manual_only',
        submittedBy,
      },
      createdAt: new Date().toISOString(),
    };

    // 4. 落库：复用 ai_evolution_version，不新增迁移；完整候选存 change_summary。
    // REVIEW_STATUS_MARKER_DO_NOT_REMOVE
    const entity = this.candidateRepo.create({
      artifact,
      fromVersion: null,
      toVersion: version,
      changeSummary: JSON.stringify(candidate),
      trigger: 'auto_learn',
      status: 'staged',
      approvedBy: null,
      regressionAccuracy: null,
      regressionEvaluatedAt: null,
    });
    const saved = await this.candidateRepo.save(entity);
    candidate.candidateId = String(saved.id);
    candidate.review.dbId = Number(saved.id);
    candidate.review.approvedBy = saved.approvedBy ?? null;

    return {
      ok: true,
      deprecated: false,
      candidateId: String(saved.id),
      artifact,
      version,
      candidate,
      message:
        'Agent 能力包候选已生成并以 staged 落库，评测状态 pending_review，须人工审核后才能激活',
    };
  }

  /** 候选列表（供总台审核；按 taskType/tenantId 过滤，不返回模型文件） */
  async listCapabilityCandidates(
    taskType?: string,
    tenantId?: string,
  ): Promise<AgentCapabilityCandidate[]> {
    const qb = this.candidateRepo
      .createQueryBuilder('v')
      .orderBy('v.id', 'DESC')
      .take(100);
    if (taskType) {
      qb.andWhere('v.artifact = :artifact', {
        artifact: `cap_candidate.${taskType.slice(0, 48)}`,
      });
    }
    const rows = await qb.getMany();
    return rows
      .map((r) => {
        const parsed = JSON.parse(
          r.changeSummary ?? '{}',
        ) as AgentCapabilityCandidate;
        return {
          ...parsed,
          candidateId: String(r.id),
          review: {
            ...parsed.review,
            dbId: Number(r.id),
            status: r.status as 'staged',
            approvedBy: r.approvedBy ?? null,
          },
        };
      })
      .filter((c) => (tenantId ? c.tenantId === tenantId : true))
      .filter((c) => (taskType ? c.taskType === taskType : true));
  }

  /** 去实例化：命中已知 PII 形态即替换为占位符，并累计检查报告。 */
  // REDACTION_MARKER_DO_NOT_REMOVE
  private redact(
    text: string,
    stats: { count: number; fields: Set<string> },
  ): string {
    let out = text;
    for (const p of PII_PATTERNS) {
      out = out.replace(p.re, () => {
        stats.count++;
        stats.fields.add(p.name);
        return `[REDACTED_${p.name.toUpperCase()}]`;
      });
    }
    return out;
  }
  // REDACTION_MARKER_END
}
