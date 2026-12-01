/**
 * BrainModule — 大脑引擎模块
 *
 * 注册 Brain Engine 的三个核心服务：
 * - ContextBuilder：上下文组装
 * - MemoryManager：对话记忆（Redis）
 * - Orchestrator：Agent Loop 编排器
 *
 * 依赖模块：
 * - ProvidersModule（ProviderFactory）
 * - ToolsModule（ToolRegistry + ToolExecutor）
 * - BridgeModule（AuditLogger）
 * - TenantModule（AiConfigService + TenantContext）
 *
 * 负责人: 凌舟(AI协助) | 创建日期: 2026-08-01
 */
import { Module } from '@nestjs/common';
import { ProvidersModule } from '../providers/providers.module';
import { ToolsModule } from '../tools/tools.module';
import { BridgeModule } from '../bridge/bridge.module';
import { TenantModule } from '../tenant/tenant.module';
import { RagModule } from '../rag/rag.module';
import { ContextBuilder } from './context-builder.service';
import { MemoryManager } from './memory-manager.service';
import { Orchestrator } from './orchestrator.service';
import { ConfirmationService } from './confirmation.service';
import { WriteConfirmPipelineService } from './write-confirm-pipeline.service';
import { WriteGuardService } from './write-guard.service';
// AI-P2-4-TELEMETRY-PIPELINE：三通道审计/会话/用量/计费统一遥测管线（唯一实例）
import { TelemetryPipelineService } from './telemetry-pipeline.service';
import { StructuredExtractor } from './extraction/structured-extractor';
import { McpTokenService } from './mcp/mcp-token.service';
import { McpServerService } from './mcp/mcp-server.service';
import { RollbackExecutorService } from './rollback-executor.service';
import { CheckpointerService } from './graph/checkpointer.service';
import { GraphExecutorService } from './graph/graph-executor.service';
import { ReviewTaskService } from './review/review-task.service';
import { ProviderRouterService } from './router/provider-router.service';
import { EvidenceLedgerService } from './evidence/evidence-ledger.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AiReviewTaskEntity } from '../database/entities/ai-review-task.entity';
import { AiLtmProfileEntity } from '../database/entities/ai-ltm-profile.entity';
import { AiLtmEpisodicEntity } from '../database/entities/ai-ltm-episodic.entity';
import { AiLtmArchivalEntity } from '../database/entities/ai-ltm-archival.entity';
import { LongTermMemoryService } from './memory/long-term-memory.service';
import { AiLearningLogEntity } from '../database/entities/ai-learning-log.entity';
import { LearningService } from './learning/learning.service';
import { LearningLoopService } from './learning/learning-loop.service';
import { PersonalMemoryService } from './memory/personal-memory.service';
import { AiLearningExperienceEntity } from '../database/entities/ai-learning-experience.entity';
import { AiEvolutionEntity } from '../database/entities/ai-evolution.entity';
import { EvolutionService } from './evolution/evolution.service';
import { McpTokenEntity } from '../database/entities/mcp-token.entity';
import { CommonModule } from '../common/common.module';
import { AiSessionArchiveEntity } from '../database/entities/ai-session-archive.entity';
import { AiExecutionPlanEntity } from '../database/entities/ai-execution-plan.entity';
import { EvolutionModule } from '../evolution/evolution.module';
import { AiDbModule } from '../database/ai-db.module';
import { PlatformAiConfigEntity } from '../database/entities/platform-ai-config.entity';
import { EvolutionAutonomyScheduler } from './evolution-autonomy.scheduler';
import { AnswerSelfCheckService } from './answer-self-check.service';
import { KnowledgeRulesService } from './knowledge-rules.service';
import { EmployeeModule } from '../brain/employee/employee.module';
import { EmployeeTaskBridge } from './employee/employee-task-bridge.service';
// AI-P1-3：文档问答执行桥（把 tools 叶子 DocAskRunner 接到 ProviderRouter；
//   方向=Brain→Tools 合法依赖；若反向（工具注入 ProviderRouterService）则成环——
//   R101-AI-47 实测踩过的坑，本桥是该教训的正解复用）
import { DocAskBridge } from './doc-ask-bridge.service';
import { PlannerService } from './agent/planner.service';
import { SelfHealLoopService } from './agent/self-heal-loop.service';
import { TaskRunnerService } from './agent/task-runner.service';
import { AgentEngineService } from './agent/agent-engine.service';
import { V2HandleService } from './v2/v2-handle.service';
import { ReportService } from './v2/report.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      AiReviewTaskEntity,
      AiLtmProfileEntity,
      AiLtmEpisodicEntity,
      AiLtmArchivalEntity,
      AiLearningLogEntity,
      AiLearningExperienceEntity,
      AiEvolutionEntity,
      McpTokenEntity,
      AiSessionArchiveEntity,
      AiExecutionPlanEntity,
      PlatformAiConfigEntity,
    ]),
    ProvidersModule,
    ToolsModule,
    BridgeModule,
    TenantModule,
    RagModule,
    EvolutionModule,
    AiDbModule,
    CommonModule,
    EmployeeModule,
  ],
  providers: [
    ContextBuilder,
    MemoryManager,
    TelemetryPipelineService,
    Orchestrator,
    ConfirmationService,
    WriteConfirmPipelineService,
    WriteGuardService,
    StructuredExtractor,
    McpTokenService,
    McpServerService,
    RollbackExecutorService,
    CheckpointerService,
    GraphExecutorService,
    ReviewTaskService,
    ProviderRouterService,
    EvidenceLedgerService,
    LongTermMemoryService,
    PersonalMemoryService,
    LearningService,
    LearningLoopService,
    EvolutionService,
    PlannerService,
    SelfHealLoopService,
    TaskRunnerService,
    AgentEngineService,
    V2HandleService,
    ReportService,
    EvolutionAutonomyScheduler,
    AnswerSelfCheckService,
    EmployeeTaskBridge,
    // AI-P1-3：注册文档问答执行器到 tools 叶子 holder（onModuleInit 时机）
    DocAskBridge,
    KnowledgeRulesService,
  ],
  exports: [
    Orchestrator,
    MemoryManager,
    ConfirmationService,
    WriteGuardService,
    StructuredExtractor,
    McpTokenService,
    McpServerService,
    RollbackExecutorService,
    CheckpointerService,
    GraphExecutorService,
    ReviewTaskService,
    ProviderRouterService,
    EvidenceLedgerService,
    LongTermMemoryService,
    PersonalMemoryService,
    LearningService,
    LearningLoopService,
    EvolutionService,
    PlannerService,
    SelfHealLoopService,
    TaskRunnerService,
    AgentEngineService,
    V2HandleService,
    ReportService,
    // AI-AGENT-CAPABILITY-DISTRIBUTION-01：知识层能力解析（知识规则域）
    KnowledgeRulesService,
  ],
})
export class BrainModule {}
