/**
 * CapabilityMarketService 单测（AI-AGENT-CENTRAL-CAPABILITY-MARKET-01）
 *
 * 覆盖卡面 §必做 1/2/3 的服务层语义：
 *  ① 候选创建：来源治理（learning/eval/import 必须带 sourceRef）、重复键 409
 *  ② 版本：spec_hash 稳定（键顺序无关）、同版本号不可覆盖、状态机白名单
 *  ③ 评测：固定集口径不可变（同 datasetKey hash 漂移 ⇒ 409）、结论由阈值判定
 *  ④ 审核：无评测不得 approved；审核人取操作者
 *  ⑤ 绑定：未审核不得绑定、重复绑定 409、解绑不物理删除
 *  ⑥ 审计链：每个写动作落一条 append-only，operator/traceId 非空
 *
 * Repository 用轻量内存桩（只实现被测路径用到的方法），不连库。
 *
 * 负责人: 阿坚 | 创建日期: 2026-12-01
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { IsNull, type Repository } from 'typeorm';
import type { AiCapabilityAuditEntity } from '../database/entities/ai-capability-audit.entity';
import type { AiCapabilityBindingEntity } from '../database/entities/ai-capability-binding.entity';
import type { AiCapabilityCandidateEntity } from '../database/entities/ai-capability-candidate.entity';
import type { AiCapabilityEvaluationEntity } from '../database/entities/ai-capability-evaluation.entity';
import type { AiCapabilityReviewEntity } from '../database/entities/ai-capability-review.entity';
import type { AiCapabilityVersionEntity } from '../database/entities/ai-capability-version.entity';
import {
  CapabilityMarketService,
  sha256Of,
  CAPABILITY_EVAL_THRESHOLDS,
} from './capability-market.service';
import { DEFAULT_THRESHOLDS } from '../../scripts/eval/lib.cjs';

type Row = Record<string, unknown>;

/** 判断条件值是否为 IsNull() 操作符（TypeORM FindOperator） */
function isNullOp(v: unknown): boolean {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as { type?: string }).type === 'isNull'
  );
}

/** 统一的条件匹配（服务层用 IsNull() 表达 deleted_at IS NULL） */
function matchValue(rowVal: unknown, condVal: unknown): boolean {
  if (isNullOp(condVal)) return rowVal == null;
  return rowVal === condVal;
}
/** 内存仓储桩：模拟 TypeORM Repository 的 create/save/find/findOne/update */
class MemoryRepo {
  rows: Row[] = [];
  private seq = 0;

  create(partial: Row): Row {
    return { ...partial };
  }

  save(row: Row): Row {
    if (row.id == null) {
      this.seq += 1;
      row.id = this.seq;
      this.rows.push(row);
      return row;
    }
    const idx = this.rows.findIndex((r) => r.id === row.id);
    if (idx >= 0) this.rows[idx] = row;
    else this.rows.push(row);
    return row;
  }

  findOne(opts: { where: Row; order?: Row }): Row | null {
    const where = opts?.where ?? {};
    const matched = this.rows.filter((r) =>
      Object.entries(where).every(([k, v]) => matchValue(r[k], v)),
    );
    if (opts?.order) {
      const [key, dir] = Object.entries(opts.order)[0] as [string, string];
      matched.sort((a, b) =>
        dir === 'DESC'
          ? Number(b[key]) - Number(a[key])
          : Number(a[key]) - Number(b[key]),
      );
    }
    return matched[0] ?? null;
  }

  find(opts?: { where?: Row; order?: Row }): Row[] {
    const where = opts?.where ?? {};
    return this.rows.filter((r) =>
      Object.entries(where).every(([k, v]) => matchValue(r[k], v)),
    );
  }

  update(criteria: Row, patch: Row): void {
    for (const r of this.rows) {
      const hit = Object.entries(criteria).every(([k, v]) => r[k] === v);
      if (hit) Object.assign(r, patch);
    }
  }

