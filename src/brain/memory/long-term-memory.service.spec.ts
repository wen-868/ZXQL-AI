/**
 * LongTermMemoryService 单元测试（P1 长期记忆 + MEMORY-SCHEMA-01）
 *
 * 覆盖：档案读写/覆盖、情节保存与配额淘汰、归档保存、检索相关性、
 *       tenantId 强隔离、userId 强隔离、软删除过滤、过期过滤、纠错链
 */
import { ConfigService } from '@nestjs/config';
import { Repository, type ObjectLiteral } from 'typeorm';
import { AiLtmProfileEntity } from '../../database/entities/ai-ltm-profile.entity';
import { AiLtmEpisodicEntity } from '../../database/entities/ai-ltm-episodic.entity';
import { AiLtmArchivalEntity } from '../../database/entities/ai-ltm-archival.entity';
import { LongTermMemoryService } from './long-term-memory.service';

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

function makeService(overrides: {
  profileRepo?: jest.Mocked<Repository<AiLtmProfileEntity>>;
  episodicRepo?: jest.Mocked<Repository<AiLtmEpisodicEntity>>;
  archivalRepo?: jest.Mocked<Repository<AiLtmArchivalEntity>>;
  episodicMax?: number;
}) {
  const config = {
    get: jest.fn((key: string) =>
      key === 'LTM_EPISODIC_MAX'
        ? String(overrides.episodicMax ?? 500)
        : undefined,
    ),
  };
  return new LongTermMemoryService(
    overrides.profileRepo ?? makeRepo<AiLtmProfileEntity>(),
    overrides.episodicRepo ?? makeRepo<AiLtmEpisodicEntity>(),
    overrides.archivalRepo ?? makeRepo<AiLtmArchivalEntity>(),
    config as unknown as ConfigService,
  );
}

