/**
 * LearningLoopService 单元测试
 *
 * 覆盖：纠错/采纳/评分事件回流（含去重、评分区间）、经验写入与幂等、
 *       效果回采与效果分、纠错链路、租户+userId 双维隔离反测、过期与软删过滤。
 */
import { Repository, type ObjectLiteral } from 'typeorm';
import { AiLearningLogEntity } from '../../database/entities/ai-learning-log.entity';
import { AiLearningExperienceEntity } from '../../database/entities/ai-learning-experience.entity';
import { PersonalMemoryService } from '../memory/personal-memory.service';
import { LearningLoopService } from './learning-loop.service';

/** 判断是否为 TypeORM 的 IS NULL 操作符 */
function isNullOp(v: unknown): boolean {
  return (
    !!v && typeof v === 'object' && (v as { type?: string }).type === 'isNull'
  );
}

/** 按 where 条件过滤行（支持等值与 IS NULL） */
function matches(row: Record<string, unknown>, where: Record<string, unknown>) {
  for (const [k, v] of Object.entries(where)) {
    if (isNullOp(v)) {
      if (row[k] !== null && row[k] !== undefined) return false;
    } else if (row[k] !== v) {
      return false;
    }
  }
  return true;
}

/** 内存仓库：真实按 where 过滤，用于隔离反测 */
function makeMemoryRepo<T extends ObjectLiteral>(initial: T[] = []) {
  const rows: T[] = [...initial];
  let seq = initial.length;
  const repo = {
    _rows: () => rows,
    findOne: jest.fn((arg: { where: Record<string, unknown> }) => {
      const hit = rows.find((r) => matches(r as never, arg.where));
      return Promise.resolve(hit ?? null);
    }),
    find: jest.fn((arg: { where: Record<string, unknown>; take?: number }) => {
      const list = rows.filter((r) => matches(r as never, arg.where));
      return Promise.resolve(arg.take ? list.slice(0, arg.take) : list);
    }),
    count: jest.fn((arg: { where: Record<string, unknown> }) =>
      Promise.resolve(
        rows.filter((r) => matches(r as never, arg.where)).length,
      ),
    ),
    create: jest.fn((e: Partial<T>) => e as T),
    save: jest.fn((e: T) => {
      const row = e as unknown as { id?: number };
      if (row.id === undefined || row.id === null) {
        seq += 1;
        row.id = seq;
        rows.push(e);
      } else {
        const i = rows.findIndex(
          (r) => (r as unknown as { id?: number }).id === row.id,
        );
        if (i >= 0) rows[i] = e;
        else rows.push(e);
      }
      return Promise.resolve(e);
    }),
    delete: jest.fn().mockResolvedValue(undefined),
    remove: jest.fn((e: T) => Promise.resolve(e)),
  };
  return repo as unknown as jest.Mocked<Repository<T>> & { _rows: () => T[] };
}

function makeService(
  logRepo?: jest.Mocked<Repository<AiLearningLogEntity>>,
  expRepo?: jest.Mocked<Repository<AiLearningExperienceEntity>>,
  personal?: Partial<PersonalMemoryService>,
) {
  return new LearningLoopService(
    logRepo ?? makeMemoryRepo<AiLearningLogEntity>(),
    expRepo ?? makeMemoryRepo<AiLearningExperienceEntity>(),
    (personal ?? {}) as PersonalMemoryService,
  );
}

