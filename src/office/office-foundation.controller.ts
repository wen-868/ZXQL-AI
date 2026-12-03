import {
  BadRequestException,
  Body,
  Controller,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { AuditLogger } from '../bridge/audit-logger';
import { AdminGuard, getAdminIdentity } from '../tenant/admin-auth.guard';
import { OfficeFoundationService } from './office-foundation.service';
import { OfficeWebQueryService } from './office-web-query.service';
import { OfficeError } from './office.types';
import type {
  OfficeContext,
  OfficeExcelAnalyzeRequest,
  OfficeResult,
  OfficeWebQueryRequest,
} from './office.types';

type OfficeBody = OfficeExcelAnalyzeRequest &
  OfficeWebQueryRequest & {
    tenantId?: string;
    sessionId?: string;
    requestId?: string;
  };

/**
 * OfficeFoundationController — AI 办公 P0 的 HTTP 最小入口
 *
 * 鉴权：AdminGuard（商家 JWT 管理员角色或平台 JWT）。
 * 隔离：商家只能用自己 JWT 的 tenantId；平台必须在 body 显式给目标 tenantId。
 * 缺失 tenant/user 一律 fail-closed（400），不落默认租户。
 */
@Controller('office')
@UseGuards(AdminGuard)
export class OfficeFoundationController {
  constructor(
    private readonly excel: OfficeFoundationService,
    private readonly web: OfficeWebQueryService,
    private readonly auditLogger: AuditLogger,
  ) {}

  @Post('excel/analyze')
  async analyzeExcel(
    @Body() body: OfficeBody,
    @Req() req: Request,
  ): Promise<OfficeResult> {
    const ctx = this.context(req, body);
    const started = Date.now();
    try {
      const result = this.excel.analyzeExcel(body, ctx);
      await Promise.resolve();
      this.recordAudit(result, ctx, Date.now() - started);
      return result;
    } catch (err) {
      this.recordFailure(
        'office.excel.analyze',
        ctx,
        err,
        Date.now() - started,
      );
      throw this.toHttp(err);
    }
  }

  @Post('web/query')
  async queryWeb(
    @Body() body: OfficeBody,
    @Req() req: Request,
  ): Promise<OfficeResult> {
    const ctx = this.context(req, body);
    const started = Date.now();
    try {
      const result = await this.web.query(body, ctx);
      this.recordAudit(result, ctx, Date.now() - started);
      return result;
    } catch (err) {
      this.recordFailure('office.web.query', ctx, err, Date.now() - started);
      throw this.toHttp(err);
    }
  }

  /** 只在服务端从验签身份取 tenant/user；商家 body.tenantId 永远被忽略 */
  private context(req: Request, body: OfficeBody): OfficeContext {
    const identity = getAdminIdentity(req);
    const bodyTenant =
      body && typeof body.tenantId === 'string' ? body.tenantId.trim() : '';
    const tenantId =
      identity.identityType === 'merchant'
        ? (identity.tenantId ?? '').trim()
        : bodyTenant;
    if (!tenantId) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'missing_context',
        message:
          identity.identityType === 'merchant'
            ? '商家身份缺少 tenantId'
            : '平台身份必须在请求体提供目标 tenantId',
      });
    }
    const userId = String(identity.userId ?? '').trim();
    if (!userId) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'missing_context',
        message: '缺少 userId：办公能力拒绝无用户上下文执行',
      });
    }
    return {
      tenantId,
      userId,
      sessionId:
        typeof body?.sessionId === 'string' ? body.sessionId : undefined,
      requestId:
        typeof body?.requestId === 'string' ? body.requestId : undefined,
    };
  }

  private toHttp(err: unknown): unknown {
    if (err instanceof OfficeError) {
      return new BadRequestException({
        statusCode: 400,
        code: err.code,
        message: err.message,
      });
    }
    return err;
  }

  private recordAudit(
    result: OfficeResult,
    ctx: OfficeContext,
    durationMs: number,
  ): void {
    this.auditLogger.logToolExecution({
      toolName: 'office.foundation',
      category: 'report',
      isWriteOperation: result.audit.action === 'export',
      success: true,
      durationMs,
      args: {
        action: result.audit.action,
        source: result.audit.source,
        rows: result.table.rowCount,
        columns: result.table.columnCount,
        files: result.files.length,
        citations: result.citations.length,
      },
      context: {
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        requestId: ctx.requestId,
      },
    });
  }

  private recordFailure(
    toolName: string,
    ctx: OfficeContext,
    err: unknown,
    durationMs: number,
  ): void {
    this.auditLogger.logToolExecution({
      toolName,
      category: 'report',
      isWriteOperation: false,
      success: false,
      durationMs,
      error: err instanceof Error ? err.message : String(err),
      args: {},
      context: { tenantId: ctx.tenantId, userId: ctx.userId },
    });
  }
}
