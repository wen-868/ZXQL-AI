import {
  OfficeWebQueryService,
  extractOfficePage,
} from './office-web-query.service';
import { OfficeContext, OfficeError } from './office.types';

const ctx: OfficeContext = { tenantId: 'tenant-a', userId: 'user-1' };

describe('OfficeWebQueryService（Web 查询/页面提取）', () => {
  it('页面提取：标题/正文/链接/发布时间，脚本与样式不进入正文', () => {
    const html = `
      <html><head>
        <title>测试 &amp; 页面</title>
        <meta property="article:published_time" content="2026-01-02T03:04:05Z" />
        <link rel="canonical" href="https://example.com/canonical" />
        <style>body{color:red}</style>
        <script>alert('x')</script>
      </head><body>
        <h1>标题</h1><p>正文 <b>加粗</b></p>
        <a href="/next">下一页</a>
        <a href="javascript:alert(1)">坏链接</a>
      </body></html>`;
    const page = extractOfficePage(html, 'https://example.com/a');
    expect(page.title).toBe('测试 & 页面');
    expect(page.text).toContain('正文 加粗');
    expect(page.text).not.toContain('alert');
    expect(page.text).not.toContain('color:red');
    expect(page.publishedAt).toBe('2026-01-02T03:04:05Z');
    expect(page.links).toEqual([
      { text: '下一页', url: 'https://example.com/next' },
    ]);
  });

  it('未配置搜索 provider 时 fail-closed，不给确定性结论', async () => {
    const service = new OfficeWebQueryService();
    const result = await service.query({ query: '库存 周转率' }, ctx);
    expect(result.citations).toEqual([]);
    expect(result.risks.join('')).toContain('web_search_not_configured');
    expect(result.summary).toContain('未配置');
    expect(result.table.rowCount).toBe(0);
    expect(result.audit.tenantId).toBe('tenant-a');
  });

  it('有 provider 时每条结果都必须带来源/URL/抓取时间/引用标识', async () => {
    const provider = {
      search: async () =>
        Promise.resolve([
          {
            title: '官方数据',
            url: 'https://example.com/data',
            snippet: '2026 年数据',
            publishedAt: '2026-01-01T00:00:00Z',
            source: 'example.com',
          },
          { title: '无来源', url: '' },
        ]),
    };
    const service = new OfficeWebQueryService(provider);
    const result = await service.query({ query: '数据', maxResults: 5 }, ctx);
    expect(result.citations).toHaveLength(1);
    const c = result.citations[0];
    expect(c.citationId).toMatch(/^cit_[0-9a-f]{16}$/);
    expect(c.source).toBe('example.com');
    expect(c.url).toBe('https://example.com/data');
    expect(c.retrievedAt).toBeTruthy();
    expect(c.publishedAt).toBe('2026-01-01T00:00:00Z');
    expect(c.untrusted).toBe(true);
    expect(result.summary).toContain('1 条带来源结果');
    expect(result.render.markdown).toContain(c.citationId);
  });

  it('拒绝非 HTTPS 页面地址，且缺参 fail-closed', async () => {
    const service = new OfficeWebQueryService();
    await expect(
      service.query({ mode: 'page', url: 'http://example.com/a' }, ctx),
    ).rejects.toBeInstanceOf(OfficeError);
    await expect(service.query({ mode: 'page' }, ctx)).rejects.toBeInstanceOf(
      OfficeError,
    );
    await expect(service.query({ mode: 'search' }, ctx)).rejects.toBeInstanceOf(
      OfficeError,
    );
    await expect(
      new OfficeWebQueryService().query(
        { query: 'x' },
        { tenantId: '', userId: 'u' },
      ),
    ).rejects.toBeInstanceOf(OfficeError);
  });
});