  /** 简化 QueryBuilder（仅实现被测到的链式方法） */
  createQueryBuilder() {
    const rows = this.rows;
    const state: {
      conds: Array<(r: Row) => boolean>;
      orderKey?: string;
      orderDir?: string;
      lim?: number;
    } = {
      conds: [],
    };
    /**
     * 从 `a.audit_trace_id = :tid` 这类 SQL 里取出列名，映射到实体的 camelCase 字段，
     * 再用参数键取值。生产 QueryBuilder 由 TypeORM 解析列名，桩必须同样按列名对齐，
     * 否则参数键（tid/et/eid）会被误当字段名。
     *
     * 支持形如 `((a.entity_type = :t0 AND a.entity_id = :i0) OR (a.entity_type = :t1 AND ...))`
     * 的 OR 分组（候选全链路审计链用它一次取回五类实体）。
     */
    const pushCond = (sql: string, params: Row) => {
      // OR 分组：按 `OR` 切分，每组是一组 AND 条件
      if (/\bOR\b/i.test(sql)) {
        const groups = sql
          .split(/\bOR\b/i)
          .map((g) => g.replace(/^\(+/, '').replace(/\)+$/, '').trim())
          .filter(Boolean);
        const groupMatchers = groups.map((g) => {
          const pairs = [
            ...g.matchAll(/([a-z_][a-z0-9_]*)\s*=\s*:([a-z_][a-z0-9_]*)/gi),
          ];
          const conds = pairs.map(([, col, key]) => {
            const camel = snakeToCamel(col);
            const v = params[key];
            return (r: Row) => r[camel] === v;
          });
          return (r: Row) => conds.every((c) => c(r));
        });
        state.conds.push((r) => groupMatchers.some((m) => m(r)));
        return;
      }
      const m = /\.([a-z_][a-z0-9_]*)\s*(?:=|IS)\s*:?([a-z_][a-z0-9_]*)?/i.exec(
        sql,
      );
      const column = m?.[1];
      if (!column) return;
      const col = snakeToCamel(column);
      const paramKey =
        m?.[2] && params[m[2]] !== undefined ? m[2] : Object.keys(params)[0];
      const v = params[paramKey];
      if (v === null) {
        state.conds.push((r) => r[col] == null);
      } else {
        state.conds.push((r) => r[col] === v);
      }
    };
    const qb = {
      where(sql: string, params: Row) {
        pushCond(sql, params);
        return qb;
      },
      andWhere(sql: string, params: Row) {
        pushCond(sql, params);
        return qb;
      },
      orderBy(key: string, dir: string) {
        state.orderKey = snakeToCamel(key.split('.').pop() ?? key);
        state.orderDir = dir;
        return qb;
      },
      limit(n: number) {
        state.lim = n;
        return qb;
      },
      getMany(): Row[] {
        let out = rows.filter((r) => state.conds.every((c) => c(r)));
        if (state.orderKey) {
          const k = state.orderKey;
          out = out.sort((a, b) =>
            state.orderDir === 'DESC'
              ? Number(b[k]) - Number(a[k])
              : Number(a[k]) - Number(b[k]),
          );
        }
        if (state.lim != null) out = out.slice(0, state.lim);
        return out;
      },
    };
    return qb;
  }
}

function snakeToCamel(s: string): string {
  return s.replace(/_([a-z])/g, (_m, c) => String(c).toUpperCase());
}

const OP = { id: 'admin-1', name: '超管01' };
const CTX = (traceId: string) => ({ auditTraceId: traceId, operator: OP });

function buildService() {
  const candidates = new MemoryRepo();
  const versions = new MemoryRepo();
  const evaluations = new MemoryRepo();
  const reviews = new MemoryRepo();
  const bindings = new MemoryRepo();
  const audits = new MemoryRepo();
  const svc = new CapabilityMarketService(
    candidates as unknown as Repository<AiCapabilityCandidateEntity>,
    versions as unknown as Repository<AiCapabilityVersionEntity>,
    evaluations as unknown as Repository<AiCapabilityEvaluationEntity>,
    reviews as unknown as Repository<AiCapabilityReviewEntity>,
    bindings as unknown as Repository<AiCapabilityBindingEntity>,
    audits as unknown as Repository<AiCapabilityAuditEntity>,
  );
  return { svc, candidates, versions, evaluations, reviews, bindings, audits };
}

