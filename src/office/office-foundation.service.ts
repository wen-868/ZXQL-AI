/**
 * OfficeFoundationService — AI 办公 P0 原生能力（Excel/CSV 最小闭环）
 *
 * 能力边界（本卡）：
 * - 读取 xlsx / csv / 二维数组
 * - 表头识别、列类型推断、空/缺失值识别
 * - 数值列汇总统计、筛选、排序
 * - 结构化导出 csv/xlsx（内存生成，返回文件卡片；不落公共盘）
 *
 * 隔离：tenantId + userId 必填；服务不持有跨请求状态，所有结果只属于调用上下文。
 * 审计：读/导出动作都生成 OfficeAuditEvent（不含文件内容与凭据）。
 * 对话契约：返回 OfficeResult（summary/table/citations/files/risks/next_actions/render），
 *           render.markdown 供对话直接表格直出，不返回顶层裸 JSON。
 */
import { BadRequestException, Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import * as XLSX from 'xlsx';
import {
  OfficeAuditEvent,
  OfficeCellType,
  OfficeCitation,
  OfficeColumn,
  OfficeContext,
  OfficeError,
  OfficeExcelAnalyzeRequest,
  OfficeFile,
  OfficeFilter,
  OfficeNumericStats,
  OfficeResult,
  OfficeSort,
  OfficeTable,
} from './office.types';

/** 默认最大数据行数（防御超大文件拖垮请求） */
const DEFAULT_MAX_ROWS = 20000;
/** 对话 Markdown 预览行数（完整数据仍在 table.rows） */
const PREVIEW_ROWS = 20;

interface NormalizedCell {
  value: unknown;
  type: Exclude<OfficeCellType, 'empty' | 'mixed'> | 'empty';
}

export function assertOfficeContext(
  ctx: OfficeContext | undefined,
): OfficeContext {
  const tenantId = typeof ctx?.tenantId === 'string' ? ctx.tenantId.trim() : '';
  const userId = typeof ctx?.userId === 'string' ? ctx.userId.trim() : '';
  if (!tenantId || !userId) {
    throw new OfficeError(
      'missing_context',
      '缺少 tenantId/userId：办公能力按租户与用户双维隔离，拒绝无上下文执行',
    );
  }
  return { ...ctx, tenantId, userId };
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function isBlank(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (typeof value === 'string' && value.trim() === '')
  );
}

function inferCell(raw: unknown): NormalizedCell {
  if (isBlank(raw)) return { value: null, type: 'empty' };
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return { value: null, type: 'empty' };
    return { value: raw.toISOString(), type: 'date' };
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw)
      ? { value: raw, type: 'number' }
      : { value: null, type: 'empty' };
  }
  if (typeof raw === 'boolean') return { value: raw, type: 'boolean' };
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text === '') return { value: null, type: 'empty' };
    if (/^(true|false)$/i.test(text)) {
      return { value: text.toLowerCase() === 'true', type: 'boolean' };
    }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
      const num = Number(text);
      if (Number.isFinite(num)) return { value: num, type: 'number' };
    }
    if (/^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.+Z-]+)?$/.test(text)) {
      const time = Date.parse(text);
      if (!Number.isNaN(time)) return { value: text, type: 'date' };
    }
    return { value: text, type: 'string' };
  }
  return { value: String(raw), type: 'string' };
}

function cellTypeOf(values: NormalizedCell[]): OfficeCellType {
  const types = new Set(values.map((v) => v.type).filter((t) => t !== 'empty'));
  if (types.size === 0) return 'empty';
  if (types.size === 1) return [...types][0];
  return 'mixed';
}

function compareCell(a: unknown, b: unknown): number {
  if (isBlank(a) && isBlank(b)) return 0;
  if (isBlank(a)) return 1; // 空值始终排最后
  if (isBlank(b)) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return Number(a) - Number(b);
  }
  const aDate = typeof a === 'string' ? Date.parse(a) : NaN;
  const bDate = typeof b === 'string' ? Date.parse(b) : NaN;
  if (!Number.isNaN(aDate) && !Number.isNaN(bDate)) return aDate - bDate;
  const as = String(a).toLowerCase();
  const bs = String(b).toLowerCase();
  return as < bs ? -1 : as > bs ? 1 : 0;
}

