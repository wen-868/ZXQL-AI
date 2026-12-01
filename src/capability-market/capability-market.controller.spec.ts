/**
 * CapabilityMarketController 授权与租户口径单测
 * （AI-AGENT-CENTRAL-CAPABILITY-MARKET-01）
 *
 * 卡面 §必做 2「写动作全走授权」的判据：
 *  ① 控制器类级挂了 AdminGuard（无匿名写入口）；
 *  ② 写动作的操作者取守卫挂载的 adminIdentity，禁止落 0/空；
 *  ③ 租户一律经 resolveAdminTenantId：商户锁本租户、平台必须显式指定；
 *  ④ 审计 traceId 由控制器生成并回写到响应（响应 ↔ 业务行 ↔ 审计行同值）。
 *
 * 负责人: 阿坚 | 创建日期: 2026-12-01
 */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import type { Request } from 'express';
import { AdminGuard } from '../tenant/admin-auth.guard';
import { CapabilityMarketController } from './capability-market.controller';

/** 造一个带守卫身份的请求（模拟 AdminGuard 验签后的挂载） */
function reqWith(identity: {
  identityType: 'merchant' | 'platform';
  tenantId?: string;
  userId: number;
  username: string;
}): Request {
  return { adminIdentity: identity } as unknown as Request;
}

/** 服务桩：只记录调用参数 */
function buildServiceStub() {
  const calls: Record<string, unknown[]> = {};
  const rec =
    (name: string) =>
    (...args: unknown[]) => {
      calls[name] = args;
      return Promise.resolve({ id: 1, ok: true });
    };
  return {
    calls,
    svc: {
      newAuditTraceId: () => 'trace-fixed',
      createCandidate: rec('createCandidate'),
      listCandidates: () => [],
      getCandidateDetail: rec('getCandidateDetail'),
      transitionCandidate: rec('transitionCandidate'),
      createVersion: rec('createVersion'),
      transitionVersion: rec('transitionVersion'),
      recordEvaluation: rec('recordEvaluation'),
      review: rec('review'),
      bind: rec('bind'),
      revokeBinding: rec('revokeBinding'),
      resolveForTarget: () => [],
      listAudit: () => [],
    },
  };
}

/** 解析器桩：供控制器第二个构造参数使用 */
const mockResolver = {
  resolve: jest.fn().mockResolvedValue({
    tenantId: 'tA',
    employeeId: 'e1',
    catalogVersion: 'v1',
    auditTraceId: 'trace-fixed',
    auditPersisted: true,
    resolvedAt: new Date().toISOString(),
    inputHash: 'hash123',
    sourceCounts: {
      central: 4,
      knowledge: 2,
      tenant: 1,
      employee: 1,
      memory: 0,
    },
    capabilities: [
      {
        key: 'cap',
        kind: 'capability',
        enabled: true,
        source: 'tenant',
        priority: 10,
        payload: {},
        versionRef: {
          candidateId: 1,
          versionId: 11,
          version: '1.0.0',
          specHash: 'hash',
        },
      },
    ],
    disabled: [],
    versionRefs: [],
    skips: [],
  }),
};

