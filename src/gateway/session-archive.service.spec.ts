/**
 * SessionArchiveService 单元测试
 *
 * 覆盖：归档/恢复/软删/恢复删除/重命名、幂等、非法状态（已删会话）、
 *       标题校验、跨租户隔离反测、列表过滤。
 */
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Repository, type ObjectLiteral } from 'typeorm';
import { AiSessionArchiveEntity } from '../database/entities/ai-session-archive.entity';
import { SessionArchiveService } from './session-archive.service';

/** 按 where 过滤（等值匹配），order.id DESC，支持 take */
function makeMemoryRepo<T extends ObjectLiteral>(initial: T[] = []) {
  const rows: T[] = initial.map((r) => ({ ...(r as object) }) as T);
  let seq = rows.reduce(
    (m, r) => Math.max(m, Number((r as { id?: number }).id) || 0),
    0,
  );

  const matches = (row: T, where: Record<string, unknown>) =>
    Object.entries(where).every(
      ([k, v]) => (row as Record<string, unknown>)[k] === v,
    );

  const repo = {
    _rows: () => rows,
    findOne: jest.fn(
      (arg: {
        where: Record<string, unknown>;
        order?: Record<string, 'ASC' | 'DESC'>;
      }) => {
        const hit = rows
          .filter((r) => matches(r, arg.where))
          .sort(
            (a, b) =>
              Number((b as { id?: number }).id ?? 0) -
              Number((a as { id?: number }).id ?? 0),
          )[0];
        return Promise.resolve(hit ?? null);
      },
    ),
    find: jest.fn(
      (arg: {
        where: Record<string, unknown>;
        order?: Record<string, 'ASC' | 'DESC'>;
        take?: number;
      }) => {
        let list = rows.filter((r) => matches(r, arg.where));
        list = list.sort(
          (a, b) =>
            Number((b as { id?: number }).id ?? 0) -
            Number((a as { id?: number }).id ?? 0),
        );
        return Promise.resolve(arg.take ? list.slice(0, arg.take) : list);
      },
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
    count: jest.fn((arg: { where: Record<string, unknown> }) =>
      Promise.resolve(rows.filter((r) => matches(r, arg.where)).length),
    ),
  };
  return repo as unknown as jest.Mocked<Repository<T>> & { _rows: () => T[] };
}

function row(
  over: Partial<AiSessionArchiveEntity> = {},
): AiSessionArchiveEntity {
  return {
    id: 1,
    sessionId: 's1',
    tenantId: 'tA',
    userId: 'u1',
    messagesJson: null,
    messageCount: 2,
    startedAt: null,
    endedAt: null,
    title: null,
    archived: 0,
    archivedAt: null,
    deleted: 0,
    deletedAt: null,
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    createdAt: new Date('2026-12-01T00:00:00Z'),
    ...over,
  };
}

function makeService(initial: AiSessionArchiveEntity[] = []) {
  const repo = makeMemoryRepo<AiSessionArchiveEntity>(initial);
  return { svc: new SessionArchiveService(repo), repo };
}

describe('SessionArchiveService', () => {
  // ── 读 ───────────────────────────────────────────────────

  it('get 返回视图（活跃态）', async () => {
    const { svc } = makeService([row()]);
    const v = await svc.get('tA', 's1');
    expect(v.state).toBe('active');
    expect(v.archived).toBe(false);
    expect(v.deleted).toBe(false);
    expect(v.title).toBeNull();
  });

  it('get 跨租户查不到 → 404（不泄漏存在性）', async () => {
    const { svc } = makeService([row({ tenantId: 'tA' })]);
    await expect(svc.get('tB', 's1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('get 已软删默认 404，includeDeleted 可见', async () => {
    const { svc } = makeService([row({ deleted: 1, deletedAt: new Date() })]);
    await expect(svc.get('tA', 's1')).rejects.toBeInstanceOf(NotFoundException);
    const v = await svc.get('tA', 's1', { includeDeleted: true });
    expect(v.state).toBe('deleted');
  });

  it('get 缺 tenantId → 400', async () => {
    const { svc } = makeService([row()]);
    await expect(svc.get('', 's1')).rejects.toBeInstanceOf(BadRequestException);
  });

  // ── 归档 ─────────────────────────────────────────────────

  it('archive 活跃→归档，写 archivedAt', async () => {
    const { svc, repo } = makeService([row()]);
    const r = await svc.archive('tA', 's1');
    expect(r.changed).toBe(true);
    expect(r.session.state).toBe('archived');
    const saved = repo._rows()[0];
    expect(Number(saved.archived)).toBe(1);
    expect(saved.archivedAt).toBeInstanceOf(Date);
  });

  it('archive 重复调用幂等：不刷新 archivedAt', async () => {
    const first = new Date('2026-11-01T00:00:00Z');
    const { svc, repo } = makeService([
      row({ archived: 1, archivedAt: first }),
    ]);
    const r = await svc.archive('tA', 's1');
    expect(r.changed).toBe(false);
    expect(r.idempotent).toBe(true);
    expect(repo._rows()[0].archivedAt).toBe(first);
  });

  it('archive 已软删会话 → Conflict 409', async () => {
    const { svc } = makeService([row({ deleted: 1 })]);
    const err = await svc.archive('tA', 's1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getStatus()).toBe(409);
  });

  it('archive 跨租户 → 404 且不改动原行', async () => {
    const { svc, repo } = makeService([row({ tenantId: 'tA' })]);
    await expect(svc.archive('tB', 's1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(Number(repo._rows()[0].archived)).toBe(0);
  });

  // ── 恢复 ─────────────────────────────────────────────────

  it('restore 归档→活跃，清 archivedAt', async () => {
    const { svc, repo } = makeService([
      row({ archived: 1, archivedAt: new Date() }),
    ]);
    const r = await svc.restore('tA', 's1');
    expect(r.changed).toBe(true);
    expect(r.session.state).toBe('active');
    expect(Number(repo._rows()[0].archived)).toBe(0);
    expect(repo._rows()[0].archivedAt).toBeNull();
  });

  it('restore 未归档幂等', async () => {
    const { svc } = makeService([row()]);
    const r = await svc.restore('tA', 's1');
    expect(r.changed).toBe(false);
    expect(r.idempotent).toBe(true);
  });

  it('restore 已软删 → Conflict', async () => {
    const { svc } = makeService([row({ deleted: 1 })]);
    await expect(svc.restore('tA', 's1')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  // ── 软删与恢复删除 ───────────────────────────────────────

  it('softDelete 置 deleted/deletedAt 且行仍在（可恢复）', async () => {
    const { svc, repo } = makeService([row()]);
    const r = await svc.softDelete('tA', 's1');
    expect(r.changed).toBe(true);
    expect(r.session.state).toBe('deleted');
    const saved = repo._rows()[0];
    expect(Number(saved.deleted)).toBe(1);
    expect(saved.deletedAt).toBeInstanceOf(Date);
  });

  it('softDelete 重复调用幂等：不刷新 deletedAt', async () => {
    const first = new Date('2026-11-02T00:00:00Z');
    const { svc, repo } = makeService([row({ deleted: 1, deletedAt: first })]);
    const r = await svc.softDelete('tA', 's1');
    expect(r.changed).toBe(false);
    expect(r.idempotent).toBe(true);
    expect(repo._rows()[0].deletedAt).toBe(first);
  });

  it('undelete 恢复删除并回到删除前归档态', async () => {
    const { svc, repo } = makeService([
      row({ archived: 1, archivedAt: new Date(), deleted: 1 }),
    ]);
    const r = await svc.undelete('tA', 's1');
    expect(r.changed).toBe(true);
    expect(r.session.deleted).toBe(false);
    expect(r.session.state).toBe('archived');
    expect(repo._rows()[0].deletedAt).toBeNull();
  });

  it('undelete 未删幂等', async () => {
    const { svc } = makeService([row()]);
    const r = await svc.undelete('tA', 's1');
    expect(r.changed).toBe(false);
    expect(r.idempotent).toBe(true);
  });

  // ── 重命名 ───────────────────────────────────────────────

  it('rename 写标题并 trim', async () => {
    const { svc, repo } = makeService([row()]);
    const r = await svc.rename('tA', 's1', '  新标题  ');
    expect(r.changed).toBe(true);
    expect(r.session.title).toBe('新标题');
    expect(repo._rows()[0].title).toBe('新标题');
  });

  it('rename 同标题幂等', async () => {
    const { svc } = makeService([row({ title: '标题A' })]);
    const r = await svc.rename('tA', 's1', ' 标题A ');
    expect(r.changed).toBe(false);
    expect(r.idempotent).toBe(true);
  });

  it('rename 空标题 → 400', async () => {
    const { svc } = makeService([row()]);
    await expect(svc.rename('tA', 's1', '   ')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('rename 超长标题（>200）→ 400', async () => {
    const { svc } = makeService([row()]);
    await expect(
      svc.rename('tA', 's1', 'x'.repeat(201)),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rename 已软删会话 → Conflict', async () => {
    const { svc } = makeService([row({ deleted: 1 })]);
    await expect(svc.rename('tA', 's1', '新标题')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('rename 跨租户 → 404 且不改他人标题', async () => {
    const { svc, repo } = makeService([row({ title: '原' })]);
    await expect(svc.rename('tB', 's1', '篡改')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(repo._rows()[0].title).toBe('原');
  });

  // ── 列表 ─────────────────────────────────────────────────

  it('list 默认排除软删，includeDeleted 包含', async () => {
    const { svc } = makeService([
      row({ id: 1, sessionId: 's1' }),
      row({ id: 2, sessionId: 's2', deleted: 1 }),
    ]);
    const normal = await svc.list('tA');
    expect(normal.map((v) => v.sessionId)).toEqual(['s1']);
    const all = await svc.list('tA', { includeDeleted: true });
    expect(all.map((v) => v.sessionId).sort()).toEqual(['s1', 's2']);
  });

  it('list archived 过滤', async () => {
    const { svc } = makeService([
      row({ id: 1, sessionId: 's1' }),
      row({ id: 2, sessionId: 's2', archived: 1, archivedAt: new Date() }),
    ]);
    const archived = await svc.list('tA', { archived: true });
    expect(archived.map((v) => v.sessionId)).toEqual(['s2']);
    const active = await svc.list('tA', { archived: false });
    expect(active.map((v) => v.sessionId)).toEqual(['s1']);
  });

  it('list 只返回本租户（隔离反测）', async () => {
    const { svc } = makeService([
      row({ id: 1, tenantId: 'tA' }),
      row({ id: 2, tenantId: 'tB' }),
    ]);
    const list = await svc.list('tA');
    expect(list.length).toBe(1);
    expect(list[0].tenantId).toBe('tA');
  });
});
