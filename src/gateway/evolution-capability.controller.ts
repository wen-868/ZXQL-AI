/**
 * EvolutionCapabilityController — E4 Agent 能力包候选（可审核）管理端点
 *
 * 端点（全局前缀 /api，总台/管理员）：
 * - POST /api/admin/evolution/e4/capability-candidates  生成候选（staged + pending_review）
 * - GET  /api/admin/evolution/e4/capability-candidates  查询候选（供人工审核）
 *
 * 旧端点 POST /api/admin/ai-db/e4/train 由 E4DistillationService.train() 统一返回
 * deprecated，不生成模型文件；本控制器提供唯一替代入口。
 *
 * 负责人: AI底座 | 创建日期: 2026-11-29
 */
import {
  Body,
  Controller,
  Get,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { IsBoolean, IsOptional, IsString } from 'class-validator';
import { AdminGuard } from '../tenant/admin-auth.guard';
import { resolveAdminTenantId } from '../tenant/admin-tenant-scope';
import { E4DistillationService } from '../evolution/e4-distillation.service';

export class CreateCapabilityCandidateDto {
  @IsString()
  taskType!: string;

  @IsOptional()
  @IsBoolean()
  force?: boolean;

  @IsOptional()
  @IsString()
  tenantId?: string;
}

@UseGuards(AdminGuard)
@Controller('admin/evolution/e4')
export class EvolutionCapabilityController {
  constructor(private readonly e4: E4DistillationService) {}

  /** 生成 Agent 能力包候选：确定性拼装 + 去实例化 + staged 落库 */
  @Post('capability-candidates')
  async createCandidate(
    @Req() req: Request,
    @Body() dto: CreateCapabilityCandidateDto,
  ) {
    // 与旧 E4 端点同一租户口径：商户锁本租户，平台须显式指定目标租户。
    const tenantId = resolveAdminTenantId(req, dto.tenantId);
    return await this.e4.produceCapabilityCandidate(dto.taskType ?? '', {
      force: dto.force ?? false,
      tenantId,
    });
  }

  /** 候选列表（人工审核入口；无模型文件、无自动激活） */
  @Get('capability-candidates')
  async listCandidates(
    @Req() req: Request,
    @Query('taskType') taskType?: string,
    @Query('tenantId') tenantId?: string,
  ) {
    const resolved = resolveAdminTenantId(req, tenantId);
    return await this.e4.listCapabilityCandidates(taskType, resolved);
  }
}