describe('CapabilityMarketController（授权与租户口径）', () => {
  it('① 控制器类级挂载 AdminGuard（无匿名写入口）', () => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      CapabilityMarketController,
    ) as unknown as AdminGuard[];
    expect(guards).toBeDefined();
    expect(guards).toContain(AdminGuard);
  });

  it('② 写动作把守卫身份作为操作者下传，且响应带 traceId', async () => {
    const { svc, calls } = buildServiceStub();
    const ctrl = new CapabilityMarketController(
      svc as any,
      mockResolver as any,
    );
    const req = reqWith({
      identityType: 'platform',
      userId: 7,
      username: 'super01',
    });

    const res = (await ctrl.createCandidate(req, {
      capabilityKey: 'k1',
      displayName: 'K1',
      sourceKind: 'manual',
      tenantId: 't-platform',
    })) as { auditTraceId: string };

    const ctx = calls.createCandidate[2] as {
      auditTraceId: string;
      operator: { id: string; name: string };
    };
    expect(ctx.operator).toEqual({ id: '7', name: 'super01' });
    expect(ctx.auditTraceId).toBe('trace-fixed');
    // 响应里的 traceId 与下传上下文同值（三方一致）
    expect(res.auditTraceId).toBe(ctx.auditTraceId);
    // 租户来自显式指定
    expect(calls.createCandidate[0]).toBe('t-platform');
  });

  it('③ 平台身份未指定租户 ⇒ 400（不允许静默退化）', async () => {
    const { svc } = buildServiceStub();
    const ctrl = new CapabilityMarketController(
      svc as any,
      mockResolver as any,
    );
    const req = reqWith({
      identityType: 'platform',
      userId: 7,
      username: 'super01',
    });
    await expect(
      ctrl.createCandidate(req, {
        capabilityKey: 'k1',
        displayName: 'K1',
        sourceKind: 'manual',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('③ 商户身份锁本租户：显式请求他人租户 ⇒ 403', async () => {
    const { svc } = buildServiceStub();
    const ctrl = new CapabilityMarketController(
      svc as any,
      mockResolver as any,
    );
    const req = reqWith({
      identityType: 'merchant',
      tenantId: 'own-t',
      userId: 9,
      username: 'op01',
    });
    await expect(
      ctrl.createCandidate(req, {
        capabilityKey: 'k1',
        displayName: 'K1',
        sourceKind: 'manual',
        tenantId: 'other-t',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('③ 商户身份不传租户 ⇒ 用本租户', async () => {
    const { svc, calls } = buildServiceStub();
    const ctrl = new CapabilityMarketController(
      svc as any,
      mockResolver as any,
    );
    const req = reqWith({
      identityType: 'merchant',
      tenantId: 'own-t',
      userId: 9,
      username: 'op01',
    });
    await ctrl.createCandidate(req, {
      capabilityKey: 'k1',
      displayName: 'K1',
      sourceKind: 'manual',
    });
    expect(calls.createCandidate[0]).toBe('own-t');
  });

  it('④ 无守卫身份直调控制器 ⇒ 403（防绕过守卫）', async () => {
    const { svc } = buildServiceStub();
    const ctrl = new CapabilityMarketController(
      svc as any,
      mockResolver as any,
    );
    await expect(
      ctrl.createCandidate({} as Request, {
        capabilityKey: 'k1',
        displayName: 'K1',
        sourceKind: 'manual',
        tenantId: 't1',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('④ 身份缺 userId ⇒ 400（禁止落空操作者）', async () => {
    const { svc } = buildServiceStub();
    const ctrl = new CapabilityMarketController(
      svc as any,
      mockResolver as any,
    );
    const req = reqWith({
      identityType: 'platform',
      userId: 0,
      username: 'nobody',
    });
    await expect(
      ctrl.createCandidate(req, {
        capabilityKey: 'k1',
        displayName: 'K1',
        sourceKind: 'manual',
        tenantId: 't1',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('所有写端点方法都接受 req 并解析操作者（逐一断言不落空）', async () => {
    const { svc, calls } = buildServiceStub();
    const ctrl = new CapabilityMarketController(
      svc as any,
      mockResolver as any,
    );
    const req = reqWith({
      identityType: 'platform',
      userId: 7,
      username: 'super01',
    });

    await ctrl.createVersion(req, {
      candidateId: 1,
      version: '1.0.0',
      spec: {},
      tenantId: 't1',
    });
    await ctrl.transitionVersion(req, '1', {
      status: 'candidate',
      tenantId: 't1',
    });
    await ctrl.transitionCandidate(req, '1', {
      status: 'submitted',
      tenantId: 't1',
    });
    await ctrl.recordEvaluation(req, {
      candidateId: 1,
      versionId: 1,
      datasetKey: 'fixed-gold',
      datasetContent: [],
      caseTotal: 1,
      casePassed: 1,
      caseFailed: 0,
      successRate: 1,
      tenantId: 't1',
    });
    await ctrl.review(req, {
      candidateId: 1,
      versionId: 1,
      decision: 'approved',
      tenantId: 't1',
    });
    await ctrl.bind(req, {
      candidateId: 1,
      versionId: 1,
      bindType: 'employee',
      bindTarget: 'E1',
      tenantId: 't1',
    });
    await ctrl.revokeBinding(req, '1', 't1');

    const operatorBearing = [
      'createVersion',
      'transitionVersion',
      'transitionCandidate',
      'recordEvaluation',
      'review',
      'bind',
      'revokeBinding',
    ];
    for (const name of operatorBearing) {
      expect(calls[name]).toBeDefined();
      // 审计上下文可能不是最后一个参数（如 transitionCandidate 末尾还有 reason），
      // 因此按形状定位带 operator 的那个参数，而不是按位置取。
      const ctx = calls[name].find(
        (a) => a && typeof a === 'object' && 'operator' in a,
      ) as { operator: { id: string; name: string }; auditTraceId: string };
      expect(ctx).toBeDefined();
      expect(ctx.operator.id).toBe('7');
      expect(ctx.operator.name).toBe('super01');
      expect(ctx.auditTraceId).toBe('trace-fixed');
    }
  });
});
