import { BadRequestException } from '@nestjs/common';
import * as XLSX from 'xlsx';
import {
  OfficeFoundationService,
  inferOfficeCell,
} from './office-foundation.service';
import { OfficeContext, OfficeError } from './office.types';

const ctx: OfficeContext = { tenantId: 'tenant-a', userId: 'user-1' };

describe('OfficeFoundationService（Excel/CSV 最小闭环）', () => {
  const service = new OfficeFoundationService();

  const csv =
    'name,amount,qty,active,date,note\n' +
    'A,100,2,true,2026-01-01,hello\n' +
    'B,250.5,3,false,2026-01-02,\n' +
    'C,,1,true,2026-01-03,x\n';

  it('识别表头/类型/空值，并生成数值汇总', () => {
    const result = service.analyzeExcel({ csv, fileName: 'sales.csv' }, ctx);
    expect(result.table.rowCount).toBe(3);
    expect(result.table.columnCount).toBe(6);
    const amount = result.table.columns.find((c) => c.name === 'amount');
    expect(amount?.type).toBe('number');
    expect(amount?.nullable).toBe(true);
    expect(amount?.missingCount).toBe(1);
    expect(result.table.missingCells).toBe(2); // amount + note 各 1
    expect(result.summary).toContain('数字列 amount 合计 350.5');
    expect(result.render.markdown).toContain('| name | amount |');
    expect(result.citations).toHaveLength(1);
    expect(result.citations[0].source).toBe('sales.csv');
    expect(result.citations[0].untrusted).toBe(false);
    expect(result.risks.join('')).toContain('空/缺失单元格');
  });

  it('筛选 + 排序 + 导出 csv，并生成审计与文件卡片', () => {
    const result = service.analyzeExcel(
      {
        csv,
        fileName: 'sales.csv',
        filters: [{ column: 'active', op: 'eq', value: true }],
        sort: [{ column: 'amount', direction: 'desc' }],
        export: { format: 'csv', fileName: 'active.csv' },
      },
      ctx,
    );
    expect(result.table.rowCount).toBe(2);
    expect(result.table.rows.map((r) => r.name)).toEqual(['A', 'C']);
    expect(result.files).toHaveLength(1);
    const file = result.files[0];
    expect(file.name).toBe('active.csv');
    expect(file.tenantId).toBe('tenant-a');
    expect(file.userId).toBe('user-1');
    expect(file.card.kind).toBe('file');
    expect(result.audit.action).toBe('export');
    expect(result.audit.tenantId).toBe('tenant-a');
    const text = Buffer.from(file.contentBase64, 'base64').toString('utf8');
    expect(text.split('\r\n')[0]).toBe('name,amount,qty,active,date,note');
  });

  it('导出 xlsx 是真实可读工作簿', () => {
    const result = service.analyzeExcel(
      { csv, export: { format: 'xlsx', fileName: 'data.xlsx' } },
      ctx,
    );
    const buf = Buffer.from(result.files[0].contentBase64, 'base64');
    const wb = XLSX.read(buf, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json<unknown[]>(
      wb.Sheets[wb.SheetNames[0]],
      {
        header: 1,
        defval: null,
        raw: true,
      },
    );
    expect(rows[0]).toEqual([
      'name',
      'amount',
      'qty',
      'active',
      'date',
      'note',
    ]);
    expect(rows[1][0]).toBe('A');
    expect(rows).toHaveLength(4);
  });

  it('无表头时生成 column_N，且空输入 fail-closed', () => {
    const result = service.analyzeExcel(
      {
        rows: [
          [1, 'x'],
          [2, 'y'],
        ],
        hasHeader: false,
      },
      ctx,
    );
    expect(result.table.columns.map((c) => c.name)).toEqual([
      'column_1',
      'column_2',
    ]);
    expect(result.table.rowCount).toBe(2);
    expect(() => service.analyzeExcel({}, ctx)).toThrow(BadRequestException);
  });

  it('重复表头自动去重，缺上下文拒绝执行', () => {
    const result = service.analyzeExcel(
      { csv: 'a,a\n1,2', hasHeader: true },
      ctx,
    );
    expect(result.table.columns.map((c) => c.name)).toEqual(['a', 'a_2']);
    expect(() =>
      service.analyzeExcel({ csv: 'a\n1' }, { tenantId: '', userId: 'u' }),
    ).toThrow(OfficeError);
    expect(() =>
      service.analyzeExcel({ csv: 'a\n1' }, { tenantId: 't', userId: '' }),
    ).toThrow(OfficeError);
  });

  it('单元格类型推断覆盖数字/布尔/日期/空', () => {
    expect(inferOfficeCell('12.5')).toEqual({ value: 12.5, type: 'number' });
    expect(inferOfficeCell('true')).toEqual({ value: true, type: 'boolean' });
    expect(inferOfficeCell('2026-01-01')).toEqual({
      value: '2026-01-01',
      type: 'date',
    });
    expect(inferOfficeCell('')).toEqual({ value: null, type: 'empty' });
  });
});
