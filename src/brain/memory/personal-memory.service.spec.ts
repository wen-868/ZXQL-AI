/**
 * PersonalMemoryService 单元测试
 *
 * 覆盖：事实抽取、写入（含缺 userId 拒绝）、读取、作用域、过期过滤、
 *       纠错链、软删、配额淘汰、tenantId/userId 双维隔离反测
 */
import { Repository, type ObjectLiteral } from 'typeorm';
import { AiLtmProfileEntity } from '../../database/entities/ai-ltm-profile.entity';
import { PersonalMemoryService } from './personal-memory.service';

function makeRepo<T extends ObjectLiteral>() {
  return {
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn((e: T) => e),
    save: jest.fn((e: T) => Promise.resolve(e)),
    delete: jest.fn().mockResolvedValue(undefined),
    count: jest.fn().mockResolvedValue(0),
    remove: jest.fn((e: T) => Promise.resolve(e)),
  } as unknown as jest.Mocked<Repository<T>>;
}

function makeService(repo?: jest.Mocked<Repository<AiLtmProfileEntity>>) {
  return new PersonalMemoryService(repo ?? makeRepo<AiLtmProfileEntity>());
}

describe('PersonalMemoryService', () => {
  // ── 抽取 ───────────────────────────────────────────────────

  it('extractFacts 抽取称呼', () => {
    const svc = makeService();
    const facts = svc.extractFacts('我叫张三，很高兴认识你');
    expect(facts.length).toBe(1);
    expect(facts[0].key).toBe('称呼');
    expect(facts[0].value).toBe('张三');
    expect(facts[0].confidence).toBe(0.9);
  });

  it('extractFacts 抽取多条并带 sourceRef', () => {
    const svc = makeService();
    const facts = svc.extractFacts('我叫李四，我喜欢喝茅台', 'sess_001');
    const keys = facts.map((f) => f.key);
    expect(keys).toContain('称呼');
    expect(keys).toContain('口味偏好');
    expect(facts.every((f) => f.sourceRef === 'sess_001')).toBe(true);
  });

  it('extractFacts 空文本返回空数组', () => {
    const svc = makeService();
    expect(svc.extractFacts('')).toEqual([]);
    expect(svc.extractFacts('   ')).toEqual([]);
  });

  it('extractFacts 同键多次命中取置信度最高', () => {
    const svc = makeService();
    const facts = svc.extractFacts('我叫王五');
    const cheng = facts.filter((f) => f.key === '称呼');
    expect(cheng.length).toBe(1);
    expect(cheng[0].confidence).toBe(0.9);
  });

  // ── 写入 ───────────────────────────────────────────────────

  it('writeFact 缺 userId 直接拒绝（不降级为租户级）', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    const svc = makeService(repo);
    await expect(
      svc.writeFact('t1', null, {
        key: '称呼',
        value: '张三',
        confidence: 0.9,
      }),
    ).rejects.toThrow(/userId 必填/);
    await expect(
      svc.writeFact('t1', undefined, {
        key: '称呼',
        value: '张三',
        confidence: 0.9,
      }),
    ).rejects.toThrow(/userId 必填/);
    // 未落库
    expect(repo.save.mock.calls.length).toBe(0);
  });

  it('writeFact 缺 tenantId 直接拒绝', async () => {
    const svc = makeService();
    await expect(
      svc.writeFact('', 'u1', { key: '称呼', value: '张三', confidence: 0.9 }),
    ).rejects.toThrow(/tenantId 必填/);
  });

  it('writeFact 新事实写入带 userId/scope/confidence/sourceRef', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    const svc = makeService(repo);
    await svc.writeFact(
      't1',
      'u1',
      { key: '称呼', value: '张三', confidence: 0.9, sourceRef: 'sess_1' },
      { auditTraceId: 'trace_1' },
    );
    const saved = repo.save.mock.calls[0][0] as AiLtmProfileEntity;
    expect(saved.tenantId).toBe('t1');
    expect(saved.userId).toBe('u1');
    expect(saved.scope).toBe('personal');
    expect(saved.k).toBe('称呼');
    expect(saved.confidence).toBe('0.90');
    expect(saved.sourceRef).toBe('sess_1');
    expect(saved.auditTraceId).toBe('trace_1');
    expect(saved.vJson).toEqual({ value: '张三' });
  });

  it('writeFact 同键覆盖而非新增', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    repo.findOne.mockResolvedValue({
      id: 7,
      tenantId: 't1',
      userId: 'u1',
      scope: 'personal',
      entityType: 'user',
      entityId: 'u1',
      k: '称呼',
      vJson: { value: '旧名' },
      confidence: '0.90',
      deletedAt: null,
      expiresAt: null,
    } as unknown as AiLtmProfileEntity);
    const svc = makeService(repo);
    await svc.writeFact('t1', 'u1', {
      key: '称呼',
      value: '新名',
      confidence: 0.95,
    });
    const saved = repo.save.mock.calls[0][0] as AiLtmProfileEntity;
    expect(saved.id).toBe(7);
    expect(saved.vJson).toEqual({ value: '新名' });
    expect(saved.confidence).toBe('0.95');
  });

  it('writeFact 写入隔离条件含 tenantId+userId', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    const svc = makeService(repo);
    await svc.writeFact('tA', 'uA', {
      key: '称呼',
      value: 'x',
      confidence: 0.9,
    });
    const where = (
      repo.findOne.mock.calls[0][0] as { where: Record<string, unknown> }
    ).where;
    expect(where.tenantId).toBe('tA');
    expect(where.userId).toBe('uA');
  });

  it('extractAndWrite 抽取并写入返回条数', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    const svc = makeService(repo);
    const n = await svc.extractAndWrite('t1', 'u1', '我叫张三，我喜欢喝茅台');
    expect(n).toBe(2);
    expect(repo.save.mock.calls.length).toBe(2);
  });

  // ── 读取 ───────────────────────────────────────────────────

  it('readFacts 缺 userId 直接拒绝（不跨用户读取）', async () => {
    const svc = makeService();
    await expect(svc.readFacts('t1', null)).rejects.toThrow(/userId 必填/);
  });

  it('readFacts 返回事实并过滤软删', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    repo.find.mockResolvedValue([
      {
        k: '称呼',
        vJson: { value: '张三' },
        confidence: '0.90',
        deletedAt: null,
        expiresAt: null,
      } as unknown as AiLtmProfileEntity,
    ]);
    const svc = makeService(repo);
    const facts = await svc.readFacts('t1', 'u1');
    expect(facts).toEqual([{ key: '称呼', value: '张三', confidence: 0.9 }]);
  });

  it('readFacts 默认过滤已过期事实', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    repo.find.mockResolvedValue([
      {
        k: '旧偏好',
        vJson: { value: '过期值' },
        confidence: '0.70',
        deletedAt: null,
        expiresAt: new Date(Date.now() - 86400000),
      } as unknown as AiLtmProfileEntity,
    ]);
    const svc = makeService(repo);
    const facts = await svc.readFacts('t1', 'u1');
    expect(facts.length).toBe(0);
  });

  it('readFacts includeExpired 时返回过期事实', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    repo.find.mockResolvedValue([
      {
        k: '旧偏好',
        vJson: { value: '过期值' },
        confidence: '0.70',
        deletedAt: null,
        expiresAt: new Date(Date.now() - 86400000),
      } as unknown as AiLtmProfileEntity,
    ]);
    const svc = makeService(repo);
    const facts = await svc.readFacts('t1', 'u1', { includeExpired: true });
    expect(facts.length).toBe(1);
  });

  it('readFacts 查询条件含 tenantId+userId+scope', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    const svc = makeService(repo);
    await svc.readFacts('tB', 'uB');
    const where = (
      repo.find.mock.calls[0][0] as { where: Record<string, unknown> }
    ).where;
    expect(where.tenantId).toBe('tB');
    expect(where.userId).toBe('uB');
    expect(where.scope).toBe('personal');
    expect(where.deletedAt).toBeDefined();
  });

  it('readFact 命中返回单条，未命中返回 null', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    repo.find.mockResolvedValue([
      {
        k: '称呼',
        vJson: { value: '张三' },
        confidence: '0.90',
        deletedAt: null,
        expiresAt: null,
      } as unknown as AiLtmProfileEntity,
    ]);
    const svc = makeService(repo);
    const hit = await svc.readFact('t1', 'u1', '称呼');
    expect(hit?.value).toBe('张三');
    const miss = await svc.readFact('t1', 'u1', '不存在');
    expect(miss).toBeNull();
  });

  // ── 纠错 ───────────────────────────────────────────────────

  it('correctFact 旧记录软删 + 新记录 correction_of 指向旧记录', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    repo.findOne.mockResolvedValue({
      id: 42,
      tenantId: 't1',
      userId: 'u1',
      scope: 'personal',
      entityType: 'user',
      entityId: 'u1',
      k: '称呼',
      vJson: { value: '旧名' },
      confidence: '0.90',
      sourceRef: 'sess_1',
      deletedAt: null,
      expiresAt: null,
    } as unknown as AiLtmProfileEntity);
    const svc = makeService(repo);
    const ok = await svc.correctFact('t1', 'u1', '称呼', '新名');
    expect(ok).toBe(true);

    const oldSaved = repo.save.mock.calls[0][0] as AiLtmProfileEntity;
    expect(oldSaved.deletedAt).toBeInstanceOf(Date);

    const newSaved = repo.save.mock.calls[1][0] as AiLtmProfileEntity;
    expect(newSaved.correctionOf).toBe(42);
    expect(newSaved.vJson).toEqual({ value: '新名' });
    expect(newSaved.confidence).toBe('0.90');
  });

  it('correctFact 事实不存在返回 false', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    const svc = makeService(repo);
    const ok = await svc.correctFact('t1', 'u1', '不存在', 'x');
    expect(ok).toBe(false);
    expect(repo.save.mock.calls.length).toBe(0);
  });

  // ── 删除 ───────────────────────────────────────────────────

  it('forgetFact 走软删而非物理删除', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    repo.findOne.mockResolvedValue({
      id: 5,
      tenantId: 't1',
      userId: 'u1',
      scope: 'personal',
      k: '称呼',
      vJson: { value: '张三' },
      deletedAt: null,
    } as unknown as AiLtmProfileEntity);
    const svc = makeService(repo);
    const ok = await svc.forgetFact('t1', 'u1', '称呼');
    expect(ok).toBe(true);
    const saved = repo.save.mock.calls[0][0] as AiLtmProfileEntity;
    expect(saved.deletedAt).toBeInstanceOf(Date);
    expect(repo.delete.mock.calls.length).toBe(0);
  });

  it('forgetAll 批量软删返回条数', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    repo.find.mockResolvedValue([
      { id: 1, k: 'a', deletedAt: null },
      { id: 2, k: 'b', deletedAt: null },
    ] as unknown as AiLtmProfileEntity[]);
    const svc = makeService(repo);
    const n = await svc.forgetAll('t1', 'u1');
    expect(n).toBe(2);
    const saved = repo.save.mock.calls[0][0] as AiLtmProfileEntity[];
    expect(saved.every((r) => r.deletedAt instanceof Date)).toBe(true);
  });

  // ── 配额 ───────────────────────────────────────────────────

  it('writeFact 超配额时软删最旧', async () => {
    const repo = makeRepo<AiLtmProfileEntity>();
    repo.count.mockResolvedValue(200);
    repo.findOne
      .mockResolvedValueOnce({
        id: 1,
        deletedAt: null,
      } as unknown as AiLtmProfileEntity) // 配额淘汰 findOne
      .mockResolvedValueOnce(null); // 同键查询 findOne
    const svc = makeService(repo);
    await svc.writeFact('t1', 'u1', {
      key: '称呼',
      value: 'x',
      confidence: 0.9,
    });
    // 第一次 save 是淘汰（软删），第二次是写入
    const evicted = repo.save.mock.calls[0][0] as AiLtmProfileEntity;
    expect(evicted.deletedAt).toBeInstanceOf(Date);
  });
});
