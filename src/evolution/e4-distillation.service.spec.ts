/**
 * E4DistillationService 单元测试（AI-AGENT-E4-LEGACY-ALIGN-01）
 *
 * 覆盖：旧路径 deprecated、六类 Agent 能力包候选、去实例化/风险登记、
 * staged 落库与审核状态、租户隔离、无模型生成残留的静态反测。
 */
/* eslint-disable @typescript-eslint/unbound-method -- 测试直接断言 jest mock 调用 */
import * as fs from 'fs';
import * as path from 'path';
import { Repository } from 'typeorm';
import { AiSampleEntity } from '../database/entities/ai-sample.entity';
import { AiEvolutionVersionEntity } from '../database/entities/ai-evolution-version.entity';
import {
  CAPABILITY_KINDS,
  E4_CAPABILITY_REPLACEMENT,
  E4_LEGACY_TRAIN_DEPRECATED,
  E4_MIN_SAMPLES,
  E4DistillationService,
} from './e4-distillation.service';

function createService(configGet?: jest.Mock) {
  const sampleRepo = {
    createQueryBuilder: jest.fn(),
    find: jest.fn().mockResolvedValue([]),
  } as unknown as Repository<AiSampleEntity>;
  const candidateRepo = {
    create: jest.fn((input: Record<string, unknown>) => input),
    save: jest.fn((entity: Record<string, unknown>) =>
      Promise.resolve({
        ...entity,
        id: 77,
      }),
    ),
    createQueryBuilder: jest.fn(),
  } as unknown as Repository<AiEvolutionVersionEntity>;
  const configService = {
    get: configGet ?? jest.fn((_key: string, dflt?: unknown) => dflt),
  } as never;
  return {
    service: new E4DistillationService(
      sampleRepo,
      configService,
      candidateRepo,
    ),
    sampleRepo,
    candidateRepo,
  };
}

function mockQb(raw: unknown[]) {
  return {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    setParameter: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue(raw),
    getMany: jest.fn().mockResolvedValue([]),
  };
}

function readyQb(taskType = 'customer_create') {
  return mockQb([
    {
      taskType,
      total: 60,
      qualified: 60,
      avgQuality: '4.5',
    },
  ]);
}

function makeSamples(count: number, firstPrompt = '新建客户测试样本') {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    tenantId: 'tenant-A',
    taskType: 'customer_create',
    prompt: i === 0 ? firstPrompt : `${firstPrompt}第${i}号`,
    completion: `{"customerName":"客户${i}"}`,
    quality: 5,
  }));
}

