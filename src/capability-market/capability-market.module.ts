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
import { AiCapabilityCandidateEntity } from '../database/entities/ai-capability-candidate.entity';
import { AiCapabilityVersionEntity } from '../database/entities/ai-capability-version.entity';
import { AiCapabilityEvaluationEntity } from '../database/entities/ai-capability-evaluation.entity';
import { AiCapabilityReviewEntity } from '../database/entities/ai-capability-review.entity';
import { AiCapabilityBindingEntity } from '../database/entities/ai-capability-binding.entity';
import { AiCapabilityAuditEntity } from '../database/entities/ai-capability-audit.entity';
import { CapabilityMarketService } from './capability-market.service';
import { CapabilityMarketController } from './capability-market.controller';

@Module({
  imports: [
    DatabaseModule,
    TypeOrmModule.forFeature([
      AiCapabilityCandidateEntity,
      AiCapabilityVersionEntity,
      AiCapabilityEvaluationEntity,
      AiCapabilityReviewEntity,
      AiCapabilityBindingEntity,
      AiCapabilityAuditEntity,
    ]),
  ],
  controllers: [CapabilityMarketController],
  providers: [CapabilityMarketService],
  exports: [CapabilityMarketService],
})
export class CapabilityMarketModule {}
