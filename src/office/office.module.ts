import { Module } from '@nestjs/common';
import { BridgeModule } from '../bridge/bridge.module';
import { OfficeFoundationController } from './office-foundation.controller';
import { OfficeFoundationService } from './office-foundation.service';
import { OfficeWebQueryService } from './office-web-query.service';

/**
 * OfficeModule — AI 办公 P0 原生能力
 *
 * 只做 AI 底座能力，不复制业务工作台页面。
 * 搜索 provider 不内置：未配置时 Web 查询 fail-closed（不伪造来源）。
 */
@Module({
  imports: [BridgeModule],
  controllers: [OfficeFoundationController],
  providers: [OfficeFoundationService, OfficeWebQueryService],
  exports: [OfficeFoundationService, OfficeWebQueryService],
})
export class OfficeModule {}