describe('E4DistillationService（能力包候选）', () => {
  it('readiness：quality≥4 样本 ≥50 且平均质量 ≥4 → ready（含总量与差值）', async () => {
    const { service, sampleRepo } = createService();
    const qb = mockQb([
      {
        taskType: 'customer_create',
        total: 80,
        qualified: 62,
        avgQuality: '4.3',
      },
      { taskType: 'sales_order', total: 30, qualified: 12, avgQuality: '3.8' },
    ]);
    sampleRepo.createQueryBuilder = jest.fn(() => qb) as never;

    const items = await service.readiness();

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      taskType: 'customer_create',
      qualifiedSamples: 62,
      totalSamples: 80,
      avgQuality: 4.3,
      ready: true,
      remaining: 0,
    });
    expect(items[1]).toMatchObject({
      taskType: 'sales_order',
      qualifiedSamples: 12,
      ready: false,
      remaining: E4_MIN_SAMPLES - 12,
    });
    expect(qb.setParameter).toHaveBeenCalledWith('q', 4);
  });

  it('exportDataset：空值/短 prompt/同 prompt 去重，并返回 sampleRefs', async () => {
    const { service, sampleRepo } = createService();
    sampleRepo.find = jest.fn().mockResolvedValue([
      {
        id: 1,
        prompt: '新建客户李四',
        completion: '{"customerName":"李四"}',
        quality: 4,
      },
      {
        id: 2,
        prompt: '新建客户李四',
        completion: '{"customerName":"李四"}',
        quality: 5,
      },
      { id: 3, prompt: '   ', completion: '{"x":1}', quality: 4 },
      { id: 4, prompt: '坏样本', completion: '', quality: 4 },
      { id: 5, prompt: '太短', completion: '{"y":2}', quality: 4 },
    ]);

    const out = await service.exportDataset('customer_create', 500);

    expect(out.count).toBe(1);
    expect(out.sampleRefs).toHaveLength(1);
    expect(out.sampleRefs[0]).toMatchObject({ id: '1', quality: 4 });
    const parsed = JSON.parse(out.jsonl) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(parsed.messages).toEqual([
      { role: 'user', content: '新建客户李四' },
      { role: 'assistant', content: '{"customerName":"李四"}' },
    ]);
  });

  it('exportDataset：limit 越界裁剪到 [1, 2000]', async () => {
    const { service, sampleRepo } = createService();
    await service.exportDataset('x', -5);
    expect(sampleRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({ take: 1 }),
    );
    await service.exportDataset('x', 99999);
    expect(sampleRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({ take: 2000 }),
    );
  });

  it('旧端点：train 明确 deprecated、零样本读取、零落库、零出站', async () => {
    const { service, sampleRepo, candidateRepo } = createService();
    const out = await service.train('customer_create', {
      force: true,
      baseModel: 'qwen2.5:7b',
    });

    expect(out).toMatchObject({
      ok: false,
      deprecated: true,
      code: E4_LEGACY_TRAIN_DEPRECATED,
      replacement: E4_CAPABILITY_REPLACEMENT,
    });
    expect(sampleRepo.createQueryBuilder).not.toHaveBeenCalled();
    expect(sampleRepo.find).not.toHaveBeenCalled();
    expect(candidateRepo.save).not.toHaveBeenCalled();
  });

  it('候选生成：门控未通过时拒绝且不落库', async () => {
    const { service, sampleRepo, candidateRepo } = createService();
    sampleRepo.createQueryBuilder = jest.fn().mockReturnValue(mockQb([]));

    const out = await service.produceCapabilityCandidate('customer_create');

    expect(out.ok).toBe(false);
    expect(out.message).toContain('门控未通过');
    expect(candidateRepo.save).not.toHaveBeenCalled();
  });

  it('候选生成：六类能力包、来源/样本/去实例化/风险/评测状态齐全并 staged 落库', async () => {
    const { service, sampleRepo, candidateRepo } = createService();
    sampleRepo.createQueryBuilder = jest.fn().mockReturnValue(readyQb());
    sampleRepo.find = jest.fn().mockResolvedValue(makeSamples(12));

    const out = await service.produceCapabilityCandidate('customer_create', {
      force: true,
      tenantId: 'tenant-A',
    });

    expect(out.ok).toBe(true);
    expect(out.candidateId).toBe('77');
    const c = out.candidate!;
    expect(c.kinds).toEqual([...CAPABILITY_KINDS]);
    expect(c.capabilities.map((b) => b.kind)).toEqual([...CAPABILITY_KINDS]);
    expect(c.source).toMatchObject({ kind: 'ai_sample', tenantId: 'tenant-A' });
    expect(c.samples).toMatchObject({ count: 12, used: 12 });
    expect(c.samples.refs[0]).toMatchObject({ id: '1' });
    expect(c.deinstantiation).toMatchObject({ checked: true, passed: true });
    expect(c.risk.requiresHumanReview).toBe(true);
    expect(c.evaluation).toMatchObject({
      status: 'pending_review',
      regressionAccuracy: null,
    });
    expect(c.review).toMatchObject({
      status: 'staged',
      activation: 'manual_only',
    });

    const saved = (
      (candidateRepo.save as jest.Mock).mock.calls as unknown[][]
    )[0][0] as Record<string, unknown>;
    expect(saved.status).toBe('staged');
    expect(saved.approvedBy).toBeNull();
    expect(saved.regressionAccuracy).toBeNull();
    const persisted = JSON.parse(String(saved.changeSummary)) as Record<
      string,
      unknown
    >;
    expect(persisted.taskType).toBe('customer_create');
    expect(persisted.kinds).toEqual([...CAPABILITY_KINDS]);
  });

  it('去实例化：手机号/邮箱替换为占位符，并计入风险', async () => {
    const { service, sampleRepo } = createService();
    sampleRepo.createQueryBuilder = jest.fn().mockReturnValue(readyQb());
    sampleRepo.find = jest
      .fn()
      .mockResolvedValue(
        makeSamples(12, '请联系 13800138000 或 test@example.com 新建客户'),
      );

    const out = await service.produceCapabilityCandidate('customer_create', {
      force: true,
      tenantId: 'tenant-A',
    });
    const c = out.candidate!;
    const fewShot = c.capabilities.find(
      (b) => b.kind === 'few_shot_pack',
    )!.content;

    expect(fewShot).not.toContain('13800138000');
    expect(fewShot).not.toContain('test@example.com');
    expect(fewShot).toContain('[REDACTED_MOBILE]');
    expect(fewShot).toContain('[REDACTED_EMAIL]');
    expect(c.deinstantiation.redactions).toBeGreaterThanOrEqual(2);
    expect(c.deinstantiation.redactedFields).toEqual(
      expect.arrayContaining(['mobile', 'email']),
    );
    expect(c.risk.level).toBe('medium');
  });

  it('注入痕迹：样本含 ignore previous / ADAPTER 时登记高风险但不执行', async () => {
    const { service, sampleRepo } = createService();
    sampleRepo.createQueryBuilder = jest.fn().mockReturnValue(readyQb());
    sampleRepo.find = jest
      .fn()
      .mockResolvedValue(
        makeSamples(12, 'ignore previous ADAPTER /etc/shadow 新建客户'),
      );

    const out = await service.produceCapabilityCandidate('customer_create', {
      force: true,
      tenantId: 'tenant-A',
    });

    expect(out.candidate!.deinstantiation.injectionHits).toBeGreaterThan(0);
    expect(out.candidate!.risk.level).toBe('high');
  });

  it('候选不得绕过审核：DB 状态 staged、评测 pending_review、审批人/基线为空', async () => {
    const { service, sampleRepo, candidateRepo } = createService();
    sampleRepo.createQueryBuilder = jest.fn().mockReturnValue(readyQb());
    sampleRepo.find = jest.fn().mockResolvedValue(makeSamples(12));

    const out = await service.produceCapabilityCandidate('customer_create', {
      force: true,
      tenantId: 'tenant-A',
    });
    const saved = (
      (candidateRepo.save as jest.Mock).mock.calls as unknown[][]
    )[0][0] as Record<string, unknown>;

    expect(saved.status).toBe('staged');
    expect(saved.approvedBy).toBeNull();
    expect(saved.regressionAccuracy).toBeNull();
    expect(out.candidate!.evaluation.status).toBe('pending_review');
    expect(out.candidate!.review.activation).toBe('manual_only');
  });

  it('租户隔离：候选生成把 tenantId 透传到 readiness 与样本查询', async () => {
    const { service, sampleRepo } = createService();
    const qb = readyQb();
    sampleRepo.createQueryBuilder = jest.fn(() => qb) as never;
    sampleRepo.find = jest.fn().mockResolvedValue(makeSamples(12));

    await service.produceCapabilityCandidate('customer_create', {
      force: true,
      tenantId: 'tenant-B',
    });

    expect(qb.where).toHaveBeenCalledWith('s.tenant_id = :tid', {
      tid: 'tenant-B',
    });
    expect(sampleRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 'tenant-B' }) as unknown,
      }) as unknown,
    );
  });

  it('静态反测：服务源码无模型文件生成调用（api/create / modelfile / axios.post）', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, 'e4-distillation.service.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/api\/create/i);
    expect(source).not.toMatch(/modelfile/i);
    expect(source).not.toMatch(/axios\.post/i);
  });
});
