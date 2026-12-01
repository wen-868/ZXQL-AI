/**
 * SessionArchiveService — 会话归档管理（归档/恢复/软删/恢复删除/重命名）
 *
 * 职责（AI-SESSION-ARCHIVE-MANAGEMENT-01）：
 * 1. 归档：archived=1 + archived_at，可恢复
 * 2. 恢复：archived=0 + archived_at=NULL
 * 3. 软删：deleted=1 + deleted_at（**不物理删**，可恢复）
 * 4. 恢复删除：deleted=0 + deleted_at=NULL，回到删除前归档态
 * 5. 重命名：title 归一化（trim，1..200 字符）
 *
 * 状态机（fail-closed）：
 * - deleted=1 的会话只允许 undelete/get(includeDeleted)，其余动作一律 409
 * - 重复动作幂等：不改时间戳、不改状态，返回 idempotent=true
 * - 会话不存在或不属于该租户：404（不泄漏跨租户存在性）
 *
 * 隔离铁律：所有读写按 (tenantId, sessionId) 双维定位，tenantId 强制必填，
 * 查询条件永远带 tenantId —— 跨租户请求在 SQL 层即查不到，绝不串租户。
 *
 * 负责人: 阿洲(AI底座) | 创建日期: 2026-12-01
 */
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AiSessionArchiveEntity } from '../database/entities/ai-session-archive.entity';
import { aiError } from '../common/ai-errors';

/** 会话归档动作 */
export type SessionArchiveAction =
  'archive' | 'restore' | 'delete' | 'undelete' | 'rename';

/** 会话归档状态 */
export type SessionArchiveState = 'active' | 'archived' | 'deleted';

/** 对外视图（不直接暴露实体，避免把 messages_json 等大字段带出） */
export interface SessionArchiveView {
  sessionId: string;
  tenantId: string;
  title: string | null;
  state: SessionArchiveState;
  archived: boolean;
  deleted: boolean;
  archivedAt: Date | null;
  deletedAt: Date | null;
  updatedAt: Date | null;
}

/** 状态变更结果 */
export interface SessionArchiveMutation {
  success: true;
  action: SessionArchiveAction;
  /** 本次调用是否真的改了状态（false = 幂等 no-op） */
  changed: boolean;
  /** 是否为重复操作被幂等吸收 */
  idempotent: boolean;
  session: SessionArchiveView;
}

/** 列表选项 */
export interface SessionArchiveListOptions {
  /** 是否包含已软删（默认 false） */
  includeDeleted?: boolean;
  /** 归档过滤：true=只看已归档，false=只看未归档，undefined=全部 */
  archived?: boolean;
  /** 返回条数上限（默认 50，最多 200） */
  limit?: number;
}

/** 标题最大长度 */
const MAX_TITLE_LENGTH = 200;

@Injectable()
export class SessionArchiveService {
  private readonly logger = new Logger(SessionArchiveService.name);

  constructor(
    @InjectRepository(AiSessionArchiveEntity)
    private readonly repo: Repository<AiSessionArchiveEntity>,
  ) {}

  // ── 内部工具 ─────────────────────────────────────────────────

  /** 按 (tenantId, sessionId) 取最新一条归档行；查不到返回 null */
  private async findRow(
    tenantId: string,
    sessionId: string,
  ): Promise<AiSessionArchiveEntity | null> {
    if (!tenantId) {
      throw new BadRequestException('session-archive: tenantId 必填');
    }
    if (!sessionId) {
      throw new BadRequestException('session-archive: sessionId 必填');
    }
    return this.repo.findOne({
      where: { tenantId, sessionId },
      order: { id: 'DESC' },
    });
  }

  /** 取行，不存在抛 404（不区分「无此会话」与「不属本租户」） */
  private async requireRow(
    tenantId: string,
    sessionId: string,
  ): Promise<AiSessionArchiveEntity> {
    const row = await this.findRow(tenantId, sessionId);
    if (!row) {
      throw new NotFoundException({
        statusCode: 404,
        message: '会话归档不存在',
        detail: `tenant=${tenantId} session=${sessionId}`,
      });
    }
    return row;
  }

  /** 已软删会话上的非法动作 → 409 */
  private deletedConflict(action: string): ConflictException {
    return new ConflictException({
      statusCode: 409,
      ...aiError('AI_012', {
        detail: `会话已软删，不能执行「${action}」；请先恢复删除（undelete）`,
      }),
    });
  }

  /** 标题归一化：trim 后必须 1..200 字符 */
  private normalizeTitle(title: unknown): string {
    if (typeof title !== 'string') {
      throw new BadRequestException({
        statusCode: 400,
        message: '标题不合法',
        detail: 'title 必须是字符串',
      });
    }
    const trimmed = title.trim();
    if (!trimmed) {
      throw new BadRequestException({
        statusCode: 400,
        message: '标题不合法',
        detail: 'title 不能为空',
      });
    }
    if (trimmed.length > MAX_TITLE_LENGTH) {
      throw new BadRequestException({
        statusCode: 400,
        message: '标题不合法',
        detail: `title 长度超过 ${MAX_TITLE_LENGTH} 字符`,
      });
    }
    return trimmed;
  }

  /** 实体 → 视图 */
  private view(row: AiSessionArchiveEntity): SessionArchiveView {
    const deleted = Number(row.deleted) === 1;
    const archived = Number(row.archived) === 1;
    return {
      sessionId: row.sessionId,
      tenantId: row.tenantId,
      title: row.title ?? null,
      state: deleted ? 'deleted' : archived ? 'archived' : 'active',
      archived,
      deleted,
      archivedAt: row.archivedAt ?? null,
      deletedAt: row.deletedAt ?? null,
      updatedAt: row.updatedAt ?? null,
    };
  }

