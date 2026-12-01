import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { Logger, ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { getDataSourceToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AppModule } from './app.module';
import { PushGatewayService } from './gateway/push-gateway.service';
import { assertRuntimeReady } from './database/runtime-config';
import { AI_DB_CONNECTION } from './database/ai-db.module';
import { RedisProvider } from './common/redis.provider';

/** 单依赖探测结果 */
interface ProbeResult {
  connected: boolean;
  latencyMs: number;
  error?: string;
}

/** Express 响应最小面（只用于 /api/health 覆盖路由） */
interface HealthRes {
  status: (code: number) => { json: (body: unknown) => void };
  json: (body: unknown) => void;
}

/** 探测一个 DataSource 的连通性（SELECT 1），失败不抛异常 */
async function probeDataSource(getDs: () => DataSource): Promise<ProbeResult> {
  const started = Date.now();
  try {
    const ds = getDs();
    await ds.query('SELECT 1');
    return { connected: true, latencyMs: Date.now() - started };
  } catch (err) {
    return {
      connected: false,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 探测 Redis 连通性（ping），失败不抛异常 */
async function probeRedis(provider: RedisProvider): Promise<ProbeResult> {
  const started = Date.now();
  let client:
    { ping: () => Promise<string>; disconnect: () => void } | undefined;
  try {
    client = provider.createEphemeralClient(1500);
    const pong = await client.ping();
    return { connected: pong === 'PONG', latencyMs: Date.now() - started };
  } catch (err) {
    return {
      connected: false,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      client?.disconnect();
    } catch {
      // 清理失败不影响探测结论
    }
  }
}

/**
 * 智享AI底座 — 应用入口
 *
 * 启动端口：3016（与现有 backend 8080 端口隔离）
 * 全局前缀：/api（与项目统一标准对齐）
 *
 * 启动门禁（fail-closed，AI-AGENT-RUNTIME-FOUNDATION-01）：
 * 1. 配置解析：DB/Redis/PORT 全部必填，缺失或错误拒绝启动；
 * 2. 模型口径冻结：外部基础模型只读，任何"训练/生成模型"开关为真即拒绝启动。
 */
async function bootstrap() {
  // 启动前完成配置验证（失败即抛出，process.exit(1) 由外层 catch 处理）
  const config = assertRuntimeReady(process.env);
  // 通过后才允许进入 Nest 构建阶段
  process.env.AI_RUNTIME_STRICT = 'true';

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
  });

  // 读取配置（此时已通过 assertRuntimeReady，变量应全部合法）
  const configService = app.get(ConfigService);
  const port = config.port;
  const env = config.nodeEnv;
  /**
   * 监听地址，默认 127.0.0.1（仅回环）。
   *
   * 安全基线（S3-35）：NestJS 的 `app.listen(port)` 不传 host 时会监听 **0.0.0.0 全网卡**，
   * 导致本应只由同机 nginx 反代（`proxy_pass http://127.0.0.1:3016`）访问的内部服务被公网直达。
   * 与上方 `trust proxy: 'loopback'` 的设计一致——只信任回环代理，则服务本身只需监听回环。
   * 确需内网/外网直连时显式设置 `HOST=10.x.x.x` 或 `HOST=0.0.0.0`。
   */
  const host = config.host;

  // 全局前缀（与项目统一标准对齐：/api/admin/*、/api/platform/*）
  app.setGlobalPrefix('api');

  // 信任同机 nginx 反代跳数：req.ip 取真实客户端 IP（X-Forwarded-By 之前的最后一跳），
  // 防止客户端伪造 X-Forwarded-For 污染限流与审计日志（2026-09-05 审查 M4/H3）
  app.set('trust proxy', 'loopback');

  // 全局管道：参数校验 + 自动类型转换
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );

  // CORS 白名单（2026-09-05 审查 H1 修复：不再反射任意 Origin）
  // 默认放行智享全链站点与本地开发端口；可用 CORS_ORIGINS（逗号分隔）覆盖。
  // P3 修复（2026-10-04）：生产环境（NODE_ENV=production）不再默认放行
  // localhost——本机其他开发服务遭 SSRF/CSRF 时可携带凭证跨域调用；
  // 生产要么命中站点白名单，要么显式配置 CORS_ORIGINS。
  const isProduction = config.nodeEnv === 'production';
  const corsOrigins = (configService.get<string>('CORS_ORIGINS') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const defaultOrigins = [
    'https://admin.onepan.cn',
    'https://saas.onepan.cn',
    'https://m.onepan.cn',
    // 2026-10-13（S3-181-C）：原「store」子域（老收银台）已并入 admin-web 工作台，
    // 管理系统侧已从生产 backend/.env 白名单移除并复验该 Origin 不再返回 ACAO ⇒ 本仓同步移除
    // （此处不留域名字面量，便于用 rg 校验 0 命中）。
    // 本地开发（admin-web 5173 / saas-admin 5174 / 预览 5175 等）
    ...(isProduction
      ? []
      : [
          'http://localhost:5173',
          'http://localhost:5174',
          'http://localhost:5175',
          'http://127.0.0.1:5173',
          'http://127.0.0.1:5174',
          'http://127.0.0.1:5175',
        ]),
  ];
  const allowedOrigins = new Set(
    corsOrigins.length > 0 ? corsOrigins : defaultOrigins,
  );
  app.enableCors({
    // 无 Origin（curl/服务间调用/同源）放行；浏览器跨域仅放行白名单
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      if (!origin || allowedOrigins.has(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
  });

  // 初始化 AI 主动推送 WebSocket 通道（/api/ai/ws，JWT 认证 + 按租户广播）
  app.get(PushGatewayService).init(app.getHttpServer());

  // === /api/health 增强（AI-AGENT-RUNTIME-FOUNDATION-01 §四）：
  // AppController 不在本卡允许修改路径内，故在 Nest 路由注册前用底层 Express
  // 注册同名路由（先注册者优先），把 DB/Redis 真实探测结果并入 /api/health。
  // 健康时 200；任一依赖不可达时 503 且 status=degraded（明确失败，不返回假 ready）。
  const expressApp = app.getHttpAdapter().getInstance() as {
    get: (
      path: string,
      handler: (req: unknown, res: HealthRes) => void,
    ) => void;
  };
  expressApp.get('/api/health', (_req: unknown, res: HealthRes) => {
    void (async () => {
      const started = Date.now();
      const database: {
        connected: boolean;
        latencyMs: number;
        error?: string;
      } = await probeDataSource(() => app.get(DataSource));
      const aiDb: { connected: boolean; latencyMs: number; error?: string } =
        await probeDataSource(() =>
          app.get<DataSource>(getDataSourceToken(AI_DB_CONNECTION)),
        );
      const redis: { connected: boolean; latencyMs: number; error?: string } =
        await probeRedis(app.get(RedisProvider));

      const ok = database.connected && aiDb.connected && redis.connected;
      const body = {
        status: ok ? 'ok' : 'degraded',
        service: 'zhixiang-ai-base',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        durationMs: Date.now() - started,
        database,
        aiDb,
        redis,
      };
      res.status(ok ? 200 : 503).json(body);
    })();
  });

  await app.listen(port, host);

  Logger.log(
    `AI底座已启动: http://${host}:${port}（环境：${env}）`,
    'Bootstrap',
  );
}

void bootstrap().catch((err: unknown) => {
  // 启动失败时输出错误并退出进程，避免进程悬挂

  console.error('AI底座启动失败:', err);
  process.exit(1);
});