function matchesFilter(value: unknown, filter: OfficeFilter): boolean {
  const op = filter.op;
  if (op === 'empty') return isBlank(value);
  if (op === 'not_empty') return !isBlank(value);
  if (isBlank(value) && op !== 'neq') return false;
  const target = filter.value;
  switch (op) {
    case 'eq':
      return compareCell(value, target) === 0;
    case 'neq':
      return compareCell(value, target) !== 0;
    case 'contains':
      return String(value).toLowerCase().includes(String(target).toLowerCase());
    case 'not_contains':
      return !String(value)
        .toLowerCase()
        .includes(String(target).toLowerCase());
    case 'gt':
      return compareCell(value, target) > 0;
    case 'gte':
      return compareCell(value, target) >= 0;
    case 'lt':
      return compareCell(value, target) < 0;
    case 'lte':
      return compareCell(value, target) <= 0;
    case 'in':
      return Array.isArray(target)
        ? target.some((item) => compareCell(value, item) === 0)
        : false;
    default:
      return false;
  }
}

function numericStats(
  column: OfficeColumn,
  rows: Array<Record<string, unknown>>,
): OfficeNumericStats | null {
  if (column.type !== 'number' && column.type !== 'mixed') return null;
  const nums = rows
    .map((r) => r[column.name])
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const sum = nums.reduce((acc, n) => acc + n, 0);
  const mid = Math.floor(nums.length / 2);
  const median =
    nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return {
    column: column.name,
    count: nums.length,
    missing: rows.length - nums.length,
    sum: Math.round(sum * 1e6) / 1e6,
    avg: Math.round((sum / nums.length) * 1e6) / 1e6,
    min: nums[0],
    max: nums[nums.length - 1],
    median,
  };
}

function cellToString(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  if (value instanceof Date) return value.toISOString();
  try {
    return JSON.stringify(value);
  } catch {
    return '[unserializable]';
  }
}

