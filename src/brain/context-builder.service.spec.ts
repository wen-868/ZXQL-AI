/**
 * R70-21 ContextBuilder 单元测试（RAG 注入点）
 *
 * 覆盖：
 * 1. build — RAG 检索到知识 → System Prompt 注入"知识库参考"段
 * 2. build — RAG 检索空结果 → 跳过注入，对话正常构建
 * 3. build — RAG 检索异常 → warn + 跳过注入（主流程不受影响）
 * 4. build — 过滤历史中的 system 消息
 * 5. buildSystemPrompt — 占位符替换 / 自定义提示词优先 / 工具列表 / ragContext 空白不注入
 * 6. B1 — ENABLE_RAG 默认关闭时不检索（系统数据即知识库口径）
 *
 * 负责人: 阿坚 | 创建日期: 2026-08-02
 */
import { RetrieverService } from '../rag/retriever.service';
import { LongTermMemoryService } from './memory/long-term-memory.service';
import { ConfigService } from '@nestjs/config';
import {
  ContextBuilder,
  DEFAULT_SYSTEM_PROMPT,
} from './context-builder.service';
import type { ToolRegistry } from '../tools/tool-registry';

describe('R70-21 ContextBuilder', () => {
  const retriever = {
    search: jest.fn(),
  };
  const ltm = {
    getProfiles: jest.fn().mockResolvedValue([]),
    search: jest.fn().mockResolvedValue([]),
  };
  /** ENABLE_RAG 开关 mock（B1：默认关闭，测试可显式开启） */
  let ragEnabled = 'false';
  const config = {
    get: jest.fn((key: string) =>
      key === 'ENABLE_RAG' ? ragEnabled : undefined,
    ),
  };

  let builder: ContextBuilder;

  /** 构造 ToolRegistry mock（ContextBuilder 仅使用 list()） */
  function createRegistry(
    tools: Array<{ name: string; category: string; description: string }> = [],
  ): ToolRegistry {
    return { list: jest.fn(() => tools) } as unknown as ToolRegistry;
  }

  const baseParams = {
    tenantId: 'tenant-A',
    userId: 'user-1',
    role: '老板',
    userMessage: '五粮液多少钱',
    history: [],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    builder = new ContextBuilder(
      retriever as unknown as RetrieverService,
      ltm as unknown as LongTermMemoryService,
      undefined as never,
      config as unknown as ConfigService,
    );
  });

  describe('build（RAG 注入）', () => {
    beforeEach(() => {
      // B1：RAG 增强测试显式开启开关
      ragEnabled = 'true';
    });

    afterEach(() => {
      ragEnabled = 'false';
    });

    it('检索到知识应注入 System Prompt 的"知识库参考"段', async () => {
      retriever.search.mockResolvedValue([
        {
          text: '五粮液参考价 4900 元',
          score: 0.98,
          docName: '价目表.xlsx',
          chunkIndex: 0,
        },
      ]);
      const messages = await builder.build(baseParams, createRegistry());
      const system = messages[0];
      expect(system.role).toBe('system');
      expect(system.content).toContain('## 知识库参考');
      expect(system.content).toContain(
        '【价目表.xlsx 第1段】(相关度 98%) 五粮液参考价 4900 元',
      );
    });

    it('检索无结果应跳过知识库注入', async () => {
      retriever.search.mockResolvedValue([]);
      const messages = await builder.build(baseParams, createRegistry());
      expect(messages[0].content).not.toContain('## 知识库参考');
    });

    it('检索异常应 warn 并跳过注入，对话仍正常构建', async () => {
      retriever.search.mockRejectedValue(new Error('Ollama 未启动'));
      const messages = await builder.build(baseParams, createRegistry());
      expect(messages).toHaveLength(2); // system + user
      expect(messages[0].content).not.toContain('## 知识库参考');
      expect(messages[1]).toEqual({ role: 'user', content: '五粮液多少钱' });
    });

    it('B1：ENABLE_RAG 默认关闭时不检索（系统数据即知识库）', async () => {
      ragEnabled = 'false';
      retriever.search.mockResolvedValue([
        {
          text: '五粮液参考价 4900 元',
          score: 0.98,
          docName: '价目表.xlsx',
          chunkIndex: 0,
        },
      ]);
      const messages = await builder.build(baseParams, createRegistry());
      expect(retriever.search).not.toHaveBeenCalled();
      expect(messages[0].content).not.toContain('## 知识库参考');
    });

    it('应过滤历史中的 system 消息并保留 user/assistant', async () => {
      retriever.search.mockResolvedValue([]);
      const messages = await builder.build(
        {
          ...baseParams,
          history: [
            { role: 'system', content: '旧系统提示' },
            { role: 'user', content: '上次问题' },
            { role: 'assistant', content: '上次回答' },
          ],
        },
        createRegistry(),
      );
      // system（新）+ user + assistant + user（当前）
      expect(messages).toHaveLength(4);
      expect(messages.map((m) => m.role)).toEqual([
        'system',
        'user',
        'assistant',
        'user',
      ]);
      expect(messages.map((m) => m.content)).not.toContain('旧系统提示');
    });
  });

  describe('buildSystemPrompt', () => {
    it('默认提示词应替换 tenantId/userId/role 占位符', () => {
      const prompt = builder.buildSystemPrompt(
        { ...baseParams, ragContext: undefined },
        createRegistry(),
      );
      expect(prompt).toContain('当前租户ID：tenant-A');
      expect(prompt).toContain('当前用户：user-1（角色：老板）');
      expect(prompt).not.toContain('{tenantId}');
    });

    it('缺少 userId/role 时应替换为"未知"', () => {
      const prompt = builder.buildSystemPrompt(
        {
          tenantId: 'tenant-A',
          userMessage: 'x',
          history: [],
        },
        createRegistry(),
      );
      expect(prompt).toContain('当前用户：未知（角色：未知）');
    });

    it('自定义 systemPrompt 应优先于默认提示词', () => {
      const custom = '你是专供提示词。{tenantId}';
      const prompt = builder.buildSystemPrompt(
        { ...baseParams, systemPrompt: custom },
        createRegistry(),
      );
      expect(prompt).toContain('专供提示词');
      expect(prompt).toContain('tenant-A');
      expect(prompt).not.toContain(DEFAULT_SYSTEM_PROMPT.slice(0, 20));
    });

    it('存在工具时应追加"当前可用工具"段', () => {
      const prompt = builder.buildSystemPrompt(
        { ...baseParams, ragContext: undefined },
        createRegistry([
          { name: 'queryInventory', category: '库存', description: '查询库存' },
        ]),
      );
      expect(prompt).toContain('## 当前可用工具');
      expect(prompt).toContain('- queryInventory（库存）：查询库存');
    });

    it('ragContext 为空白时不追加知识库段', () => {
      const prompt = builder.buildSystemPrompt(
        { ...baseParams, ragContext: '   ' },
        createRegistry(),
      );
      expect(prompt).not.toContain('## 知识库参考');
    });
  });

  describe('证据与数字纪律（2026-09-05 超高智能升级）', () => {
    it('默认提示词强制包含证据纪律块（数字可溯源）', () => {
      const prompt = builder.buildSystemPrompt(
        { ...baseParams, systemPrompt: undefined },
        createRegistry(),
      );
      expect(prompt).toContain('证据与数字纪律');
      expect(prompt).toContain('禁止编造');
      expect(prompt).toContain('YYYY-MM-DD');
    });

    it('租户自定义提示词时纪律块仍强制追加（不随自定义丢失）', () => {
      const prompt = builder.buildSystemPrompt(
        { ...baseParams, systemPrompt: '你是红星酒行的专属助手。' },
        createRegistry(),
      );
      expect(prompt).toContain('红星酒行的专属助手');
      expect(prompt).toContain('证据与数字纪律');
    });
  });

  describe('G1 业务规则参考（知识规则运行时注入）', () => {
    it('rulesContext 非空 → 注入业务规则段', () => {
      const prompt = builder.buildSystemPrompt(
        {
          ...baseParams,
          rulesContext: '【库存管理规则】安全线 = 近7日日均销量 × 3。',
        },
        createRegistry(),
      );
      expect(prompt).toContain('业务规则参考');
      expect(prompt).toContain('安全线 = 近7日日均销量 × 3');
    });

    it('rulesContext 未传 → 不注入规则段', () => {
      const prompt = builder.buildSystemPrompt(
        { ...baseParams },
        createRegistry(),
      );
      expect(prompt).not.toContain('业务规则参考');
    });
  });

  /**
   * S5 缺陷④ / AI-PENDING-HONESTY-CLOSE-01：写意图挂起态叙述诚实性
   *
   * 复现口径（S5 raw/11）：用户「新增商品：名称验收测试商品X1，类别酒水饮料，单价99.9，初始库存10」
   * 真实事件：tool_start → pending_write(preview: 分类=白酒、无库存字段) → await_confirm
   * 缺陷叙述：AI text「已成功创建，酒水饮料，初始库存10」（三重不符：挂起谎称完成／分类≠preview／虚构库存字段）
   *
   * 机制修复点：system prompt 必须强制挂起态叙述纪律——
   *   ① 工具返回 preview/等待确认时，只能说「已生成操作预览，等待确认」，禁止「已创建/已成功/已完成/已保存」；
   *   ② 分类/价格/库存等细节只能取自 preview 真实字段，preview 无的字段禁止输出；
   *   ③ 「已创建/已保存」等完成措辞只允许出现在真实执行（confirm 落库成功）之后。
   * 本测试断言该纪律段存在且语义完整（防回退到缺陷前提示词）。
   */
  describe('AI-PENDING-HONESTY：写意图挂起态叙述纪律（S5 缺陷④）', () => {
    it('system prompt 必含挂起态叙述纪律段，且明确禁止挂起态宣称完成', () => {
      const prompt = builder.buildSystemPrompt(
        {
          ...baseParams,
          userMessage:
            '请帮我新增一个商品：名称「验收测试商品X1」，类别为酒水饮料，单价 99.9 元，初始库存 10。',
        },
        createRegistry(),
      );
      // 纪律段落存在
      expect(prompt).toContain('写意图挂起态叙述纪律');
      // ① 挂起态禁止完成措辞
      expect(prompt).toMatch(/已创建|已成功|已完成|已保存/); // 用于禁令列举
      expect(prompt).toContain('禁止');
      // ② 挂起态只叙述预览待确认
      expect(prompt).toContain('等待确认');
      // ③ 细节只取 preview 真实字段
      expect(prompt).toContain('preview');
    });

    it('挂起态纪律段对租户自定义提示词也强制追加（不随自定义丢失）', () => {
      const prompt = builder.buildSystemPrompt(
        { ...baseParams, systemPrompt: '你是红星酒行的专属助手。' },
        createRegistry(),
      );
      expect(prompt).toContain('写意图挂起态叙述纪律');
    });

    it('纪律段明确：preview 无的字段禁止输出（防虚构库存等）', () => {
      const prompt = builder.buildSystemPrompt(
        { ...baseParams },
        createRegistry(),
      );
      expect(prompt).toMatch(
        /preview[^\n]{0,40}没有[^\n]{0,20}字段|无[^\n]{0,10}字段[^\n]{0,20}禁止/,
      );
    });
  });
});
