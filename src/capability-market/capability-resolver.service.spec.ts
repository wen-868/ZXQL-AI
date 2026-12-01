/**
 * CapabilityResolverService 单元测试
 *
 * 覆盖：五层合并与优先级、覆盖/禁用、员工/租户隔离、版本引用、
 *       记忆值校验、知识层降级、审计快照与 dryRun、输入哈希稳定性。
 */
import { BadRequestException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { AiCapabilityResolutionEntity } from '../database/entities/ai-capability-resolution.entity';
import { CapabilityMarketService } from './capability-market.service';
import { PersonalMemoryService } from '../brain/memory/personal-memory.service';
import { KnowledgeRulesService } from '../brain/knowledge-rules.service';
import {
  CapabilityResolverService,
  MEMORY_CAPABILITY_KEY,
  RESOLVER_CATALOG_VERSION,
  CENTRAL_CAPABILITIES,
} from './capability-resolver.service';

interface BindingRecord {
  candidateId: number;
  versionId: number;
  capabilityKey: string;
  version: string;
  spec: Record<string, unknown>;
  specHash: string;
}

function binding(over: Partial<BindingRecord> = {}): BindingRecord {
  return {
    candidateId: 1,
    versionId: 11,
    capabilityKey: 'cap.alpha',
    version: '1.0.0',
    spec: { tools: ['a'] },
    specHash: 'h'.repeat(64),
    ...over,
  };
}

function makeRepo(initial: AiCapabilityResolutionEntity[] = []) {
  const rows: AiCapabilityResolutionEntity[] = [...initial];
  let seq = rows.length;
  const repo = {
    _rows: () => rows,
    create: jest.fn(
      (e: Partial<AiCapabilityResolutionEntity>) =>
        e as AiCapabilityResolutionEntity,
    ),
    save: jest.fn((e: AiCapabilityResolutionEntity) => {
      const row = e as unknown as { id?: number };
      if (row.id === undefined || row.id === null) {
        seq += 1;
        row.id = seq;
        rows.push(e);
      } else {
        const i = rows.findIndex((r) => r.id === row.id);
        if (i >= 0) rows[i] = e;
        else rows.push(e);
      }
      return Promise.resolve(e);
    }),
    find: jest.fn((arg: { where: Record<string, unknown>; take?: number }) => {
      const list = rows.filter((r) =>
        Object.entries(arg.where).every(
          ([k, v]) => (r as unknown as Record<string, unknown>)[k] === v,
        ),
      );
      return Promise.resolve(arg.take ? list.slice(0, arg.take) : list);
    }),
    findOne: jest.fn().mockResolvedValue(null),
  };
  return repo as unknown as jest.Mocked<
    Repository<AiCapabilityResolutionEntity>
  > & {
    _rows: () => AiCapabilityResolutionEntity[];
  };
}

interface StubOptions {
  tenant?: BindingRecord[];
  employee?: BindingRecord[];
  memoryFacts?: Array<{
    key: string;
    value: unknown;
    confidence: number | null;
  }>;
  domains?: Array<{ domain: string; files: number }>;
  domainsError?: Error;
  saveError?: Error;
}

function makeService(opts: StubOptions = {}) {
  const repo = makeRepo();
  if (opts.saveError) {
    (repo.save as jest.Mock).mockRejectedValue(opts.saveError);
  }
  const market = {
    resolveForTarget: jest.fn(
      (tenantId: string, bindType: string, bindTarget: string) => {
        // 只有 tA 有数据；tB 永远为空（跨租户不可见）
        if (tenantId !== 'tA') return Promise.resolve([]);
        if (bindType === 'tenant_default')
          return Promise.resolve(opts.tenant ?? []);
        if (bindType === 'employee' && bindTarget === 'e1') {
          return Promise.resolve(opts.employee ?? []);
        }
        return Promise.resolve([]);
      },
    ),
  };
  const memory = {
    readFacts: jest.fn((tenantId: string, userId: string) => {
      if (tenantId !== 'tA' || userId !== 'e1') return Promise.resolve([]);
      return Promise.resolve(opts.memoryFacts ?? []);
    }),
  };
  const knowledge = {
    listDomains: jest.fn(() => {
      if (opts.domainsError) throw opts.domainsError;
      return opts.domains ?? [];
    }),
  };
  const svc = new CapabilityResolverService(
    repo,
    market as unknown as CapabilityMarketService,
    memory as unknown as PersonalMemoryService,
    knowledge as unknown as KnowledgeRulesService,
  );
  return { svc, repo, market, memory, knowledge };
}

describe('CapabilityResolverService', () => {
  it('缺 tenantId → 400', async () => {
    const { svc } = makeService();
    await expect(svc.resolve('', 'e1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(svc.resolve('   ')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('中央层：内置能力全部进入，priority=0', async () => {
    const { svc } = makeService();
    const r = await svc.resolve('tA');
    for (const c of CENTRAL_CAPABILITIES) {
      const hit = r.capabilities.find((x) => x.key === c.key);
      expect(hit).toBeDefined();
      expect(hit!.source).toBe('central');
      expect(hit!.priority).toBe(0);
      expect(hit!.enabled).toBe(true);
    }
    expect(r.sourceCounts.central).toBe(CENTRAL_CAPABILITIES.length);
    expect(r.catalogVersion).toBe(RESOLVER_CATALOG_VERSION);
  });

  it('知识层：域→knowledge.<domain>，priority=5', async () => {
    const { svc } = makeService({
      domains: [
        { domain: 'inventory', files: 1 },
        { domain: 'finance', files: 2 },
      ],
    });
    const r = await svc.resolve('tA');
    const k1 = r.capabilities.find((x) => x.key === 'knowledge.inventory');
    const k2 = r.capabilities.find((x) => x.key === 'knowledge.finance');
    expect(k1?.source).toBe('knowledge');
    expect(k1?.priority).toBe(5);
    expect(k2?.payload).toEqual({ domain: 'finance' });
    expect(r.sourceCounts.knowledge).toBe(2);
  });

  it('知识层加载失败 → 记 skip 且解析继续', async () => {
    const { svc } = makeService({ domainsError: new Error('dir missing') });
    const r = await svc.resolve('tA');
    expect(r.capabilities.length).toBeGreaterThan(0);
    expect(
      r.skips.some(
        (s) =>
          s.layer === 'knowledge' && s.reason.includes('knowledge_unavailable'),
      ),
    ).toBe(true);
  });

  it('租户层：tenant_default 绑定进入，priority=10，带版本引用', async () => {
    const { svc } = makeService({
      tenant: [binding({ capabilityKey: 'cap.tenant' })],
    });
    const r = await svc.resolve('tA');
    const hit = r.capabilities.find((x) => x.key === 'cap.tenant');
    expect(hit?.source).toBe('tenant');
    expect(hit?.priority).toBe(10);
    expect(hit?.versionRef).toEqual({
      candidateId: 1,
      versionId: 11,
      version: '1.0.0',
      specHash: 'h'.repeat(64),
    });
    expect(r.sourceCounts.tenant).toBe(1);
  });

  it('员工层：employeeId 绑定进入，priority=20', async () => {
    const { svc } = makeService({
      employee: [binding({ capabilityKey: 'cap.emp', versionId: 21 })],
    });
    const r = await svc.resolve('tA', 'e1');
    const hit = r.capabilities.find((x) => x.key === 'cap.emp');
    expect(hit?.source).toBe('employee');
    expect(hit?.priority).toBe(20);
    expect(r.sourceCounts.employee).toBe(1);
  });

  it('不传 employeeId 时不进入员工层与记忆层', async () => {
    const { svc, market, memory } = makeService({
      employee: [binding({ capabilityKey: 'cap.emp' })],
      memoryFacts: [
        {
          key: MEMORY_CAPABILITY_KEY,
          value: { enable: ['cap.mem'] },
          confidence: 0.9,
        },
      ],
    });
    const r = await svc.resolve('tA');
    expect(r.capabilities.some((x) => x.key === 'cap.emp')).toBe(false);
    expect(r.capabilities.some((x) => x.key === 'cap.mem')).toBe(false);
    expect(market.resolveForTarget).not.toHaveBeenCalledWith(
      'tA',
      'employee',
      expect.anything(),
    );
    expect(memory.readFacts).not.toHaveBeenCalled();
  });

  it('记忆层：enable 进入，priority=30 覆盖同键低层', async () => {
    const { svc } = makeService({
      tenant: [binding({ capabilityKey: 'cap.alpha' })],
      memoryFacts: [
        {
          key: MEMORY_CAPABILITY_KEY,
          value: { enable: ['cap.alpha'] },
          confidence: 0.9,
        },
      ],
    });
    const r = await svc.resolve('tA', 'e1');
    const hit = r.capabilities.find((x) => x.key === 'cap.alpha');
    expect(hit?.source).toBe('memory');
    expect(hit?.priority).toBe(30);
    expect(hit?.payload).toEqual({ preference: 'enable' });
  });

  it('记忆层：disable 覆盖租户能力 → 进入 disabled，不出现在生效清单', async () => {
    const { svc } = makeService({
      tenant: [binding({ capabilityKey: 'cap.alpha' })],
      memoryFacts: [
        {
          key: MEMORY_CAPABILITY_KEY,
          value: { disable: ['cap.alpha'] },
          confidence: 0.9,
        },
      ],
    });
    const r = await svc.resolve('tA', 'e1');
    expect(r.capabilities.some((x) => x.key === 'cap.alpha')).toBe(false);
    const d = r.disabled.find((x) => x.key === 'cap.alpha');
    expect(d?.enabled).toBe(false);
    expect(d?.source).toBe('memory');
  });

  it('记忆层：同样可禁用中央内置能力', async () => {
    const { svc } = makeService({
      memoryFacts: [
        {
          key: MEMORY_CAPABILITY_KEY,
          value: { disable: ['audit.ledger'] },
          confidence: 0.8,
        },
      ],
    });
    const r = await svc.resolve('tA', 'e1');
    expect(r.capabilities.some((x) => x.key === 'audit.ledger')).toBe(false);
    expect(r.disabled.some((x) => x.key === 'audit.ledger')).toBe(true);
  });

  it('记忆值结构非法 → skip，不猜测、不阻断', async () => {
    const { svc } = makeService({
      memoryFacts: [
        { key: MEMORY_CAPABILITY_KEY, value: 'bad-shape', confidence: 0.5 },
      ],
    });
    const r = await svc.resolve('tA', 'e1');
    expect(
      r.skips.some(
        (s) =>
          s.layer === 'memory' && s.reason.includes('invalid_memory_value'),
      ),
    ).toBe(true);
    expect(r.capabilities.length).toBeGreaterThan(0);
  });

  it('租户隔离：tB 解析不到 tA 的绑定', async () => {
    const { svc } = makeService({
      tenant: [binding({ capabilityKey: 'cap.alpha' })],
    });
    const rB = await svc.resolve('tB', 'e1');
    expect(rB.capabilities.some((x) => x.key === 'cap.alpha')).toBe(false);
    expect(rB.sourceCounts.tenant).toBe(0);
  });

  it('版本引用去重（同版本只保留一条）', async () => {
    const { svc } = makeService({
      tenant: [binding({ capabilityKey: 'cap.a', versionId: 11 })],
      employee: [binding({ capabilityKey: 'cap.b', versionId: 11 })],
    });
    const r = await svc.resolve('tA', 'e1');
    expect(r.versionRefs.length).toBe(1);
    expect(r.versionRefs[0].versionId).toBe(11);
  });

  it('审计快照：非 dryRun 落库且字段完整', async () => {
    const { svc, repo } = makeService({
      tenant: [binding({ capabilityKey: 'cap.alpha' })],
    });
    const r = await svc.resolve('tA', 'e1');
    expect(r.auditPersisted).toBe(true);
    const rows = repo._rows();
    expect(rows.length).toBe(1);
    const row = rows[0] as unknown as Record<string, unknown>;
    expect(row.tenantId).toBe('tA');
    expect(row.employeeId).toBe('e1');
    expect(row.auditTraceId).toBe(r.auditTraceId);
    expect(row.inputHash).toBe(r.inputHash);
    expect(row.catalogVersion).toBe(RESOLVER_CATALOG_VERSION);
    expect(row.capabilityCount).toBe(r.capabilities.length);
    expect(row.disabledCount).toBe(r.disabled.length);
    expect(
      (row.merged as { capabilities: unknown[] }).capabilities.length,
    ).toBe(r.capabilities.length);
  });

  it('dryRun 不落审计快照', async () => {
    const { svc, repo } = makeService();
    const r = await svc.resolve('tA', 'e1', { dryRun: true });
    expect(r.auditPersisted).toBe(false);
    expect(repo._rows().length).toBe(0);
  });

  it('审计写失败不阻断解析，但如实标记 auditPersisted=false', async () => {
    const { svc } = makeService({ saveError: new Error('db down') });
    const r = await svc.resolve('tA');
    expect(r.auditPersisted).toBe(false);
    expect(r.capabilities.length).toBeGreaterThan(0);
  });

  it('输入哈希稳定：同输入同哈希，不同员工不同哈希', async () => {
    const { svc } = makeService();
    const a = await svc.resolve('tA', 'e1');
    const b = await svc.resolve('tA', 'e1');
    const c = await svc.resolve('tA', 'e2');
    expect(a.inputHash).toBe(b.inputHash);
    expect(a.inputHash).not.toBe(c.inputHash);
  });

  it('能力清单按 key 排序（输出可预期）', async () => {
    const { svc } = makeService({
      tenant: [binding({ capabilityKey: 'zzz.cap' })],
      domains: [{ domain: 'aaa', files: 1 }],
    });
    const r = await svc.resolve('tA');
    const keys = r.capabilities.map((x) => x.key);
    expect(keys).toEqual([...keys].sort((x, y) => x.localeCompare(y)));
  });

  it('listResolutions：缺 tenantId → 400', async () => {
    const { svc } = makeService();
    await expect(svc.listResolutions('')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('listResolutions：按员工过滤', async () => {
    const { svc, repo } = makeService();
    await svc.resolve('tA', 'e1');
    await svc.resolve('tA', 'e2');
    const onlyE1 = await svc.listResolutions('tA', { employeeId: 'e1' });
    expect(onlyE1.length).toBe(1);
    expect(onlyE1[0].employeeId).toBe('e1');
    const all = await svc.listResolutions('tA');
    expect(all.length).toBe(2);
    expect(repo._rows().length).toBe(2);
  });
});