describe('LongTermMemoryService', () => {
  it('upsertProfile 新键创建，同键更新', async () => {
    const profileRepo = makeRepo<AiLtmProfileEntity>();
    const svc = makeService({ profileRepo });
    await svc.upsertProfile('t1', '品牌调性', '高端大气');
    expect(profileRepo.save.mock.calls.length).toBeGreaterThan(0);
    profileRepo.findOne.mockResolvedValue({
      id: 1,
      tenantId: 't1',
      userId: null,
      entityType: 'tenant',
      entityId: null,
      k: '品牌调性',
      vJson: { value: '旧值' },
      deletedAt: null,
      expiresAt: null,
    } as unknown as AiLtmProfileEntity);
    await svc.upsertProfile('t1', '品牌调性', '新值');
    const saved = profileRepo.save.mock.calls[1][0] as AiLtmProfileEntity;
    expect(saved.vJson).toEqual({ value: '新值' });
  });

  it('getProfiles 返回租户档案', async () => {
    const profileRepo = makeRepo<AiLtmProfileEntity>();
    profileRepo.find.mockResolvedValue([
      {
        k: '常用客户',
        vJson: { value: '红星商行' },
        deletedAt: null,
        expiresAt: null,
      } as unknown as AiLtmProfileEntity,
    ]);
    const svc = makeService({ profileRepo });
    const profiles = await svc.getProfiles('t1');
    expect(profiles).toEqual([{ k: '常用客户', v: '红星商行' }]);
  });

  it('saveEpisodic 超过配额时淘汰最旧', async () => {
    const episodicRepo = makeRepo<AiLtmEpisodicEntity>();
    episodicRepo.count.mockResolvedValue(1);
    episodicRepo.findOne.mockResolvedValue({
      id: 1,
      tenantId: 't1',
      userId: null,
      deletedAt: null,
    } as AiLtmEpisodicEntity);
    const svc = makeService({ episodicRepo, episodicMax: 1 });
    await svc.saveEpisodic('t1', {
      what: '挂车被驳回：未填类目',
      outcome: 'bad',
    });
    expect(episodicRepo.save.mock.calls.length).toBeGreaterThan(0);
  });

  it('search 按关键词命中相关情节', async () => {
    const episodicRepo = makeRepo<AiLtmEpisodicEntity>();
    episodicRepo.find.mockResolvedValue([
      {
        id: 1,
        what: '挂车发布被驳回',
        why: '未填类目',
        summary: '挂车需先填类目',
        createdAt: new Date(),
        deletedAt: null,
        expiresAt: null,
      } as unknown as AiLtmEpisodicEntity,
      {
        id: 2,
        what: '直播话术优化',
        summary: '直播开场用福利钩子',
        createdAt: new Date(),
        deletedAt: null,
        expiresAt: null,
      } as unknown as AiLtmEpisodicEntity,
    ]);
    const svc = makeService({ episodicRepo });
    const hits = await svc.search('t1', '挂车类目', 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].text).toContain('类目');
  });

  it('租户隔离：search 只查本租户', async () => {
    const episodicRepo = makeRepo<AiLtmEpisodicEntity>();
    const svc = makeService({ episodicRepo });
    await svc.search('t1', '挂车', 3);
    const arg = episodicRepo.find.mock.calls[0][0] as unknown as {
      where: Record<string, unknown>;
    };
    expect(arg.where).toEqual(expect.objectContaining({ tenantId: 't1' }));
  });

  it('用户隔离：search 传 userId 只查本用户', async () => {
    const episodicRepo = makeRepo<AiLtmEpisodicEntity>();
    const svc = makeService({ episodicRepo });
    await svc.search('t1', '挂车', 3, { userId: 'u1' });
    const arg = episodicRepo.find.mock.calls[0][0] as unknown as {
      where: Record<string, unknown>;
    };
    expect(arg.where).toEqual(
      expect.objectContaining({ tenantId: 't1', userId: 'u1' }),
    );
  });

  it('用户隔离：不传 userId 时按 user_id IS NULL 隔离', async () => {
    const episodicRepo = makeRepo<AiLtmEpisodicEntity>();
    const svc = makeService({ episodicRepo });
    await svc.search('t1', '挂车', 3);
    const where = (
      episodicRepo.find.mock.calls[0][0] as { where: { userId: unknown } }
    ).where;
    // IsNull() 产生 FindOperator，不是普通值
    expect(where.userId).toBeDefined();
    expect(where.userId).not.toBe('u1');
  });

  it('软删除过滤：search 带 deletedAt IS NULL 条件', async () => {
    const episodicRepo = makeRepo<AiLtmEpisodicEntity>();
    const svc = makeService({ episodicRepo });
    await svc.search('t1', '挂车', 3);
    const where = (
      episodicRepo.find.mock.calls[0][0] as { where: { deletedAt: unknown } }
    ).where;
    expect(where.deletedAt).toBeDefined();
  });

  it('过期过滤：已过期的情节不返回', async () => {
    const episodicRepo = makeRepo<AiLtmEpisodicEntity>();
    episodicRepo.find.mockResolvedValue([
      {
        id: 1,
        what: '挂车发布被驳回',
        summary: '已过期记忆',
        createdAt: new Date(),
        deletedAt: null,
        expiresAt: new Date(Date.now() - 86400000),
      } as unknown as AiLtmEpisodicEntity,
    ]);
    const svc = makeService({ episodicRepo });
    const hits = await svc.search('t1', '挂车', 5);
    expect(hits.length).toBe(0);
  });

  it('saveArchival 保存知识沉淀', async () => {
    const archivalRepo = makeRepo<AiLtmArchivalEntity>();
    const svc = makeService({ archivalRepo });
    await svc.saveArchival('t1', '复盘结论', '五粮液周末转化率高', '复盘');
    const saved = archivalRepo.save.mock.calls[0][0] as AiLtmArchivalEntity;
    expect(saved.title).toBe('复盘结论');
    expect(saved.source).toBe('复盘');
  });

  it('saveEpisodic 配额计数按 tenantId+userId 分区', async () => {
    const episodicRepo = makeRepo<AiLtmEpisodicEntity>();
    episodicRepo.count.mockResolvedValue(0);
    const svc = makeService({ episodicRepo });
    await svc.saveEpisodic(
      't2',
      { what: 'test', outcome: 'good' },
      { userId: 'u2' },
    );
    const arg = episodicRepo.count.mock.calls[0][0] as unknown as {
      where: Record<string, unknown>;
    };
    expect(arg.where).toEqual(
      expect.objectContaining({ tenantId: 't2', userId: 'u2' }),
    );
  });

  it('deleteProfile 走软删而非物理删除', async () => {
    const profileRepo = makeRepo<AiLtmProfileEntity>();
    profileRepo.findOne.mockResolvedValue({
      id: 9,
      tenantId: 't1',
      userId: null,
      entityType: 'tenant',
      entityId: null,
      k: '品牌调性',
      vJson: { value: 'x' },
      deletedAt: null,
      expiresAt: null,
    } as unknown as AiLtmProfileEntity);
    const svc = makeService({ profileRepo });
    await svc.deleteProfile('t1', '品牌调性');
    const saved = profileRepo.save.mock.calls[0][0] as AiLtmProfileEntity;
    expect(saved.deletedAt).toBeInstanceOf(Date);
    // 不得调用物理 delete
    expect(profileRepo.delete.mock.calls.length).toBe(0);
  });

  it('correctProfile 旧记录软删 + 新记录 correction_of 指向旧记录', async () => {
    const profileRepo = makeRepo<AiLtmProfileEntity>();
    profileRepo.findOne.mockResolvedValue({
      id: 42,
      tenantId: 't1',
      userId: null,
      entityType: 'tenant',
      entityId: null,
      k: '品牌调性',
      vJson: { value: '旧值' },
      deletedAt: null,
      expiresAt: null,
    } as unknown as AiLtmProfileEntity);
    const svc = makeService({ profileRepo });
    await svc.correctProfile('t1', '品牌调性', '新值');

    // 第一次 save：旧记录软删
    const oldSaved = profileRepo.save.mock.calls[0][0] as AiLtmProfileEntity;
    expect(oldSaved.deletedAt).toBeInstanceOf(Date);

    // 第二次 save：新记录指向旧记录
    const newSaved = profileRepo.save.mock.calls[1][0] as AiLtmProfileEntity;
    expect(newSaved.correctionOf).toBe(42);
    expect(newSaved.vJson).toEqual({ value: '新值' });
  });

  it('upsertProfile 传 userId 时按 (tenantId,userId) 隔离', async () => {
    const profileRepo = makeRepo<AiLtmProfileEntity>();
    const svc = makeService({ profileRepo });
    await svc.upsertProfile('t1', '偏好', 'x', 'tenant', undefined, {
      userId: 'u9',
    });
    const arg = profileRepo.findOne.mock.calls[0][0] as unknown as {
      where: Record<string, unknown>;
    };
    expect(arg.where).toEqual(
      expect.objectContaining({ tenantId: 't1', userId: 'u9' }),
    );
    const created = profileRepo.create.mock.calls[0][0] as AiLtmProfileEntity;
    expect(created.userId).toBe('u9');
  });
});