  // ── 读 ───────────────────────────────────────────────────────

  /** 取单个会话归档视图；已软删的默认按 404 处理 */
  async get(
    tenantId: string,
    sessionId: string,
    opts: { includeDeleted?: boolean } = {},
  ): Promise<SessionArchiveView> {
    const row = await this.findRow(tenantId, sessionId);
    if (!row) {
      throw new NotFoundException({
        statusCode: 404,
        message: '会话归档不存在',
        detail: `tenant=${tenantId} session=${sessionId}`,
      });
    }
    if (Number(row.deleted) === 1 && !opts.includeDeleted) {
      throw new NotFoundException({
        statusCode: 404,
        message: '会话归档不存在',
        detail: `tenant=${tenantId} session=${sessionId}`,
      });
    }
    return this.view(row);
  }

  /** 列表：默认排除已软删 */
  async list(
    tenantId: string,
    opts: SessionArchiveListOptions = {},
  ): Promise<SessionArchiveView[]> {
    if (!tenantId) {
      throw new BadRequestException('session-archive: tenantId 必填');
    }
    const take = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
    // 查询条件只带 tenantId（租户隔离），软删/归档过滤在读后判定，
    // 保证「跨租户查不到」是 SQL 层约束，而不是应用层补救。
    const rows = await this.repo.find({
      where: { tenantId },
      order: { id: 'DESC' },
      take,
    });
    return rows
      .filter((r) => (opts.includeDeleted ? true : Number(r.deleted) !== 1))
      .filter((r) =>
        opts.archived === undefined
          ? true
          : (Number(r.archived) === 1) === opts.archived,
      )
      .map((r) => this.view(r));
  }

  // ── 写 ───────────────────────────────────────────────────────

  /** 归档：已归档则幂等返回，不刷新 archived_at */
  async archive(
    tenantId: string,
    sessionId: string,
  ): Promise<SessionArchiveMutation> {
    const row = await this.requireRow(tenantId, sessionId);
    if (Number(row.deleted) === 1) throw this.deletedConflict('归档');
    if (Number(row.archived) === 1) {
      return {
        success: true,
        action: 'archive',
        changed: false,
        idempotent: true,
        session: this.view(row),
      };
    }
    row.archived = 1;
    row.archivedAt = new Date();
    await this.repo.save(row);
    this.logger.log(`会话归档：tenant=${tenantId} session=${sessionId}`);
    return {
      success: true,
      action: 'archive',
      changed: true,
      idempotent: false,
      session: this.view(row),
    };
  }

  /** 恢复（取消归档）：未归档则幂等返回 */
  async restore(
    tenantId: string,
    sessionId: string,
  ): Promise<SessionArchiveMutation> {
    const row = await this.requireRow(tenantId, sessionId);
    if (Number(row.deleted) === 1) throw this.deletedConflict('恢复归档');
    if (Number(row.archived) !== 1) {
      return {
        success: true,
        action: 'restore',
        changed: false,
        idempotent: true,
        session: this.view(row),
      };
    }
    row.archived = 0;
    row.archivedAt = null;
    await this.repo.save(row);
    this.logger.log(`会话恢复归档：tenant=${tenantId} session=${sessionId}`);
    return {
      success: true,
      action: 'restore',
      changed: true,
      idempotent: false,
      session: this.view(row),
    };
  }

  /** 软删：已删则幂等返回，不刷新 deleted_at */
  async softDelete(
    tenantId: string,
    sessionId: string,
  ): Promise<SessionArchiveMutation> {
    const row = await this.requireRow(tenantId, sessionId);
    if (Number(row.deleted) === 1) {
      return {
        success: true,
        action: 'delete',
        changed: false,
        idempotent: true,
        session: this.view(row),
      };
    }
    row.deleted = 1;
    row.deletedAt = new Date();
    await this.repo.save(row);
    this.logger.log(`会话软删：tenant=${tenantId} session=${sessionId}`);
    return {
      success: true,
      action: 'delete',
      changed: true,
      idempotent: false,
      session: this.view(row),
    };
  }

  /** 恢复删除：未删则幂等返回；恢复后回到删除前的归档态 */
  async undelete(
    tenantId: string,
    sessionId: string,
  ): Promise<SessionArchiveMutation> {
    const row = await this.requireRow(tenantId, sessionId);
    if (Number(row.deleted) !== 1) {
      return {
        success: true,
        action: 'undelete',
        changed: false,
        idempotent: true,
        session: this.view(row),
      };
    }
    row.deleted = 0;
    row.deletedAt = null;
    await this.repo.save(row);
    this.logger.log(`会话恢复删除：tenant=${tenantId} session=${sessionId}`);
    return {
      success: true,
      action: 'undelete',
      changed: true,
      idempotent: false,
      session: this.view(row),
    };
  }

  /** 重命名：同标题幂等返回；已软删会话拒绝 */
  async rename(
    tenantId: string,
    sessionId: string,
    title: unknown,
  ): Promise<SessionArchiveMutation> {
    const row = await this.requireRow(tenantId, sessionId);
    if (Number(row.deleted) === 1) throw this.deletedConflict('重命名');
    const next = this.normalizeTitle(title);
    if ((row.title ?? null) === next) {
      return {
        success: true,
        action: 'rename',
        changed: false,
        idempotent: true,
        session: this.view(row),
      };
    }
    row.title = next;
    await this.repo.save(row);
    this.logger.log(
      `会话重命名：tenant=${tenantId} session=${sessionId} title=${next}`,
    );
    return {
      success: true,
      action: 'rename',
      changed: true,
      idempotent: false,
      session: this.view(row),
    };
  }
}
