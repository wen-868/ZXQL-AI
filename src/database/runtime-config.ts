/**
 * RuntimeConfig — AI 底座运行配置的 fail-closed 解析（AI-AGENT-RUNTIME-FOUNDATION-01）
 *
 * 目标：把"配置缺失就悄悄回退到管理系统库 liquor_inventory"改为显式失败。
 * - connected 形态：DB/Redis/PORT 全部必填，缺任一即抛 RuntimeConfigError；
 * - 不存在任何隐式库名默认值（尤其不得回退到管理系统库 liquor_inventory）；
 * - standalone（桌面嵌入）形态不受本文件约束，仍由 database.module 的 SQLite 分支装配。
 *
 * 模型口径冻结（shared/decisions/AI-AGENT-TRAINING-SCOPE-20261112.md）：
 * - 外部基础模型只读；运行时不允许任何"训练/微调/生成模型"开关；
 * - E4 旧 Ollama 生成路径由后继卡 AI-AGENT-E4-LEGACY-ALIGN-01 下线，本卡只冻结开关并如实登记。
 *
 * 负责人: 阿洲 | 创建日期: 2026-11-29
 */

/** 期望的服务端口（卡面固定 3016） */
export const EXPECTED_RUNTIME_PORT = 3016;

/** 管理系统库名：运行时不得以此作为隐式回退目标 */
export const MANAGEMENT_DATABASE_NAME = 'liquor_inventory';

/** 会被 assertModelStance 判红的"模型生成/训练"开关（大小写不敏感） */
const MODEL_WRITE_FLAGS = [
  'AI_ALLOW_MODEL_TRAINING',
  'AI_MODEL_TRAINING_ENABLED',
  'OLLAMA_MODEL_GENERATION_ENABLED',
  'E4_TRAIN_ENABLED',
  'ENABLE_MODEL_FINE_TUNING',
] as const;

export interface RuntimeDbConfig {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
}

export interface RuntimeRedisConfig {
  host: string;
  port: number;
  password: string | undefined;
  db: number;
}

export interface RuntimeConfig {
  port: number;
  host: string;
  nodeEnv: string;
  db: RuntimeDbConfig;
  aiDb: RuntimeDbConfig;
  redis: RuntimeRedisConfig;
}

/** 配置错误：key 指向缺失/错误的变量名，便于启动日志与 mutation 精确定位 */
export class RuntimeConfigError extends Error {
  constructor(
    readonly key: string,
    message: string,
  ) {
    super(`[运行时配置] ${key}: ${message}`);
    this.name = 'RuntimeConfigError';
  }
}

type EnvLike = Record<string, string | undefined>;

/** 必填字符串：缺失、空白、占位符一律 fail-closed */
function requiredString(env: EnvLike, key: string): string {
  const value = env[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RuntimeConfigError(key, '必填项缺失或为空白');
  }
  if (/^(<请替换>|CHANGE_ME|TODO|FIXME)$/i.test(value.trim())) {
    throw new RuntimeConfigError(key, '仍是占位符，必须替换为真实值');
  }
  return value.trim();
}

/** 必填整数：缺失、非数字、越界一律 fail-closed */
function requiredInt(
  env: EnvLike,
  key: string,
  min: number,
  max: number,
): number {
  const raw = requiredString(env, key);
  if (!/^\d+$/.test(raw)) {
    throw new RuntimeConfigError(
      key,
      `必须是 ${min}~${max} 的整数，收到非数字值`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RuntimeConfigError(
      key,
      `必须是 ${min}~${max} 的整数，收到 ${raw}`,
    );
  }
  return value;
}

/**
 * 解析 connected 形态的完整运行配置。
 * 任一必填项缺失/错误即抛错，杜绝隐式回退。
 */
export function resolveRuntimeConfig(
  env: EnvLike = process.env,
): RuntimeConfig {
  const dbName = requiredString(env, 'DB_DATABASE');
  const aiDbName = requiredString(env, 'DB_AI_DATABASE');

  if (dbName === aiDbName) {
    throw new RuntimeConfigError(
      'DB_AI_DATABASE',
      'ai_db 必须与业务库分离，不得与 DB_DATABASE 同名',
    );
  }

  const port = requiredInt(env, 'PORT', 1, 65535);
  if (port !== EXPECTED_RUNTIME_PORT) {
    throw new RuntimeConfigError(
      'PORT',
      `AI 底座固定端口为 ${EXPECTED_RUNTIME_PORT}，收到 ${port}`,
    );
  }

  const redisPassword = env.REDIS_PASSWORD;
  return {
    port,
    host: requiredString(env, 'HOST'),
    nodeEnv: requiredString(env, 'NODE_ENV'),
    db: {
      host: requiredString(env, 'DB_HOST'),
      port: requiredInt(env, 'DB_PORT', 1, 65535),
      database: dbName,
      username: requiredString(env, 'DB_USERNAME'),
      password: requiredString(env, 'DB_PASSWORD'),
    },
    aiDb: {
      host: requiredString(env, 'DB_HOST'),
      port: requiredInt(env, 'DB_PORT', 1, 65535),
      database: aiDbName,
      username: requiredString(env, 'DB_USERNAME'),
      password: requiredString(env, 'DB_PASSWORD'),
    },
    redis: {
      host: requiredString(env, 'REDIS_HOST'),
      port: requiredInt(env, 'REDIS_PORT', 1, 65535),
      password:
        typeof redisPassword === 'string' && redisPassword.length > 0
          ? redisPassword
          : undefined,
      db: requiredInt(env, 'REDIS_DB', 0, 15),
    },
  };
}

/**
 * 冻结"外部模型只读 / 不生成模型"的运行时口径。
 * 任一模型写入开关为真即抛错（启动 fail-closed）。
 */
export function assertModelStance(env: EnvLike = process.env): void {
  for (const key of MODEL_WRITE_FLAGS) {
    const value = env[key];
    if (typeof value === 'string' && /^(1|true|yes|on)$/i.test(value.trim())) {
      throw new RuntimeConfigError(
        key,
        '外部基础模型只读；禁止训练/微调/生成模型开关（见训练口径裁定）',
      );
    }
  }
}

/**
 * 启动期总闸：配置解析 + 模型口径冻结，两者都通过才允许监听端口。
 */
export function assertRuntimeReady(env: EnvLike = process.env): RuntimeConfig {
  const config = resolveRuntimeConfig(env);
  assertModelStance(env);
  return config;
}
