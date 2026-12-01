/**
 * EvolutionCapabilityController 租户口径测试（AI-AGENT-E4-LEGACY-ALIGN-01）
 */
/* eslint-disable @typescript-eslint/unbound-method -- jest mock assertions */
import { BadRequestException } from '@nestjs/common';
import type { Request } from 'express';
import { E4DistillationService } from './e4-distillation.service';
import { EvolutionCapabilityController } from '../gateway/evolution-capability.controller';

function reqOf(identity: Record<string, unknown>): Request {
  return { adminIdentity: identity } as unknown as Request;
}

function makeController() {
  const e4 = {
    produceCapabilityCandidate: jest.fn().mockResolvedValue({ ok: true }),
    listCapabilityCandidates: jest.fn().mockResolvedValue([]),
  } as unknown as E4DistillationService;
  return { controller: new EvolutionCapabilityController(e4), e4 };
}

describe('EvolutionCapabilityController 租户口径', () => {
  it('商户身份：候选生成锁定本租户，不接受他租户参数', async () => {
    const { controller, e4 } = makeController();
    await controller.createCandidate(
      reqOf({ identityType: 'merchant', tenantId: 't_real', userId: 1 }),
      { taskType: 'customer_create' },
    );
    expect(e4.produceCapabilityCandidate).toHaveBeenCalledWith(
      'customer_create',
      { force: false, tenantId: 't_real' },
    );

    await expect(
      controller.createCandidate(
        reqOf({ identityType: 'merchant', tenantId: 't_real', userId: 1 }),
        { taskType: 'customer_create', tenantId: 't_other' },
      ),
    ).rejects.toThrow();
  });

  it('平台身份：未指定 tenantId 判 400，显式指定则透传', async () => {
    const { controller, e4 } = makeController();
    await expect(
      controller.createCandidate(
        reqOf({ identityType: 'platform', userId: 2, username: 'admin' }),
        { taskType: 'customer_create' },
      ),
    ).rejects.toThrow(BadRequestException);

    await controller.createCandidate(
      reqOf({ identityType: 'platform', userId: 2, username: 'admin' }),
      { taskType: 'customer_create', tenantId: 't_target', force: true },
    );
    expect(e4.produceCapabilityCandidate).toHaveBeenCalledWith(
      'customer_create',
      { force: true, tenantId: 't_target' },
    );
  });

  it('候选列表：按 taskType + JWT 租户读取，不自动激活', async () => {
    const { controller, e4 } = makeController();
    await controller.listCandidates(
      reqOf({ identityType: 'merchant', tenantId: 't_real', userId: 1 }),
      'customer_create',
    );
    expect(e4.listCapabilityCandidates).toHaveBeenCalledWith(
      'customer_create',
      't_real',
    );
  });
});