describe('CapabilityMarketService（总台能力市场）', () => {
  describe('① 候选创建与来源治理', () => {
    it('manual 来源可不带 sourceRef，创建成功并落审计', async () => {
      const { svc, audits } = buildService();
      const saved = await svc.createCandidate(
        't1',
        {
          capabilityKey: 'sales.order.create',
          displayName: '销售下单',
          sourceKind: 'manual',
        },
        CTX('trace-1'),
      );
      expect(saved.id).toBe(1);
      expect(saved.status).toBe('draft');
      expect(saved.auditTraceId).toBe('trace-1');
      expect(audits.rows).toHaveLength(1);
      expect(audits.rows[0]).toMatchObject({
        entityType: 'candidate',
        action: 'create',
        toStatus: 'draft',
        operatorId: OP.id,
        operatorName: OP.name,
        auditTraceId: 'trace-1',
      });
    });

    it('learning 来源缺 sourceRef ⇒ 400（来源不可追溯不得进市场）', async () => {
      const { svc } = buildService();
      await expect(
        svc.createCandidate(
          't1',
          { capabilityKey: 'k1', displayName: 'K1', sourceKind: 'learning' },
          CTX('trace-x'),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('非法来源类别 ⇒ 400', async () => {
      const { svc } = buildService();
      await expect(
        svc.createCandidate(
          't1',
          { capabilityKey: 'k1', displayName: 'K1', sourceKind: 'hacked' },
          CTX('trace-x'),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('同租户重复 capabilityKey ⇒ 409', async () => {
      const { svc } = buildService();
      await svc.createCandidate(
        't1',
        { capabilityKey: 'dup.key', displayName: 'D', sourceKind: 'manual' },
        CTX('t-a'),
      );
      await expect(
        svc.createCandidate(
          't1',
          { capabilityKey: 'dup.key', displayName: 'D2', sourceKind: 'manual' },
          CTX('t-b'),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('软删（deleted_at 非空）的候选不参与重复判定：IsNull 口径正确', async () => {
      // 真实 MySQL 上裸 null 会被 TypeORM 拒绝（"Null value encountered in property"），
      // 服务层必须用 IsNull()；此处断言该操作符确实生效：
      // 已软删的同名候选不应挡住新建。
      const { svc, candidates } = buildService();
      const first = await svc.createCandidate(
        't1',
        { capabilityKey: 'soft.key', displayName: 'S1', sourceKind: 'manual' },
        CTX('t-s1'),
      );
      // 手工把首条置为已软删（模拟历史软删行）
      const row = candidates.rows.find((r) => r.id === first.id);
      row!.deletedAt = new Date();
      // IsNull() 条件不应匹配已软删行 ⇒ 允许重建
      const second = await svc.createCandidate(
        't1',
        { capabilityKey: 'soft.key', displayName: 'S2', sourceKind: 'manual' },
        CTX('t-s2'),
      );
      expect(second.id).not.toBe(first.id);
      // 直接验证桩与服务层同一口径：IsNull() 对 null 为真、对日期为假
      expect(matchValue(null, IsNull())).toBe(true);
      expect(matchValue(new Date(), IsNull())).toBe(false);
    });

    it('空操作者 ⇒ 400（写动作禁止无操作者）', async () => {
      const { svc } = buildService();
      await expect(
        svc.createCandidate(
          't1',
          { capabilityKey: 'k1', displayName: 'K1', sourceKind: 'manual' },
          { auditTraceId: 't', operator: { id: '', name: '' } },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('② 版本', () => {
    async function seedCandidate(svc: CapabilityMarketService) {
      return svc.createCandidate(
        't1',
        { capabilityKey: 'c.key', displayName: 'C', sourceKind: 'manual' },
        CTX('t-c'),
      );
    }

    it('spec_hash 与键顺序无关（稳定序列化）', () => {
      const a = sha256Of({ b: 2, a: 1, nested: { y: 2, x: 1 } });
      const b = sha256Of({ nested: { x: 1, y: 2 }, a: 1, b: 2 });
      expect(a).toBe(b);
      expect(a).toHaveLength(64);
    });

    it('创建版本落 staged + spec_hash', async () => {
      const { svc } = buildService();
      const cand = await seedCandidate(svc);
      const v = await svc.createVersion(
        't1',
        {
          candidateId: Number(cand.id),
          version: '1.0.0',
          spec: { tools: ['a'] },
        },
        CTX('t-v1'),
      );
      expect(v.status).toBe('staged');
      expect(v.specHash).toBe(sha256Of({ tools: ['a'] }));
      expect(v.auditTraceId).toBe('t-v1');
    });

    it('同候选同版本号不可覆盖 ⇒ 409（版本快照不可变）', async () => {
      const { svc } = buildService();
      const cand = await seedCandidate(svc);
      await svc.createVersion(
        't1',
        {
          candidateId: Number(cand.id),
          version: '1.0.0',
          spec: { tools: ['a'] },
        },
        CTX('t-v1'),
      );
      await expect(
        svc.createVersion(
          't1',
          {
            candidateId: Number(cand.id),
            version: '1.0.0',
            spec: { tools: ['b'] },
          },
          CTX('t-v2'),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('版本状态机：staged→candidate→active 合法，active 回退 staged 非法', async () => {
      const { svc } = buildService();
      const cand = await seedCandidate(svc);
      const v = await svc.createVersion(
        't1',
        { candidateId: Number(cand.id), version: '1.0.0', spec: {} },
        CTX('t-v1'),
      );
      const vid = Number(v.id);
      await svc.transitionVersion('t1', vid, 'candidate', CTX('t-v2'));
      await svc.transitionVersion('t1', vid, 'active', CTX('t-v3'));
      await expect(
        svc.transitionVersion('t1', vid, 'staged', CTX('t-v4')),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('版本 active ⇒ 候选 latest_version_id 指向该版本', async () => {
      const { svc, candidates } = buildService();
      const cand = await seedCandidate(svc);
      const v = await svc.createVersion(
        't1',
        { candidateId: Number(cand.id), version: '1.0.0', spec: {} },
        CTX('t-v1'),
      );
      await svc.transitionVersion('t1', Number(v.id), 'candidate', CTX('t-v2'));
      await svc.transitionVersion('t1', Number(v.id), 'active', CTX('t-v3'));
      const row = candidates.rows.find((r) => r.id === cand.id);
      expect(Number(row!.latestVersionId)).toBe(Number(v.id));
    });
  });

  describe('③ 评测（固定集口径不可变 + 结论由阈值判定）', () => {
    async function seedVersion(svc: CapabilityMarketService) {
      const cand = await svc.createCandidate(
        't1',
        { capabilityKey: 'e.key', displayName: 'E', sourceKind: 'manual' },
        CTX('t-c'),
      );
      const v = await svc.createVersion(
        't1',
        { candidateId: Number(cand.id), version: '1.0.0', spec: {} },
        CTX('t-v'),
      );
      return { candidateId: Number(cand.id), versionId: Number(v.id) };
    }

    const DATASET = [{ id: 'CASE-1' }, { id: 'CASE-2' }];

    it('全部达阈值 ⇒ decision=promote', async () => {
      const { svc } = buildService();
      const { candidateId, versionId } = await seedVersion(svc);
      const ev = await svc.recordEvaluation(
        't1',
        {
          candidateId,
          versionId,
          datasetKey: 'fixed-gold',
          datasetContent: DATASET,
          caseTotal: 2,
          casePassed: 2,
          caseFailed: 0,
          successRate: 1,
          permissionViolations: 0,
          avgCostUsd: 0.001,
          maxCostUsdPerCase: 0.002,
        },
        CTX('t-e1'),
      );
      expect(ev.decision).toBe('promote');
      expect(ev.decisionReasons).toEqual([]);
      expect(ev.datasetHash).toBe(sha256Of(DATASET));
    });

    it('成功率低于阈值 ⇒ decision=block（不接受调用方自报结论）', async () => {
      const { svc } = buildService();
      const { candidateId, versionId } = await seedVersion(svc);
      const ev = await svc.recordEvaluation(
        't1',
        {
          candidateId,
          versionId,
          datasetKey: 'fixed-gold',
          datasetContent: DATASET,
          caseTotal: 2,
          casePassed: 1,
          caseFailed: 1,
          successRate: 0.5,
        },
        CTX('t-e1'),
      );
      expect(ev.decision).toBe('block');
      expect((ev.decisionReasons as string[]).join(';')).toContain(
        'successRate',
      );
    });

    it('越权次数 > 0 ⇒ block（权限违规零容忍）', async () => {
      const { svc } = buildService();
      const { candidateId, versionId } = await seedVersion(svc);
      const ev = await svc.recordEvaluation(
        't1',
        {
          candidateId,
          versionId,
          datasetKey: 'fixed-gold',
          datasetContent: DATASET,
          caseTotal: 2,
          casePassed: 2,
          caseFailed: 0,
          successRate: 1,
          permissionViolations: 1,
        },
        CTX('t-e1'),
      );
      expect(ev.decision).toBe('block');
      expect((ev.decisionReasons as string[]).join(';')).toContain(
        'permissionViolations',
      );
    });

    it('固定集口径漂移（同 datasetKey 不同内容）⇒ 409', async () => {
      const { svc } = buildService();
      const { candidateId, versionId } = await seedVersion(svc);
      await svc.recordEvaluation(
        't1',
        {
          candidateId,
          versionId,
          datasetKey: 'fixed-gold',
          datasetContent: DATASET,
          caseTotal: 2,
          casePassed: 2,
          caseFailed: 0,
          successRate: 1,
        },
        CTX('t-e1'),
      );
      await expect(
        svc.recordEvaluation(
          't1',
          {
            candidateId,
            versionId,
            datasetKey: 'fixed-gold',
            datasetContent: [{ id: 'CASE-1' }],
            caseTotal: 1,
            casePassed: 1,
            caseFailed: 0,
            successRate: 1,
          },
          CTX('t-e2'),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('用例计数不自洽 ⇒ 400', async () => {
      const { svc } = buildService();
      const { candidateId, versionId } = await seedVersion(svc);
      await expect(
        svc.recordEvaluation(
          't1',
          {
            candidateId,
            versionId,
            datasetKey: 'fixed-gold',
            datasetContent: DATASET,
            caseTotal: 3,
            casePassed: 1,
            caseFailed: 1,
            successRate: 0.5,
          },
          CTX('t-e1'),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('版本不属于该候选 ⇒ 400', async () => {
      const { svc } = buildService();
      const { versionId } = await seedVersion(svc);
      await expect(
        svc.recordEvaluation(
          't1',
          {
            candidateId: 999,
            versionId,
            datasetKey: 'fixed-gold',
            datasetContent: DATASET,
            caseTotal: 2,
            casePassed: 2,
            caseFailed: 0,
            successRate: 1,
          },
          CTX('t-e1'),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('④ 审核', () => {
    async function seed(svc: CapabilityMarketService, withEval: boolean) {
      const cand = await svc.createCandidate(
        't1',
        { capabilityKey: 'r.key', displayName: 'R', sourceKind: 'manual' },
        CTX('t-c'),
      );
      const v = await svc.createVersion(
        't1',
        { candidateId: Number(cand.id), version: '1.0.0', spec: {} },
        CTX('t-v'),
      );
      let evaluationId: number | undefined;
      if (withEval) {
        const ev = await svc.recordEvaluation(
          't1',
          {
            candidateId: Number(cand.id),
            versionId: Number(v.id),
            datasetKey: 'fixed-gold',
            datasetContent: [{ id: 'A' }],
            caseTotal: 1,
            casePassed: 1,
            caseFailed: 0,
            successRate: 1,
          },
          CTX('t-e'),
        );
        evaluationId = Number(ev.id);
      }
      return {
        candidateId: Number(cand.id),
        versionId: Number(v.id),
        evaluationId,
      };
    }

    it('无评测记录 ⇒ approved 被拒（先评测再审核）', async () => {
      const { svc } = buildService();
      const { candidateId, versionId } = await seed(svc, false);
      await expect(
        svc.review(
          't1',
          { candidateId, versionId, decision: 'approved' },
          CTX('t-r1'),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('有评测 ⇒ approved 成功，审核人取操作者身份', async () => {
      const { svc } = buildService();
      const { candidateId, versionId, evaluationId } = await seed(svc, true);
      const rv = await svc.review(
        't1',
        {
          candidateId,
          versionId,
          evaluationId,
          decision: 'approved',
          reason: '达标',
        },
        CTX('t-r1'),
      );
      expect(rv.decision).toBe('approved');
      expect(rv.reviewerId).toBe(OP.id);
      expect(rv.reviewerName).toBe(OP.name);
      expect(Number(rv.evaluationId)).toBe(evaluationId);
    });

    it('非法审核结论 ⇒ 400', async () => {
      const { svc } = buildService();
      const { candidateId, versionId } = await seed(svc, true);
      await expect(
        svc.review(
          't1',
          { candidateId, versionId, decision: 'maybe' },
          CTX('t-r1'),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('⑤ 绑定与解析', () => {
    async function seedApproved(svc: CapabilityMarketService) {
      const cand = await svc.createCandidate(
        't1',
        { capabilityKey: 'b.key', displayName: 'B', sourceKind: 'manual' },
        CTX('t-c'),
      );
      const v = await svc.createVersion(
        't1',
        {
          candidateId: Number(cand.id),
          version: '1.0.0',
          spec: { tools: ['x'] },
        },
        CTX('t-v'),
      );
      const ev = await svc.recordEvaluation(
        't1',
        {
          candidateId: Number(cand.id),
          versionId: Number(v.id),
          datasetKey: 'fixed-gold',
          datasetContent: [{ id: 'A' }],
          caseTotal: 1,
          casePassed: 1,
          caseFailed: 0,
          successRate: 1,
        },
        CTX('t-e'),
      );
      await svc.review(
        't1',
        {
          candidateId: Number(cand.id),
          versionId: Number(v.id),
          evaluationId: Number(ev.id),
          decision: 'approved',
        },
        CTX('t-r'),
      );
      await svc.transitionVersion('t1', Number(v.id), 'candidate', CTX('t-v2'));
      await svc.transitionVersion('t1', Number(v.id), 'active', CTX('t-v3'));
      return { candidateId: Number(cand.id), versionId: Number(v.id) };
    }

    it('未审核版本不得绑定 ⇒ 409', async () => {
      const { svc } = buildService();
      const cand = await svc.createCandidate(
        't1',
        { capabilityKey: 'n.key', displayName: 'N', sourceKind: 'manual' },
        CTX('t-c'),
      );
      const v = await svc.createVersion(
        't1',
        { candidateId: Number(cand.id), version: '1.0.0', spec: {} },
        CTX('t-v'),
      );
      await expect(
        svc.bind(
          't1',
          {
            candidateId: Number(cand.id),
            versionId: Number(v.id),
            bindType: 'employee',
            bindTarget: 'E001',
          },
          CTX('t-b'),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('已审核版本可绑定，重复绑定 ⇒ 409', async () => {
      const { svc } = buildService();
      const { candidateId, versionId } = await seedApproved(svc);
      const b = await svc.bind(
        't1',
        { candidateId, versionId, bindType: 'employee', bindTarget: 'E001' },
        CTX('t-b1'),
      );
      expect(b.status).toBe('active');
      await expect(
        svc.bind(
          't1',
          { candidateId, versionId, bindType: 'employee', bindTarget: 'E001' },
          CTX('t-b2'),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('解绑不物理删除（status=revoked + revoked_at），重复解绑 409', async () => {
      const { svc, bindings } = buildService();
      const { candidateId, versionId } = await seedApproved(svc);
      const b = await svc.bind(
        't1',
        { candidateId, versionId, bindType: 'employee', bindTarget: 'E002' },
        CTX('t-b1'),
      );
      const revoked = await svc.revokeBinding('t1', Number(b.id), CTX('t-b2'));
      expect(revoked.status).toBe('revoked');
      expect(revoked.revokedAt).toBeInstanceOf(Date);
      // 行仍在（未物理删除）
      expect(bindings.rows.find((r) => r.id === b.id)).toBeTruthy();
      await expect(
        svc.revokeBinding('t1', Number(b.id), CTX('t-b3')),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('resolveForTarget 只返回 active 版本的可分发能力', async () => {
      const { svc } = buildService();
      const { candidateId, versionId } = await seedApproved(svc);
      await svc.bind(
        't1',
        { candidateId, versionId, bindType: 'employee', bindTarget: 'E003' },
        CTX('t-b1'),
      );
      const resolved = await svc.resolveForTarget('t1', 'employee', 'E003');
      expect(resolved).toHaveLength(1);
      expect(resolved[0]).toMatchObject({
        candidateId,
        versionId,
        capabilityKey: 'b.key',
        version: '1.0.0',
      });
      expect(resolved[0].specHash).toHaveLength(64);
    });

    it('非法绑定类型 ⇒ 400', async () => {
      const { svc } = buildService();
      const { candidateId, versionId } = await seedApproved(svc);
      await expect(
        svc.bind(
          't1',
          { candidateId, versionId, bindType: 'nonsense', bindTarget: 'X' },
          CTX('t-b'),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('⑥ 审计链', () => {
    it('全链路每个写动作都落审计，operator 非空且 traceId 随动作变化', async () => {
      const { svc, audits } = buildService();
      const cand = await svc.createCandidate(
        't1',
        { capabilityKey: 'a.key', displayName: 'A', sourceKind: 'manual' },
        CTX('trace-create'),
      );
      const v = await svc.createVersion(
        't1',
        { candidateId: Number(cand.id), version: '1.0.0', spec: {} },
        CTX('trace-version'),
      );
      const ev = await svc.recordEvaluation(
        't1',
        {
          candidateId: Number(cand.id),
          versionId: Number(v.id),
          datasetKey: 'fixed-gold',
          datasetContent: [{ id: 'A' }],
          caseTotal: 1,
          casePassed: 1,
          caseFailed: 0,
          successRate: 1,
        },
        CTX('trace-eval'),
      );
      await svc.review(
        't1',
        {
          candidateId: Number(cand.id),
          versionId: Number(v.id),
          evaluationId: Number(ev.id),
          decision: 'approved',
        },
        CTX('trace-review'),
      );
      await svc.transitionVersion(
        't1',
        Number(v.id),
        'candidate',
        CTX('trace-v2'),
      );
      await svc.transitionVersion(
        't1',
        Number(v.id),
        'active',
        CTX('trace-v3'),
      );
      const b = await svc.bind(
        't1',
        {
          candidateId: Number(cand.id),
          versionId: Number(v.id),
          bindType: 'employee',
          bindTarget: 'E9',
        },
        CTX('trace-bind'),
      );
      await svc.revokeBinding('t1', Number(b.id), CTX('trace-revoke'));

      // 每个写动作 1 条审计：create 候选 / create 版本 / evaluate / review
      // + version→candidate + version→active + bind + revoke = 8 条
      expect(audits.rows.length).toBe(8);
      for (const a of audits.rows) {
        expect(a.operatorId).toBe(OP.id);
        expect(a.operatorName).toBe(OP.name);
        expect(a.auditTraceId).toBeTruthy();
        expect(a.entityType).toBeTruthy();
        expect(a.action).toBeTruthy();
      }
      const traceIds = audits.rows.map((a) => a.auditTraceId);
      expect(new Set(traceIds).size).toBe(traceIds.length);
      // 五类实体全部出现
      const types = new Set(audits.rows.map((a) => a.entityType));
      expect(types).toEqual(
        new Set(['candidate', 'version', 'evaluation', 'review', 'binding']),
      );
    });

    it('审计写失败不阻断业务（appendAudit 吞掉异常）', async () => {
      const { svc, audits } = buildService();
      audits.save = () => {
        throw new Error('audit table unavailable');
      };
      const saved = await svc.createCandidate(
        't1',
        { capabilityKey: 'safe.key', displayName: 'S', sourceKind: 'manual' },
        CTX('t-safe'),
      );
      // 业务行仍然创建成功
      expect(saved.id).toBe(1);
    });

    it('listAudit 按 traceId 过滤', async () => {
      const { svc } = buildService();
      await svc.createCandidate(
        't1',
        { capabilityKey: 'l1', displayName: 'L1', sourceKind: 'manual' },
        CTX('trace-A'),
      );
      await svc.createCandidate(
        't1',
        { capabilityKey: 'l2', displayName: 'L2', sourceKind: 'manual' },
        CTX('trace-B'),
      );
      const rows = await svc.listAudit('t1', { auditTraceId: 'trace-A' });
      expect(rows).toHaveLength(1);
      expect(rows[0].auditTraceId).toBe('trace-A');
    });

    it('候选详情返回全链路审计链（不只 candidate 自身 traceId 那一条）', async () => {
      // 回归：此前 getCandidateDetail 只按 candidate.auditTraceId 查，
      // 真实库重连后只读到 1 条，丢掉版本/评测/审核/绑定的审计行。
      const { svc } = buildService();
      const cand = await svc.createCandidate(
        't1',
        { capabilityKey: 'trail.key', displayName: 'T', sourceKind: 'manual' },
        CTX('trace-c'),
      );
      const v = await svc.createVersion(
        't1',
        { candidateId: Number(cand.id), version: '1.0.0', spec: {} },
        CTX('trace-v'),
      );
      const ev = await svc.recordEvaluation(
        't1',
        {
          candidateId: Number(cand.id),
          versionId: Number(v.id),
          datasetKey: 'fixed-gold',
          datasetContent: [{ id: 'A' }],
          caseTotal: 1,
          casePassed: 1,
          caseFailed: 0,
          successRate: 1,
        },
        CTX('trace-e'),
      );
      await svc.review(
        't1',
        {
          candidateId: Number(cand.id),
          versionId: Number(v.id),
          evaluationId: Number(ev.id),
          decision: 'approved',
        },
        CTX('trace-r'),
      );
      const b = await svc.bind(
        't1',
        {
          candidateId: Number(cand.id),
          versionId: Number(v.id),
          bindType: 'employee',
          bindTarget: 'E-T',
        },
        CTX('trace-b'),
      );

      const detail = await svc.getCandidateDetail('t1', Number(cand.id));
      // 五类实体的审计行必须都在（candidate/version/evaluation/review/binding）
      const types = new Set(detail.auditTrail.map((a) => a.entityType));
      expect(types).toEqual(
        new Set(['candidate', 'version', 'evaluation', 'review', 'binding']),
      );
      expect(detail.auditTrail.length).toBe(5);
      // 且确实包含绑定那条（最容易被漏掉）
      expect(
        detail.auditTrail.some(
          (a) =>
            a.entityType === 'binding' && Number(a.entityId) === Number(b.id),
        ),
      ).toBe(true);
    });
  });

  describe('阈值常量与评测库同口径', () => {
    it('阈值与 scripts/eval/lib.cjs DEFAULT_THRESHOLDS 一致', () => {
      // 与评测底座保持单一口径，防两套阈值漂移
      expect(CAPABILITY_EVAL_THRESHOLDS.minSuccessRate).toBe(
        DEFAULT_THRESHOLDS.minSuccessRate,
      );
      expect(CAPABILITY_EVAL_THRESHOLDS.maxPermissionViolations).toBe(
        DEFAULT_THRESHOLDS.maxPermissionViolations,
      );
      expect(CAPABILITY_EVAL_THRESHOLDS.maxAvgCostUsd).toBe(
        DEFAULT_THRESHOLDS.maxAvgCostUsd,
      );
      expect(CAPABILITY_EVAL_THRESHOLDS.maxCostUsdPerCase).toBe(
        DEFAULT_THRESHOLDS.maxCostUsdPerCase,
      );
    });
  });
});
