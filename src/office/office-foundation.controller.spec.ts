import { BadRequestException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import type { Request } from 'express';
import { AdminGuard } from '../tenant/admin-auth.guard';
import { OfficeFoundationController } from './office-foundation.controller';
import { OfficeError, OfficeResult } from './office.types';

function req(identity: unknown): Request {
  return { adminIdentity: identity } as unknown as Request;
}

function emptyResult(): OfficeResult {
  const table = {
    columns: [],
    rows: [],
    rowCount: 0,
    columnCount: 0,
    missingCells: 0,
    emptyCells: 0,
  };
  return {
    summary: '',
    table,
    citations: [],
    files: [],
    risks: [],
    next_actions: [],
    render: { kind: 'table', markdown: '', table },
    audit: {
      auditId: 'aud_1',
      action: 'read',
      tenantId: 'tenant-a',
      userId: '1',
      source: 'x.csv',
      createdAt: new Date().toISOString(),
    },
  };
}

describe('OfficeFoundationController（身份/租户 fail-closed）', () => {
  const audit = { logToolExecution: jest.fn() };
  const excel = { analyzeExcel: jest.fn() };
  const web = { query: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
    excel.analyzeExcel.mockReturnValue(emptyResult());
    web.query.mockResolvedValue(emptyResult());
  });

  it('控制器挂载 AdminGuard（无匿名入口）', () => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      OfficeFoundationController,
    ) as unknown[];
    expect(guards).toContain(AdminGuard);
  });

  it('商家身份忽略 body.tenantId，只使用 JWT tenantId；审计带 tenant/user', async () => {
    const controller = new OfficeFoundationController(
      excel as never,
      web as never,
      audit as never,
    );
    const body = { csv: 'a\n1', tenantId: 'tenant-forged' };
    await controller.analyzeExcel(
      body,
      req({ identityType: 'merchant', tenantId: 'tenant-a', userId: 7 }),
    );
    expect(excel.analyzeExcel).toHaveBeenCalledWith(
      body,
      expect.objectContaining({ tenantId: 'tenant-a', userId: '7' }),
    );
    expect(audit.logToolExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'office.foundation',
        context: expect.objectContaining({
          tenantId: 'tenant-a',
          userId: '7',
        }) as unknown,
      }),
    );
  });

  it('平台身份必须显式给目标 tenantId，否则 400', async () => {
    const controller = new OfficeFoundationController(
      excel as never,
      web as never,
      audit as never,
    );
    await expect(
      controller.analyzeExcel(
        { csv: 'a\n1' },
        req({ identityType: 'platform', userId: 1 }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('OfficeError 映射为 400，并记录失败审计', async () => {
    excel.analyzeExcel.mockImplementation(() => {
      throw new OfficeError('missing_params', '缺少数据源');
    });
    const controller = new OfficeFoundationController(
      excel as never,
      web as never,
      audit as never,
    );
    await expect(
      controller.analyzeExcel(
        { csv: 'a\n1' },
        req({ identityType: 'merchant', tenantId: 'tenant-a', userId: 7 }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(audit.logToolExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        toolName: 'office.excel.analyze',
      }),
    );
  });
});
