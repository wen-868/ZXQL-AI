/**
 * RuntimeConfig 单元测试（AI-AGENT-RUNTIME-FOUNDATION-01）
 *
 * 守住两条红线：
 * 1. 配置缺失/错误 fail-closed，不回退管理系统库 liquor_inventory；
 * 2. 模型写入开关（训练/生成）任一开启即拒绝启动。
 *
 * 负责人: 阿洲 | 创建日期: 2026-11-29
 */
import {
  RuntimeConfigError,
  assertModelStance,
  resolveRuntimeConfig,
} from './runtime-config';

/** 合法基线环境（隔离验证口径，值与密钥无关，仅作测试夹具） */
const validEnv = (): Record<string, string> => ({
  HOST: '127.0.0.1',
  PORT: '3016',
  NODE_ENV: 'development',
  DB_HOST: '127.0.0.1',
  DB_PORT: '3313',
  DB_DATABASE: 'ai_runtime_business',
  DB_AI_DATABASE: 'ai_db',
  DB_USERNAME: 'test_user',
  DB_PASSWORD: 'test_pwd',
  REDIS_HOST: '127.0.0.1',
  REDIS_PORT: '6380',
  REDIS_DB: '1',
});

describe('resolveRuntimeConfig（fail-closed）', () => {
  it('完整合法配置 ⇒ 返回解析结果', () => {
    const c = resolveRuntimeConfig(validEnv());
    expect(c.port).toBe(3016);
    expect(c.db.database).toBe('ai_runtime_business');
    expect(c.aiDb.database).toBe('ai_db');
    expect(c.redis.port).toBe(6380);
  });

  it('缺 DB_DATABASE ⇒ RuntimeConfigError，绝不回退到 liquor_inventory', () => {
    const env = validEnv();
    delete env.DB_DATABASE;
    expect(() => resolveRuntimeConfig(env)).toThrow(RuntimeConfigError);
    try {
      resolveRuntimeConfig(env);
    } catch (e) {
      expect((e as RuntimeConfigError).key).toBe('DB_DATABASE');
    }
  });

  it('缺 DB_AI_DATABASE ⇒ 拒绝（ai_db 必须显式）', () => {
    const env = validEnv();
    delete env.DB_AI_DATABASE;
    expect(() => resolveRuntimeConfig(env)).toThrow(RuntimeConfigError);
  });

  it('PORT 非 3016 ⇒ 拒绝', () => {
    const env = validEnv();
    env.PORT = '8080';
    expect(() => resolveRuntimeConfig(env)).toThrow(RuntimeConfigError);
  });

  it('DB_PORT 非数字 ⇒ 拒绝', () => {
    const env = validEnv();
    env.DB_PORT = 'abc';
    expect(() => resolveRuntimeConfig(env)).toThrow(RuntimeConfigError);
  });

  it('占位符值 ⇒ 拒绝', () => {
    const env = validEnv();
    env.DB_PASSWORD = '<请替换>';
    expect(() => resolveRuntimeConfig(env)).toThrow(RuntimeConfigError);
  });

  it('ai_db 与业务库同名 ⇒ 拒绝（不得物理混库）', () => {
    const env = validEnv();
    env.DB_AI_DATABASE = env.DB_DATABASE;
    expect(() => resolveRuntimeConfig(env)).toThrow(RuntimeConfigError);
  });
});

describe('assertModelStance（外部模型只读）', () => {
  it('无模型写入开关 ⇒ 通过', () => {
    expect(() => assertModelStance(validEnv())).not.toThrow();
  });

  it.each([
    'AI_ALLOW_MODEL_TRAINING',
    'AI_MODEL_TRAINING_ENABLED',
    'OLLAMA_MODEL_GENERATION_ENABLED',
    'E4_TRAIN_ENABLED',
    'ENABLE_MODEL_FINE_TUNING',
  ])('%s=true ⇒ 拒绝启动', (key) => {
    const env = { ...validEnv(), [key]: 'true' };
    expect(() => assertModelStance(env)).toThrow(RuntimeConfigError);
  });
});