describe('LearningLoopService', () => {
  // ── 事件回流 ───────────────────────────────────────────────

  it('recordCorrection 落库带 tenant/user/signal', async () => {
    const logRepo = makeMemoryRepo<AiLearningLogEntity>();
    const svc = makeService(logRepo);
    const r = await svc.recordCorrection('t1', 'u1', { memoryKey: '称呼' });
    expect(r.recorded).toBe(true);
    expect(r.deduped).toBe(false);
    const row = logRepo._rows()[0] as unknown as Record<string, unknown>;
    expect(row.tenantId).toBe('t1');
    expect(row.userId).toBe('u1');
    expect(row.signalType).toBe('correction');
    expect(row.hintKey).toBe('称呼');
  });

  it('recordAdoption 记录正向效果', async () => {
    const logRepo = makeMemoryRepo<AiLearningLogEntity>();
    const svc = makeService(logRepo);
    await svc.recordAdoption('t1', 'u1', { expId: 9, note: '采纳' });
    const row = logRepo._rows()[0] as unknown as Record<string, unknown>;
    expect(row.signalType).toBe('adoption');
    expect(row.effect).toBe('positive');
    expect(row.expId).toBe(9);
  });

  it('recordRating 落评分（两位小数）', async () => {
    const logRepo = makeMemoryRepo<AiLearningLogEntity>();
    const svc = makeService(logRepo);
    await svc.recordRating('t1', 'u1', { score: 88.5 });
    const row = logRepo._rows()[0] as unknown as Record<string, unknown>;
    expect(row.signalType).toBe('rating');
    expect(row.score).toBe('88.50');
  });

  it('recordRating 缺 score 直接拒绝', async () => {
    const svc = makeService();
    await expect(
      svc.recordRating('t1', 'u1', { score: undefined as unknown as number }),
    ).rejects.toThrow(/必须提供数值 score/);
  });

  it('recordRating 超区间拒绝（0-100）', async () => {
    const logRepo = makeMemoryRepo<AiLearningLogEntity>();
    const svc = makeService(logRepo);
    await expect(svc.recordRating('t1', 'u1', { score: 101 })).rejects.toThrow(
      /超出区间/,
    );
    await expect(svc.recordRating('t1', 'u1', { score: -1 })).rejects.toThrow(
      /超出区间/,
    );
    expect(logRepo._rows().length).toBe(0);
  });

  it('recordEvent 缺 tenantId 直接拒绝', async () => {
    const svc = makeService();
    await expect(
      svc.recordEvent('', 'u1', { signal: 'adoption' }),
    ).rejects.toThrow(/tenantId 必填/);
  });

  it('recordEvent 同 dedupKey 幂等不重复回流', async () => {
    const logRepo = makeMemoryRepo<AiLearningLogEntity>();
    const svc = makeService(logRepo);
    const a = await svc.recordCorrection('t1', 'u1', {
      memoryKey: '称呼',
      dedupKey: 'evt-1',
    });
    const b = await svc.recordCorrection('t1', 'u1', {
      memoryKey: '称呼',
      dedupKey: 'evt-1',
    });
    expect(a.recorded).toBe(true);
    expect(b.recorded).toBe(false);
    expect(b.deduped).toBe(true);
    expect(logRepo._rows().length).toBe(1);
  });

  it('recordEvent 不同租户同 dedupKey 互不干扰', async () => {
    const logRepo = makeMemoryRepo<AiLearningLogEntity>();
    const svc = makeService(logRepo);
    await svc.recordCorrection('tA', 'u1', {
      memoryKey: 'k',
      dedupKey: 'same',
    });
    const b = await svc.recordCorrection('tB', 'u1', {
      memoryKey: 'k',
      dedupKey: 'same',
    });
    expect(b.recorded).toBe(true);
    expect(logRepo._rows().length).toBe(2);
  });

  it('listEvents 只返回本租户本用户事件（隔离反测）', async () => {
    const logRepo = makeMemoryRepo<AiLearningLogEntity>([
      { id: 1, tenantId: 'tA', userId: 'u1', signalType: 'adoption' },
      { id: 2, tenantId: 'tA', userId: 'u2', signalType: 'adoption' },
      { id: 3, tenantId: 'tB', userId: 'u1', signalType: 'adoption' },
    ] as unknown as AiLearningLogEntity[]);
    const svc = makeService(logRepo);
    const rows = await svc.listEvents('tA', 'u1');
    expect(rows.map((r) => r.id)).toEqual([1]);
  });

  it('listEvents 不传 userId 只取租户级（user_id IS NULL）', async () => {
    const logRepo = makeMemoryRepo<AiLearningLogEntity>([
      { id: 1, tenantId: 'tA', userId: null, signalType: 'adoption' },
      { id: 2, tenantId: 'tA', userId: 'u1', signalType: 'adoption' },
    ] as unknown as AiLearningLogEntity[]);
    const svc = makeService(logRepo);
    const rows = await svc.listEvents('tA', undefined);
    expect(rows.map((r) => r.id)).toEqual([1]);
  });

  // ── 经验写入 ───────────────────────────────────────────────

  it('writeExperience 新经验写入带隔离维度与初始计数', async () => {
    const expRepo = makeMemoryRepo<AiLearningExperienceEntity>();
    const svc = makeService(undefined, expRepo);
    const id = await svc.writeExperience('t1', 'u1', {
      expType: 'experience',
      sourceKind: 'manual',
      sourceRef: 'exp-src-1',
      payload: { note: '先查库存再下单' },
      confidence: 0.8,
    });
    expect(id).toBeGreaterThan(0);
    const row = expRepo._rows()[0] as unknown as Record<string, unknown>;
    expect(row.tenantId).toBe('t1');
    expect(row.userId).toBe('u1');
    expect(row.confidence).toBe('0.80');
    expect(row.hitCount).toBe(0);
    expect(row.successCount).toBe(0);
    expect(row.status).toBe('active');
  });

  it('writeExperience 同来源幂等更新不重复新增', async () => {
    const expRepo = makeMemoryRepo<AiLearningExperienceEntity>();
    const svc = makeService(undefined, expRepo);
    const id1 = await svc.writeExperience('t1', 'u1', {
      expType: 'experience',
      sourceKind: 'manual',
      sourceRef: 'same-src',
      payload: { v: 1 },
    });
    const id2 = await svc.writeExperience('t1', 'u1', {
      expType: 'experience',
      sourceKind: 'manual',
      sourceRef: 'same-src',
      payload: { v: 2 },
    });
    expect(id2).toBe(id1);
    expect(expRepo._rows().length).toBe(1);
  });

  it('writeExperience 缺 tenantId 拒绝', async () => {
    const svc = makeService();
    await expect(
      svc.writeExperience('', 'u1', {
        expType: 'experience',
        sourceKind: 'manual',
      }),
    ).rejects.toThrow(/tenantId 必填/);
  });

  it('adoptFromPersonalMemory 读不到事实返回 null（不伪造经验）', async () => {
    const expRepo = makeMemoryRepo<AiLearningExperienceEntity>();
    const personal = { readFact: jest.fn().mockResolvedValue(null) };
    const svc = makeService(undefined, expRepo, personal);
    const id = await svc.adoptFromPersonalMemory('t1', 'u1', '称呼');
    expect(id).toBeNull();
    expect(expRepo._rows().length).toBe(0);
  });

  it('adoptFromPersonalMemory 缺 userId 拒绝', async () => {
    const svc = makeService();
    await expect(
      svc.adoptFromPersonalMemory('t1', null, '称呼'),
    ).rejects.toThrow(/userId 必填/);
  });

  it('adoptFromPersonalMemory 采纳个人事实为经验并回流采纳事件', async () => {
    const expRepo = makeMemoryRepo<AiLearningExperienceEntity>();
    const logRepo = makeMemoryRepo<AiLearningLogEntity>();
    const personal = {
      readFact: jest
        .fn()
        .mockResolvedValue({ key: '口味偏好', value: '酱香', confidence: 0.7 }),
    };
    const svc = makeService(logRepo, expRepo, personal);
    const id = await svc.adoptFromPersonalMemory('t1', 'u1', '口味偏好');
    expect(id).toBeGreaterThan(0);
    const exp = expRepo._rows()[0] as unknown as Record<string, unknown>;
    expect(exp.sourceKind).toBe('personal_memory');
    expect(exp.expType).toBe('adoption');
    expect(exp.memoryKey).toBe('口味偏好');
    expect(exp.confidence).toBe('0.70');
    const log = logRepo._rows()[0] as unknown as Record<string, unknown>;
    expect(log.signalType).toBe('adoption');
  });

  // ── 效果回采 ───────────────────────────────────────────────

  it('reapEffect 累加命中/正向/负向并重算效果分', async () => {
    const expRepo = makeMemoryRepo<AiLearningExperienceEntity>();
    const svc = makeService(undefined, expRepo);
    const id = await svc.writeExperience('t1', 'u1', {
      expType: 'experience',
      sourceKind: 'manual',
      sourceRef: 'r1',
    });
    await svc.reapEffect('t1', 'u1', id, 'hit');
    await svc.reapEffect('t1', 'u1', id, 'success');
    await svc.reapEffect('t1', 'u1', id, 'success');
    const last = await svc.reapEffect('t1', 'u1', id, 'fail');
    expect(last).not.toBeNull();
    expect(last!.hitCount).toBe(1);
    expect(last!.successCount).toBe(2);
    expect(last!.failCount).toBe(1);
    expect(last!.effectScore).toBe(33.33);
  });

  it('reapEffect 跨用户回采返回 null（隔离反测）', async () => {
    const expRepo = makeMemoryRepo<AiLearningExperienceEntity>();
    const svc = makeService(undefined, expRepo);
    const id = await svc.writeExperience('t1', 'u1', {
      expType: 'experience',
      sourceKind: 'manual',
      sourceRef: 'r2',
    });
    const r = await svc.reapEffect('t1', 'u2', id, 'hit');
    expect(r).toBeNull();
    const row = expRepo._rows()[0] as unknown as Record<string, unknown>;
    expect(row.hitCount).toBe(0);
  });

  it('reapEffect 跨租户回采返回 null（隔离反测）', async () => {
    const expRepo = makeMemoryRepo<AiLearningExperienceEntity>();
    const svc = makeService(undefined, expRepo);
    const id = await svc.writeExperience('tA', 'u1', {
      expType: 'experience',
      sourceKind: 'manual',
      sourceRef: 'r3',
    });
    const r = await svc.reapEffect('tB', 'u1', id, 'success');
    expect(r).toBeNull();
  });

  it('getEffectSummary 汇总口径（含成功率）', async () => {
    const expRepo = makeMemoryRepo<AiLearningExperienceEntity>([
      {
        id: 1,
        tenantId: 't1',
        userId: 'u1',
        status: 'active',
        hitCount: 3,
        successCount: 2,
        failCount: 1,
        effectScore: '33.33',
        expiresAt: null,
      },
      {
        id: 2,
        tenantId: 't1',
        userId: 'u1',
        status: 'active',
        hitCount: 1,
        successCount: 1,
        failCount: 0,
        effectScore: '100.00',
        expiresAt: null,
      },
      {
        id: 3,
        tenantId: 't1',
        userId: 'u2',
        status: 'active',
        hitCount: 99,
        successCount: 99,
        failCount: 0,
        effectScore: '100.00',
        expiresAt: null,
      },
    ] as unknown as AiLearningExperienceEntity[]);
    const svc = makeService(undefined, expRepo);
    const s = await svc.getEffectSummary('t1', 'u1');
    expect(s.active).toBe(2);
    expect(s.hitCount).toBe(4);
    expect(s.successCount).toBe(3);
    expect(s.failCount).toBe(1);
    expect(s.successRate).toBe(75);
    // 均值 (33.33+100)/2=66.665，浮点截断后为 66.66/66.67，按一位精度断言
    expect(s.avgEffectScore).toBeCloseTo(66.67, 1);
  });

  it('listExperience 过滤软删与过期', async () => {
    const past = new Date(Date.now() - 60_000);
    const expRepo = makeMemoryRepo<AiLearningExperienceEntity>([
      {
        id: 1,
        tenantId: 't1',
        userId: 'u1',
        status: 'active',
        deletedAt: null,
        expiresAt: null,
      },
      {
        id: 2,
        tenantId: 't1',
        userId: 'u1',
        status: 'active',
        deletedAt: new Date(),
        expiresAt: null,
      },
      {
        id: 3,
        tenantId: 't1',
        userId: 'u1',
        status: 'active',
        deletedAt: null,
        expiresAt: past,
      },
    ] as unknown as AiLearningExperienceEntity[]);
    const svc = makeService(undefined, expRepo);
    const rows = await svc.listExperience('t1', 'u1');
    expect(rows.map((r) => r.id)).toEqual([1]);
  });

  // ── 纠错链路 ───────────────────────────────────────────────

  it('correctExperience 旧经验软删+retired，新经验 correction_of 指向旧经验', async () => {
    const expRepo = makeMemoryRepo<AiLearningExperienceEntity>();
    const svc = makeService(undefined, expRepo);
    const oldId = await svc.writeExperience('t1', 'u1', {
      expType: 'experience',
      sourceKind: 'manual',
      sourceRef: 'c1',
      payload: { v: 'old' },
    });
    const newId = await svc.correctExperience('t1', 'u1', oldId, {
      payload: { v: 'new' },
      auditTraceId: 'trace-1',
    });
    expect(newId).not.toBeNull();
    expect(newId).not.toBe(oldId);
    const rows = expRepo._rows() as unknown as Array<Record<string, unknown>>;
    const oldRow = rows.find((r) => r.id === oldId)!;
    const newRow = rows.find((r) => r.id === newId)!;
    expect(oldRow.deletedAt).toBeInstanceOf(Date);
    expect(oldRow.status).toBe('retired');
    expect(newRow.correctionOf).toBe(oldId);
    expect(newRow.status).toBe('active');
    expect(newRow.deletedAt).toBeNull();
    expect((newRow.payload as { v: string }).v).toBe('new');
  });

  it('correctExperience 旧经验不存在返回 null', async () => {
    const svc = makeService();
    expect(await svc.correctExperience('t1', 'u1', 999)).toBeNull();
  });

  it('correctExperience 跨用户不可纠正（隔离反测）', async () => {
    const expRepo = makeMemoryRepo<AiLearningExperienceEntity>();
    const svc = makeService(undefined, expRepo);
    const id = await svc.writeExperience('t1', 'u1', {
      expType: 'experience',
      sourceKind: 'manual',
      sourceRef: 'c2',
    });
    const r = await svc.correctExperience('t1', 'u2', id, {
      payload: { v: 'x' },
    });
    expect(r).toBeNull();
    const row = expRepo._rows()[0] as unknown as Record<string, unknown>;
    expect(row.deletedAt).toBeNull();
  });
});
