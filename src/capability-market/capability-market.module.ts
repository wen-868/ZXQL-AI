/**
 * CapabilityMarketModule — 总台能力市场模块
 * （AI-AGENT-CENTRAL-CAPABILITY-MARKET-01）
 *
 * 职责：注册能力市场控制器与服务，注入六张表的 Repository。
 * 依赖 DatabaseModule（业务库连接 + AI_ENTITIES 已含六个能力市场实体）。
 *
 * 被 GatewayModule 导入（控制器随 Gateway 注册到 NestJS 路由）。
 *
 * 负责人: 阿坚 | 创建日期: 2026-12-01
 */
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DatabaseModule } from '../database/database.module';
// AI-AGENT-CAPABILITY-DISTRIBUTION-01：解析器依赖知识域与个人记忆
import { BrainModule } from '../brain/brain.module';
import { AiCapabilityCandidateEntity } from '../database/entities/ai-capability-candidate.entity';
import { AiCapabilityVersionEntity } from '../database/entities/ai-capability-version.entity';
import { AiCapabilityEvaluationEntity } from '../database/entities/ai-capability-evaluation.entity';
import { AiCapabilityReviewEntity } from '../database/entities/ai-capability-review.entity';
import { AiCapabilityBindingEntity } from '../database/entities/ai-capability-binding.entity';
import { AiCapabilityAuditEntity } from '../database/entities/ai-capability-audit.entity';
import { CapabilityMarketService } from './capability-market.service';
import { CapabilityMarketController } from './capability-market.controller';
// AI-AGENT-CAPABILITY-DISTRIBUTION-01：能力解析器
import { CapabilityResolverService } from './capability-resolver.service';
import { AiCapabilityResolutionEntity } from '../database/entities/ai-capability-resolution.entity';

@Module({
  imports: [
    DatabaseModule,
    // AI-AGENT-CAPABILITY-DISTRIBUTION-01：知识规则域 + 个人记忆能力偏好
    BrainModule,
    TypeOrmModule.forFeature([
      AiCapabilityCandidateEntity,
      AiCapabilityVersionEntity,
      AiCapabilityEvaluationEntity,
      AiCapabilityReviewEntity,
      AiCapabilityBindingEntity,
      AiCapabilityAuditEntity,
      AiCapabilityResolutionEntity,
    ]),
  ],
  controllers: [CapabilityMarketController],
  providers: [CapabilityMarketService, CapabilityResolverService],
  exports: [CapabilityMarketService, CapabilityResolverService],
})
export class CapabilityMarketModule {}
