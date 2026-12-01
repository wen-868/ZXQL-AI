/**
 * CapabilityMarketController — 总台能力市场管理端点
 * （AI-AGENT-CENTRAL-CAPABILITY-MARKET-01）
 *
 * 端点（全局前缀 /api，全部经 AdminGuard 授权，写动作无匿名入口）：
 * - POST /api/admin/capability-market/candidates                创建候选
 * - GET  /api/admin/capability-market/candidates                候选列表
 * - GET  /api/admin/capability-market/candidates/:id            候选详情（含全链路）
 * - POST /api/admin/capability-market/candidates/:id/transition 候选状态迁移
 * - POST /api/admin/capability-market/versions                  创建版本
 * - POST /api/admin/capability-market/versions/:id/transition   版本状态迁移
 * - POST /api/admin/capability-market/evaluations               记录评测
 * - POST /api/admin/capability-market/reviews                   人工审核
 * - POST /api/admin/capability-market/bindings                  绑定
 * - POST /api/admin/capability-market/bindings/:id/revoke       解绑
 * - GET  /api/admin/capability-market/bindings/resolve          按作用域解析可分发能力
 * - GET  /api/admin/capability-market/audit                     审计链查询
 *
 * 租户口径：一律经 resolveAdminTenantId（只认 JWT，商户锁本租户、
 * 平台必须显式指定 tenantId），不接受请求体自报。
 * 操作者：一律经 getAdminIdentity 取，禁止落 0/空。
 * 审计链：每个写动作在控制器生成 auditTraceId，服务层写入并回写到业务行与响应。
 *
 * 负责人: 阿坚 | 创建日期: 2026-12-01
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import { AdminGuard, getAdminIdentity } from '../tenant/admin-auth.guard';
import { resolveAdminTenantId } from '../tenant/admin-tenant-scope';
import { aiError } from '../common/ai-errors';
import {
  CAPABILITY_CANDIDATE_STATUSES,
  CAPABILITY_SOURCE_KINDS,
} from '../database/entities/ai-capability-candidate.entity';
import { CAPABILITY_VERSION_STATUSES } from '../database/entities/ai-capability-version.entity';
import { CAPABILITY_REVIEW_DECISIONS } from '../database/entities/ai-capability-review.entity';
import { CAPABILITY_BIND_TYPES } from '../database/entities/ai-capability-binding.entity';
import { CapabilityMarketService } from './capability-market.service';
import {
  CapabilityResolverService,
  type CapabilityResolution,
} from './capability-resolver.service';

export class CreateCandidateDto {
  @IsString()
  capabilityKey!: string;

  @IsString()
  displayName!: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsIn(CAPABILITY_SOURCE_KINDS)
  sourceKind!: string;

  @IsOptional()
  @IsString()
  sourceRef?: string;

  @IsOptional()
  @IsObject()
  sourceDetail?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  tenantId?: string;
}

export class TransitionCandidateDto {
  @IsIn(CAPABILITY_CANDIDATE_STATUSES)
  status!: string;

  @IsOptional()
  @IsString()
  reason?: string;

  @IsOptional()
  @IsString()
  tenantId?: string;
}

export class CreateVersionDto {
  @IsInt()
  @Min(1)
  candidateId!: number;

  @IsString()
  version!: string;

  @IsObject()
  spec!: Record<string, unknown>;

  @IsOptional()
  @IsIn(CAPABILITY_SOURCE_KINDS)
  sourceKind?: string;

  @IsOptional()
  @IsString()
  sourceRef?: string;

  @IsOptional()
  @IsString()
  tenantId?: string;
}

export class TransitionVersionDto {
  @IsIn(CAPABILITY_VERSION_STATUSES)
  status!: string;

  @IsOptional()
  @IsString()
  tenantId?: string;
}

export class RecordEvaluationDto {
  @IsInt()
  @Min(1)
  candidateId!: number;

  @IsInt()
  @Min(1)
  versionId!: number;

  @IsString()
  datasetKey!: string;

  /** 固定集内容（服务端据此计算 datasetHash，不接受自报 hash） */
  datasetContent!: unknown;

  @IsInt()
  @Min(0)
  caseTotal!: number;

  @IsInt()
  @Min(0)
  casePassed!: number;

  @IsInt()
  @Min(0)
  caseFailed!: number;

  @IsNumber()
  successRate!: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  permissionViolations?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  p95LatencyMs?: number;

  @IsOptional()
  @IsNumber()
  avgCostUsd?: number;

  @IsOptional()
  @IsNumber()
  maxCostUsdPerCase?: number;

  @IsOptional()
  @IsArray()
  resultDetail?: Record<string, unknown>[];

  @IsOptional()
  @IsString()
  tenantId?: string;
}