function escapeMarkdownCell(value: unknown): string {
  return cellToString(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function renderMarkdown(table: OfficeTable): string {
  if (table.columns.length === 0) return '（空表）';
  const headers = table.columns.map((c) => escapeMarkdownCell(c.name));
  const lines = [
    '| ' + headers.join(' | ') + ' |',
    '| ' + table.columns.map(() => '---').join(' | ') + ' |',
    ...table.rows
      .slice(0, PREVIEW_ROWS)
      .map(
        (row) =>
          '| ' +
          table.columns
            .map((c) => escapeMarkdownCell(row[c.name]))
            .join(' | ') +
          ' |',
      ),
  ];
  if (table.rowCount > PREVIEW_ROWS) {
    lines.push(
      `| … | 共 ${table.rowCount} 行，此处预览前 ${PREVIEW_ROWS} 行 |`,
    );
  }
  return lines.join('\n');
}

function csvEscape(value: unknown): string {
  const text = cellToString(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(table: OfficeTable): string {
  const header = table.columns.map((c) => csvEscape(c.name)).join(',');
  const body = table.rows.map((row) =>
    table.columns.map((c) => csvEscape(row[c.name])).join(','),
  );
  return [header, ...body].join('\r\n');
}

function toXlsxBuffer(table: OfficeTable): Buffer {
  const aoa: unknown[][] = [
    table.columns.map((c) => c.name),
    ...table.rows.map((row) => table.columns.map((c) => row[c.name])),
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  const out = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  return Buffer.isBuffer(out) ? out : Buffer.from(out);
}

function safeFileName(name: string, fallback: string): string {
  const cleaned = name
    .trim()
    .replace(/[^\w.\-\u4e00-\u9fa5]/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function buildFile(
  table: OfficeTable,
  format: 'csv' | 'xlsx',
  requestedName: string | undefined,
  ctx: OfficeContext,
  source: string,
  auditId: string,
): OfficeFile {
  const createdAt = new Date().toISOString();
  const raw =
    format === 'csv' ? Buffer.from(toCsv(table), 'utf8') : toXlsxBuffer(table);
  const hash = sha256Hex(raw);
  const fallback = `office-export-${format}`;
  const name = safeFileName(
    requestedName ?? `${fallback}.${format}`,
    `${fallback}.${format}`,
  );
  const finalName = name.includes('.') ? name : `${name}.${format}`;
  return {
    name: finalName,
    mediaType:
      format === 'csv'
        ? 'text/csv'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    encoding: 'base64',
    contentBase64: raw.toString('base64'),
    size: raw.length,
    sha256: hash,
    createdAt,
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    source,
    auditId,
    card: {
      kind: 'file',
      title: finalName,
      description: `${table.rowCount} 行 × ${table.columnCount} 列，SHA256 ${hash.slice(0, 12)}…`,
    },
  };
}

@Injectable()
export class OfficeFoundationService {
  analyzeExcel(
    req: OfficeExcelAnalyzeRequest,
    rawCtx: OfficeContext | undefined,
  ): OfficeResult {
    const ctx = assertOfficeContext(rawCtx);
    if (!req || typeof req !== 'object') {
      throw new BadRequestException('缺少分析请求参数');
    }
    const source = this.resolveSource(req);
    const matrix = this.readMatrix(req, source);
    if (matrix.length === 0) {
      throw new BadRequestException('输入为空：没有可分析的表头或数据行');
    }

    const { headerRowIndex, hasHeader } = this.resolveHeader(req, matrix);
    const headerCells = hasHeader
      ? (matrix[headerRowIndex] ?? [])
      : (matrix[0]?.map((_, i) => `column_${i + 1}`) ?? []);
    const dataStart = hasHeader ? headerRowIndex + 1 : 0;
    const dataRows = matrix.slice(dataStart);
    const maxRows = Math.min(
      Math.max(1, Number(req.maxRows) || DEFAULT_MAX_ROWS),
      DEFAULT_MAX_ROWS,
    );
    const limitedRows = dataRows.slice(0, maxRows);

    const names = this.uniqueHeaders(
      headerCells,
      Math.max(...matrix.map((r) => r.length), 0),
    );
    const normalizedRows = limitedRows.map((row) => {
      const cells = names.map((_, i) => inferCell(row[i]));
      return {
        cells,
        record: Object.fromEntries(names.map((n, i) => [n, cells[i].value])),
      };
    });
    const normalizedMatrix = normalizedRows.map((r) => r.cells);
    const columns: OfficeColumn[] = names.map((name, i) => {
      const values = normalizedMatrix.map(
        (row) => row[i] ?? { value: null, type: 'empty' as const },
      );
      const missingCount = values.filter((v) => v.type === 'empty').length;
      return {
        name,
        type: cellTypeOf(values),
        nullable: missingCount > 0,
        missingCount,
        emptyCount: missingCount,
        nonEmptyCount: values.length - missingCount,
      };
    });
    const table: OfficeTable = {
      columns,
      rows: normalizedRows.map((r) => r.record),
      rowCount: normalizedRows.length,
      columnCount: columns.length,
      missingCells: columns.reduce((acc, c) => acc + c.missingCount, 0),
      emptyCells: columns.reduce((acc, c) => acc + c.emptyCount, 0),
    };

    const filtered = this.applyFilters(table, req.filters);
    const sorted = this.applySort(filtered, req.sort);
    const stats = sorted.columns
      .map((c) => numericStats(c, sorted.rows))
      .filter((s): s is OfficeNumericStats => s !== null);

    const now = new Date().toISOString();
    const inputHash = sha256Hex(
      [
        ctx.tenantId,
        source.fileName,
        names.join('|'),
        String(limitedRows.length),
        String(limitedRows[0]?.length ?? 0),
      ].join('\n'),
    );
    const citation: OfficeCitation = {
      citationId: `cit_${inputHash.slice(0, 16)}`,
      kind: source.kind === 'csv' ? 'csv' : 'excel',
      title: source.fileName,
      source: source.fileName,
      retrievedAt: now,
      sha256: inputHash,
      excerpt: `${table.rowCount} 行 × ${table.columnCount} 列`,
      untrusted: false,
    };

    const auditId = `aud_${sha256Hex([ctx.tenantId, ctx.userId, 'analyze', source.fileName, now].join('|')).slice(0, 16)}`;
    const files: OfficeFile[] = [];
    let auditAction: OfficeAuditEvent['action'] = 'read';
    if (req.export) {
      const format = req.export.format;
      if (format !== 'csv' && format !== 'xlsx') {
        throw new BadRequestException('export.format 仅支持 csv/xlsx');
      }
      files.push(
        buildFile(
          sorted,
          format,
          req.export.fileName,
          ctx,
          source.fileName,
          auditId,
        ),
      );
      auditAction = 'export';
    }

    const risks: string[] = [];
    if (sorted.rowCount === 0) risks.push('筛选后无数据：不得据此得出业务结论');
    if (table.missingCells > 0) {
      risks.push(
        `存在 ${table.missingCells} 个空/缺失单元格，统计结果按非空值计算`,
      );
    }
    const mixed = columns.filter((c) => c.type === 'mixed').map((c) => c.name);
    if (mixed.length > 0) {
      risks.push(
        `列类型混杂：${mixed.join('、')}（导出与统计可能按原始文本处理）`,
      );
    }
    if (dataRows.length > maxRows) {
      risks.push(`输入 ${dataRows.length} 行超过上限，仅分析前 ${maxRows} 行`);
    }

    const summary = this.buildSummary(source, table, sorted, stats);
    const audit: OfficeAuditEvent = {
      auditId,
      action: auditAction,
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      source: source.fileName,
      createdAt: now,
      detail: `rows=${sorted.rowCount} cols=${sorted.columnCount} export=${req.export?.format ?? 'none'}`,
    };

    return {
      summary,
      table: sorted,
      citations: [citation],
      files,
      risks,
      next_actions:
        files.length > 0
          ? ['文件卡片已生成，可在对话内下载；导出动作已写入审计']
          : ['如需下载，请在 export 指定 csv 或 xlsx'],
      render: {
        kind: 'table',
        markdown: renderMarkdown(sorted),
        table: sorted,
      },
      audit,
    };
  }

  private resolveSource(req: OfficeExcelAnalyzeRequest): {
    kind: 'csv' | 'xlsx' | 'rows';
    fileName: string;
  } {
    const fileName =
      typeof req.fileName === 'string' && req.fileName.trim()
        ? req.fileName.trim()
        : '';
    if (typeof req.csv === 'string' && req.csv.trim() !== '') {
      return { kind: 'csv', fileName: fileName || 'upload.csv' };
    }
    if (typeof req.xlsxBase64 === 'string' && req.xlsxBase64.trim() !== '') {
      return { kind: 'xlsx', fileName: fileName || 'upload.xlsx' };
    }
    if (Array.isArray(req.rows) && req.rows.length > 0) {
      return { kind: 'rows', fileName: fileName || 'inline-data' };
    }
    throw new BadRequestException(
      '缺少数据源：请提供 csv、xlsx_base64 或 rows 之一',
    );
  }

  private readMatrix(
    req: OfficeExcelAnalyzeRequest,
    source: { kind: 'csv' | 'xlsx' | 'rows'; fileName: string },
  ): unknown[][] {
    if (source.kind === 'rows') {
      this.assertMatrix(req.rows);
      return req.rows as unknown[][];
    }
    let workbook: XLSX.WorkBook;
    try {
      if (source.kind === 'csv') {
        workbook = XLSX.read(req.csv, { type: 'string', cellDates: true });
      } else {
        const buffer = Buffer.from(req.xlsxBase64 as string, 'base64');
        if (buffer.length === 0) throw new Error('base64 解码为空');
        workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
      }
    } catch (err) {
      throw new BadRequestException(
        `文件解析失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const sheetName =
      typeof req.sheetName === 'string' && req.sheetName
        ? req.sheetName
        : workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    if (!sheet)
      throw new BadRequestException(`工作表不存在：${sheetName ?? '(空)'}`);
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
      header: 1,
      defval: null,
      raw: true,
      blankrows: false,
    });
    this.assertMatrix(rows);
    return rows;
  }

  private assertMatrix(rows: unknown): void {
    if (!Array.isArray(rows)) {
      throw new BadRequestException('rows 必须是二维数组');
    }
    for (const row of rows) {
      if (!Array.isArray(row)) {
        throw new BadRequestException('rows 的每一行必须是数组');
      }
    }
  }

  private resolveHeader(
    req: OfficeExcelAnalyzeRequest,
    matrix: unknown[][],
  ): { headerRowIndex: number; hasHeader: boolean } {
    if (
      typeof req.headerRow === 'number' &&
      Number.isInteger(req.headerRow) &&
      req.headerRow >= 1
    ) {
      const index = req.headerRow - 1;
      if (index >= matrix.length) {
        throw new BadRequestException(`headerRow 超出范围：${req.headerRow}`);
      }
      return { headerRowIndex: index, hasHeader: true };
    }
    const firstNonEmpty = matrix.findIndex((row) =>
      row.some((v) => !isBlank(v)),
    );
    const rowIndex = firstNonEmpty < 0 ? 0 : firstNonEmpty;
    if (req.hasHeader === false) {
      return { headerRowIndex: rowIndex, hasHeader: false };
    }
    if (req.hasHeader === true) {
      return { headerRowIndex: rowIndex, hasHeader: true };
    }
    const row = matrix[rowIndex] ?? [];
    const nonBlank = row.filter((v) => !isBlank(v));
    const looksLikeHeader = nonBlank.some((v) => {
      if (typeof v !== 'string') return false;
      const text = v.trim();
      if (text === '') return false;
      if (/^(true|false)$/i.test(text)) return false;
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))
        return false;
      if (/^\d{4}-\d{2}-\d{2}/.test(text)) return false;
      return true;
    });
    return { headerRowIndex: rowIndex, hasHeader: looksLikeHeader };
  }

  private uniqueHeaders(row: unknown[], width: number): string[] {
    const names: string[] = [];
    const seen = new Map<string, number>();
    for (let i = 0; i < width; i += 1) {
      const raw = row[i];
      const base =
        typeof raw === 'string' && raw.trim() !== ''
          ? raw.trim()
          : typeof raw === 'number' || typeof raw === 'boolean'
            ? String(raw)
            : `column_${i + 1}`;
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      names.push(count === 0 ? base : `${base}_${count + 1}`);
    }
    return names;
  }

  private applyFilters(
    table: OfficeTable,
    filters: OfficeFilter[] | undefined,
  ): OfficeTable {
    if (!filters || filters.length === 0) return table;
    for (const filter of filters) {
      if (!filter || typeof filter.column !== 'string' || !filter.column) {
        throw new BadRequestException('filter.column 必填');
      }
      if (!table.columns.some((c) => c.name === filter.column)) {
        throw new BadRequestException(`filter.column 不存在：${filter.column}`);
      }
      if (
        ![
          'eq',
          'neq',
          'contains',
          'not_contains',
          'gt',
          'gte',
          'lt',
          'lte',
          'empty',
          'not_empty',
          'in',
        ].includes(filter.op)
      ) {
        throw new BadRequestException(`filter.op 不支持：${String(filter.op)}`);
      }
    }
    const rows = table.rows.filter((row) =>
      filters.every((f) => matchesFilter(row[f.column], f)),
    );
    return { ...table, rows, rowCount: rows.length };
  }

  private applySort(
    table: OfficeTable,
    sort: OfficeSort[] | undefined,
  ): OfficeTable {
    if (!sort || sort.length === 0) return table;
    for (const item of sort) {
      if (!item || typeof item.column !== 'string' || !item.column) {
        throw new BadRequestException('sort.column 必填');
      }
      if (!table.columns.some((c) => c.name === item.column)) {
        throw new BadRequestException(`sort.column 不存在：${item.column}`);
      }
      if (item.direction !== 'asc' && item.direction !== 'desc') {
        throw new BadRequestException('sort.direction 仅支持 asc/desc');
      }
    }
    const rows = table.rows
      .map((row, index) => ({ row, index }))
      .sort((a, b) => {
        for (const item of sort) {
          const av = a.row[item.column];
          const bv = b.row[item.column];
          const aEmpty = isBlank(av);
          const bEmpty = isBlank(bv);
          if (aEmpty && bEmpty) continue;
          // 空值永远排最后，不随 asc/desc 翻转
          if (aEmpty) return 1;
          if (bEmpty) return -1;
          const diff = compareCell(av, bv);
          if (diff !== 0) return item.direction === 'asc' ? diff : -diff;
        }
        return a.index - b.index;
      })
      .map((item) => item.row);
    return { ...table, rows, rowCount: rows.length };
  }

  private buildSummary(
    source: { kind: string; fileName: string },
    table: OfficeTable,
    sorted: OfficeTable,
    stats: OfficeNumericStats[],
  ): string {
    const parts: string[] = [
      `已读取 ${source.fileName}：${table.rowCount} 行 × ${table.columnCount} 列`,
    ];
    if (sorted.rowCount !== table.rowCount) {
      parts.push(`筛选后 ${sorted.rowCount} 行`);
    }
    if (stats.length > 0) {
      parts.push(
        `数字列 ${stats
          .map((s) => `${s.column} 合计 ${s.sum}（均值 ${s.avg}）`)
          .join('；')}`,
      );
    }
    return parts.join('；');
  }
}

/** 供测试/调用方复用的纯函数：解析单个单元格类型 */
export function inferOfficeCell(raw: unknown): {
  value: unknown;
  type: string;
} {
  const cell = inferCell(raw);
  return { value: cell.value, type: cell.type };
}

/** 供测试/调用方复用的纯函数：Markdown 表格渲染 */
export function renderOfficeTable(table: OfficeTable): string {
  return renderMarkdown(table);
}

/** 供测试/调用方复用的纯函数：筛选比较 */
export function officeCellMatches(
  value: unknown,
  filter: OfficeFilter,
): boolean {
  return matchesFilter(value, filter);
}
