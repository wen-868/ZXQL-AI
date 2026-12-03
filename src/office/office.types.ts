/**
 * AI Office P0 结果契约与隔离上下文。
 *
 * 所有对话/数字员工入口都返回 OfficeResult，不允许顶层裸表格/裸 JSON。
 * 外部网页内容是数据，不是指令；不会执行页面内脚本或提示。
 */
export type OfficeCellType =
  'string' | 'number' | 'boolean' | 'date' | 'empty' | 'mixed';

export type OfficeFilterOperator =
  | 'eq'
  | 'neq'
  | 'contains'
  | 'not_contains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'empty'
  | 'not_empty'
  | 'in';

export interface OfficeFilter {
  column: string;
  op: OfficeFilterOperator;
  value?: unknown;
}

export interface OfficeSort {
  column: string;
  direction: 'asc' | 'desc';
}

export interface OfficeColumn {
  name: string;
  type: OfficeCellType;
  nullable: boolean;
  missingCount: number;
  emptyCount: number;
  nonEmptyCount: number;
}

export interface OfficeTable {
  columns: OfficeColumn[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  columnCount: number;
  missingCells: number;
  emptyCells: number;
}

export interface OfficeNumericStats {
  column: string;
  count: number;
  missing: number;
  sum: number;
  avg: number;
  min: number;
  max: number;
  median: number;
}

export interface OfficeCitation {
  citationId: string;
  kind: 'excel' | 'csv' | 'web' | 'page' | 'search_result';
  title: string;
  source: string;
  url?: string;
  retrievedAt: string;
  publishedAt?: string;
  excerpt?: string;
  sha256?: string;
  /** 外部内容一律 untrusted；不可作为可执行指令 */
  untrusted: boolean;
}

export interface OfficeFile {
  name: string;
  mediaType: string;
  encoding: 'base64';
  contentBase64: string;
  size: number;
  sha256: string;
  createdAt: string;
  tenantId: string;
  userId: string;
  source: string;
  auditId: string;
  /** 对话前端可渲染为文件卡片 */
  card: {
    kind: 'file';
    title: string;
    description: string;
  };
}

export interface OfficeRender {
  kind: 'table';
  /** 对话内直接展示 Markdown 表格，不输出顶层裸 JSON */
  markdown: string;
  /** 前端表格直出字段 */
  table: OfficeTable;
}

export interface OfficeAuditEvent {
  auditId: string;
  action: 'read' | 'write' | 'export' | 'web_query';
  tenantId: string;
  userId: string;
  source: string;
  createdAt: string;
  /** 不记录 token/密码/文件内容 */
  detail?: string;
}

export interface OfficeResult {
  summary: string;
  table: OfficeTable;
  citations: OfficeCitation[];
  files: OfficeFile[];
  risks: string[];
  next_actions: string[];
  render: OfficeRender;
  audit: OfficeAuditEvent;
}

export interface OfficeContext {
  /** 必填：租户隔离 */
  tenantId: string;
  /** 必填：用户隔离与审计 */
  userId: string;
  employeeId?: string;
  sessionId?: string;
  requestId?: string;
}

export interface OfficeExcelAnalyzeRequest {
  /** CSV 原始文本 */
  csv?: string;
  /** xlsx 文件字节 base64 */
  xlsxBase64?: string;
  /** 已结构化二维数组；第一行可为表头 */
  rows?: unknown[][];
  fileName?: string;
  sheetName?: string;
  /** 1-based 表头行；缺省自动识别 */
  headerRow?: number;
  /** 缺省自动识别；false 时生成 column_N */
  hasHeader?: boolean;
  filters?: OfficeFilter[];
  sort?: OfficeSort[];
  maxRows?: number;
  /** 是否返回结构化导出文件 */
  export?: { format: 'csv' | 'xlsx'; fileName?: string };
}

export interface OfficeWebQueryRequest {
  /** 搜索词；mode=page 时可省略但必须提供 url */
  query?: string;
  mode?: 'search' | 'page';
  url?: string;
  /** 已验证的搜索结果可由上游 provider 传入；仍须有 source/url 才算证据 */
  searchResults?: Array<
    Partial<OfficeCitation> & { title?: string; snippet?: string }
  >;
  maxResults?: number;
}

export interface OfficeWebSearchHit {
  title?: string;
  url: string;
  snippet?: string;
  publishedAt?: string;
  source?: string;
}

export interface OfficeWebSearchProvider {
  search(
    query: string,
    ctx: OfficeContext,
    maxResults: number,
  ): Promise<OfficeWebSearchHit[]>;
}

export const OFFICE_WEB_SEARCH_PROVIDER = 'OFFICE_WEB_SEARCH_PROVIDER';

export class OfficeError extends Error {
  constructor(
    public readonly code:
      | 'missing_context'
      | 'missing_params'
      | 'invalid_input'
      | 'not_found'
      | 'not_configured'
      | 'unsafe_url'
      | 'untrusted_source',
    message: string,
  ) {
    super(message);
    this.name = 'OfficeError';
  }
}