export class ReviewDto {
  @IsInt()
  @Min(1)
  candidateId!: number;

  @IsInt()
  @Min(1)
  versionId!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  evaluationId?: number;

  @IsIn(CAPABILITY_REVIEW_DECISIONS)
  decision!: string;

  @IsOptional()
  @IsString()
  reason?: string;

  @IsOptional()
  @IsString()
  tenantId?: string;
}

export class BindDto {
  @IsInt()
  @Min(1)
  candidateId!: number;

  @IsInt()
  @Min(1)
  versionId!: number;

  @IsIn(CAPABILITY_BIND_TYPES)
  bindType!: string;

  @IsString()
  bindTarget!: string;

  @IsOptional()
  @IsString()
  tenantId?: string;
}

@UseGuards(AdminGuard)
@Controller('admin/capability-market')
export class CapabilityMarketController {
  constructor(
    private readonly market: CapabilityMarketService,
    private readonly resolver: CapabilityResolverService,
  ) {}

  /** 从守卫身份取操作者（缺失即 403，防绕过守卫直调控制器方法） */
  private operatorOf(req: Request): { id: string; name: string } {
    const identity = getAdminIdentity(req);
    // userId 必须是正整数：0 / NaN / 空串都视为"无操作者"，
    // 否则会写出 operator_id='0' 这种无法追溯到人的审计行。
    const rawId = Number(identity.userId);
    if (!Number.isInteger(rawId) || rawId <= 0) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', {
          detail: `管理端身份缺少有效 userId（收到 ${String(identity.userId)}），无法记录操作者`,
        }),
      });
    }
    const id = String(rawId);
    return { id, name: String(identity.username ?? '').trim() || id };
  }

  // ─────────────────────── 候选 ───────────────────────

  @Post('candidates')
  async createCandidate(@Req() req: Request, @Body() dto: CreateCandidateDto) {
    const tenantId = resolveAdminTenantId(req, dto.tenantId);
    const auditTraceId = this.market.newAuditTraceId();
    const operator = this.operatorOf(req);
    const saved = await this.market.createCandidate(tenantId, dto, {
      auditTraceId,
      operator,
      sourceKind: dto.sourceKind,
      sourceRef: dto.sourceRef ?? null,
    });
    return { auditTraceId, candidate: saved };
  }

  @Get('candidates')
  async listCandidates(
    @Req() req: Request,
    @Query('tenantId') tenantId?: string,
    @Query('status') status?: string,
    @Query('sourceKind') sourceKind?: string,
    @Query('limit') limit?: string,
  ) {
    const resolved = resolveAdminTenantId(req, tenantId);
    const rows = await this.market.listCandidates(resolved, {
      status,
      sourceKind,
      limit: Number(limit ?? 50),
    });
    return { total: rows.length, records: rows };
  }

  @Get('candidates/:id')
  async getCandidateDetail(
    @Req() req: Request,
    @Param('id') id: string,
    @Query('tenantId') tenantId?: string,
  ) {
    const resolved = resolveAdminTenantId(req, tenantId);
    const candidateId = Number(id);
    if (!Number.isInteger(candidateId) || candidateId <= 0) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', { detail: `候选ID非法：${id}` }),
      });
    }
    return await this.market.getCandidateDetail(resolved, candidateId);
  }

  @Post('candidates/:id/transition')
  async transitionCandidate(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: TransitionCandidateDto,
  ) {
    const tenantId = resolveAdminTenantId(req, dto.tenantId);
    const candidateId = Number(id);
    if (!Number.isInteger(candidateId) || candidateId <= 0) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', { detail: `候选ID非法：${id}` }),
      });
    }
    const auditTraceId = this.market.newAuditTraceId();
    const operator = this.operatorOf(req);
    const saved = await this.market.transitionCandidate(
      tenantId,
      candidateId,
      dto.status,
      { auditTraceId, operator },
      dto.reason,
    );
    return { auditTraceId, candidate: saved };
  }

  // ─────────────────────── 版本 ───────────────────────

  @Post('versions')
  async createVersion(@Req() req: Request, @Body() dto: CreateVersionDto) {
    const tenantId = resolveAdminTenantId(req, dto.tenantId);
    const auditTraceId = this.market.newAuditTraceId();
    const operator = this.operatorOf(req);
    const saved = await this.market.createVersion(tenantId, dto, {
      auditTraceId,
      operator,
      sourceKind: dto.sourceKind,
      sourceRef: dto.sourceRef ?? null,
    });
    return { auditTraceId, version: saved };
  }

  @Post('versions/:id/transition')
  async transitionVersion(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: TransitionVersionDto,
  ) {
    const tenantId = resolveAdminTenantId(req, dto.tenantId);
    const versionId = Number(id);
    if (!Number.isInteger(versionId) || versionId <= 0) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', { detail: `版本ID非法：${id}` }),
      });
    }
    const auditTraceId = this.market.newAuditTraceId();
    const operator = this.operatorOf(req);
    const saved = await this.market.transitionVersion(
      tenantId,
      versionId,
      dto.status,
      {
        auditTraceId,
        operator,
      },
    );
    return { auditTraceId, version: saved };
  }

  // ─────────────────────── 评测 ───────────────────────

  @Post('evaluations')
  async recordEvaluation(
    @Req() req: Request,
    @Body() dto: RecordEvaluationDto,
  ) {
    const tenantId = resolveAdminTenantId(req, dto.tenantId);
    const auditTraceId = this.market.newAuditTraceId();
    const operator = this.operatorOf(req);
    const saved = await this.market.recordEvaluation(tenantId, dto, {
      auditTraceId,
      operator,
    });
    return { auditTraceId, evaluation: saved };
  }

  // ─────────────────────── 审核 ───────────────────────

  @Post('reviews')
  async review(@Req() req: Request, @Body() dto: ReviewDto) {
    const tenantId = resolveAdminTenantId(req, dto.tenantId);
    const auditTraceId = this.market.newAuditTraceId();
    const operator = this.operatorOf(req);
    const saved = await this.market.review(tenantId, dto, {
      auditTraceId,
      operator,
    });
    return { auditTraceId, review: saved };
  }

  // ─────────────────────── 绑定 ───────────────────────

  @Post('bindings')
  async bind(@Req() req: Request, @Body() dto: BindDto) {
    const tenantId = resolveAdminTenantId(req, dto.tenantId);
    const auditTraceId = this.market.newAuditTraceId();
    const operator = this.operatorOf(req);
    const saved = await this.market.bind(tenantId, dto, {
      auditTraceId,
      operator,
    });
    return { auditTraceId, binding: saved };
  }

  @Post('bindings/:id/revoke')
  async revokeBinding(
    @Req() req: Request,
    @Param('id') id: string,
    @Query('tenantId') tenantId?: string,
  ) {
    const resolved = resolveAdminTenantId(req, tenantId);
    const bindingId = Number(id);
    if (!Number.isInteger(bindingId) || bindingId <= 0) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', { detail: `绑定ID非法：${id}` }),
      });
    }
    const auditTraceId = this.market.newAuditTraceId();
    const operator = this.operatorOf(req);
    const saved = await this.market.revokeBinding(resolved, bindingId, {
      auditTraceId,
      operator,
    });
    return { auditTraceId, binding: saved };
  }

  @Get('bindings/resolve')
  async resolve(
    @Req() req: Request,
    @Query('bindType') bindType?: string,
    @Query('bindTarget') bindTarget?: string,
    @Query('tenantId') tenantId?: string,
  ) {
    const resolved = resolveAdminTenantId(req, tenantId);
    if (!bindType || !bindTarget) {
      throw new BadRequestException({
        statusCode: 400,
        ...aiError('AI_010', { detail: 'bindType 与 bindTarget 必填' }),
      });
    }
    const records = await this.market.resolveForTarget(
      resolved,
      bindType,
      bindTarget,
    );
    return { total: records.length, records };
  }

  /**
   * 运行时能力解析（五层合并 + 审计快照）
   *
   * GET /api/admin/capability-market/resolve-capabilities?tenantId=&employeeId=&dryRun=
   *
   * 层次：中央(0) < 知识(5) < 租户(10) < 员工(20) < 记忆(30)；
   * 返回合并后的能力清单、被禁用项、版本引用与跳过原因。
   */
  @Get('resolve-capabilities')
  async resolveCapabilities(
    @Req() req: Request,
    @Query('tenantId') tenantId?: string,
    @Query('employeeId') employeeId?: string,
    @Query('dryRun') dryRun?: string,
  ): Promise<CapabilityResolution> {
    const resolved = resolveAdminTenantId(req, tenantId);
    return this.resolver.resolve(resolved, employeeId, {
      dryRun: dryRun === '1' || dryRun === 'true',
    });
  }

  // ─────────────────────── 审计链 ───────────────────────

  @Get('audit')
  async listAudit(
    @Req() req: Request,
    @Query('tenantId') tenantId?: string,
    @Query('auditTraceId') auditTraceId?: string,
    @Query('entityType') entityType?: string,
    @Query('entityId') entityId?: string,
    @Query('limit') limit?: string,
  ) {
    const resolved = resolveAdminTenantId(req, tenantId);
    const rows = await this.market.listAudit(resolved, {
      auditTraceId,
      entityType,
      entityId: entityId != null ? Number(entityId) : undefined,
      limit: Number(limit ?? 100),
    });
    return { total: rows.length, records: rows };
  }
}
