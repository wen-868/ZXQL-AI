#!/usr/bin/env node
/**
 * AI-AGENT-PERSONAL-MEMORY-01 真实迁移验证装置
 *
 * 在隔离库 zxql_ai_personal_mem_verify 上：
 *   1. 建 024 迁移后的基线（含 user_id 等，模拟上卡已落地）
 *   2. 灌入跨租户/跨用户存量数据
 *   3. 执行 migrations/025_personal_memory.sql
 *   4. 复跑验证幂等
 *   5. 校验新列/索引/存量数据完好
 *   6. 重连验证
 */
import fs from 'fs';
import path from 'path';
import mysql from 'mysql2/promise';

const DB = {
  host: '127.0.0.1',
  port: 3307,
  user: 'root',
  password: '',
  database: 'zxql_ai_personal_mem_verify',
  multipleStatements: true,
};
const WT = process.cwd();
const MIGRATION = path.join(WT, 'migrations/025_personal_memory.sql');
const EVIDENCE_DIR = 'D:/Users/ZXQL/ZXQL-WORK/projects/ai/evidence/AI-AGENT-PERSONAL-MEMORY-01';

const BASELINE = `
CREATE TABLE IF NOT EXISTS t_ai_ltm_profile (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id VARCHAR(36) NOT NULL,
  user_id VARCHAR(64) NULL,
  customer_id VARCHAR(64) NULL,
  entity_type VARCHAR(32) NOT NULL DEFAULT 'tenant',
  entity_id VARCHAR(64) NULL,
  k VARCHAR(128) NOT NULL,
  v_json LONGTEXT NULL,
  deleted_at DATETIME(3) NULL,
  correction_of BIGINT UNSIGNED NULL,
  audit_trace_id VARCHAR(64) NULL,
  expires_at DATETIME(3) NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ltm_profile_tenant (tenant_id),
  KEY idx_ltm_profile_user (user_id),
  KEY idx_ltm_profile_tenant_user (tenant_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
`;

function log(...a) { console.log(...a); }

async function main() {
  const out = [];
  const rec = (k, v) => { out.push(k + '=' + v); log(k + '=' + v); };

  // 0. 重建隔离库
  const root = await mysql.createConnection({ ...DB, database: undefined });
  await root.query('DROP DATABASE IF EXISTS ' + DB.database);
  await root.query('CREATE DATABASE ' + DB.database + ' DEFAULT CHARSET utf8mb4');
  await root.end();

  const conn = await mysql.createConnection(DB);
  rec('COMMAND', 'node test/migrate-personal-memory.mjs');
  rec('CWD', WT);
  rec('DB', DB.host + ':' + DB.port + '/' + DB.database);

  // 1. 基线
  await conn.query(BASELINE);
  rec('STEP1_BASELINE', 'OK');

  // 2. 存量数据（跨租户 + 跨用户）
  await conn.query(
    "INSERT INTO t_ai_ltm_profile (tenant_id, user_id, entity_type, entity_id, k, v_json) VALUES " +
    "('tA','u1','user','u1','称呼','{\"value\":\"甲\"}')," +
    "('tA','u2','user','u2','称呼','{\"value\":\"乙\"}')," +
    "('tB','u1','user','u1','称呼','{\"value\":\"丙\"}')"
  );
  const [[c0]] = await conn.query('SELECT COUNT(*) c FROM t_ai_ltm_profile');
  rec('STEP2_SEED', 'rows=' + c0.c);

  // 3. 首次迁移
  const sql = fs.readFileSync(MIGRATION, 'utf8');
  await conn.query(sql);
  rec('STEP3_MIGRATE_RUN1', 'OK');

  // 4. 幂等复跑
  let run2 = 'OK';
  try { await conn.query(sql); } catch (e) { run2 = 'FAIL:' + e.message; }
  rec('STEP4_MIGRATE_RUN2_IDEMPOTENT', run2);

  // 5. 结构校验
  const wantCols = ['scope', 'confidence', 'source_ref', 'extracted_at'];
  const [cols] = await conn.query(
    'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',
    [DB.database, 't_ai_ltm_profile']
  );
  const haveCols = cols.map((r) => r.COLUMN_NAME);
  const missing = wantCols.filter((c) => !haveCols.includes(c));
  rec('STEP5_STRUCTURE', missing.length === 0 ? 'OK' : 'MISSING:' + missing.join(','));

  // 6. 索引校验
  const wantIdx = ['idx_ltm_profile_tenant_user_scope', 'idx_ltm_profile_expires'];
  const [idxRows] = await conn.query(
    'SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',
    [DB.database, 't_ai_ltm_profile']
  );
  const haveIdx = idxRows.map((r) => r.INDEX_NAME);
  const missingIdx = wantIdx.filter((i) => !haveIdx.includes(i));
  rec('STEP6_INDEX', missingIdx.length === 0 ? 'OK' : 'MISSING:' + missingIdx.join(','));

  // 7. 存量数据完好
  const [[c1]] = await conn.query('SELECT COUNT(*) c FROM t_ai_ltm_profile');
  const dataOk = c1.c === c0.c;
  rec('STEP7_EXISTING_DATA', 'rows=' + c1.c + ' -> ' + (dataOk ? 'OK' : 'LOST'));

  // 8. scope 默认值回填正确
  const [[scopeRow]] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_ltm_profile WHERE scope='tenant'"
  );
  rec('STEP8_SCOPE_DEFAULT', scopeRow.c === c0.c ? 'OK' : 'MISMATCH:' + scopeRow.c + '/' + c0.c);

  // 9. 双维隔离查询可用：tA/u1 只命中 1 条，不串 u2 也不串 tB
  const [[isoRow]] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_ltm_profile WHERE tenant_id='tA' AND user_id='u1' AND scope='tenant'"
  );
  rec('STEP9_ISOLATION_QUERY', isoRow.c === 1 ? 'OK' : 'FAIL:' + isoRow.c);

  // 10. 个人事实写入（scope=personal）
  await conn.query(
    "INSERT INTO t_ai_ltm_profile (tenant_id, user_id, entity_type, entity_id, k, v_json, scope, confidence, source_ref, extracted_at) " +
    "VALUES ('tA','u1','user','u1','口味偏好','{\"value\":\"茅台\"}','personal',0.70,'sess_1',NOW(3))"
  );
  const [[pmRow]] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_ltm_profile WHERE tenant_id='tA' AND user_id='u1' AND scope='personal'"
  );
  rec('STEP10_PERSONAL_WRITE', pmRow.c === 1 ? 'OK' : 'FAIL');

  // 11. 过期索引可用
  await conn.query(
    "UPDATE t_ai_ltm_profile SET expires_at = NOW(3) - INTERVAL 1 DAY WHERE scope='personal'"
  );
  const [[expRow]] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_ltm_profile WHERE tenant_id='tA' AND user_id='u1' AND scope='personal' AND (expires_at IS NULL OR expires_at > NOW(3))"
  );
  rec('STEP11_EXPIRY_FILTER', expRow.c === 0 ? 'OK' : 'FAIL:' + expRow.c);

  await conn.end();

  // 12. 重连验证
  const conn2 = await mysql.createConnection(DB);
  const [cols2] = await conn2.query(
    'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',
    [DB.database, 't_ai_ltm_profile']
  );
  const [[c2]] = await conn2.query('SELECT COUNT(*) c FROM t_ai_ltm_profile');
  const reconnOk = cols2.length >= 18 && c2.c === c0.c + 1;
  rec('STEP12_RECONNECT', 'cols=' + cols2.length + ',rows=' + c2.c + ' -> ' + (reconnOk ? 'OK' : 'FAIL'));
  await conn2.end();

  const allOk =
    missing.length === 0 && missingIdx.length === 0 && dataOk &&
    run2 === 'OK' && scopeRow.c === c0.c && isoRow.c === 1 &&
    pmRow.c === 1 && expRow.c === 0 && reconnOk;
  rec('RESULT', allOk ? 'PASS' : 'FAIL');

  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(EVIDENCE_DIR + '/migration-raw.txt',
    out.join('\n') + '\nEXIT_CODE=' + (allOk ? 0 : 1) + '\n', 'utf8');
  process.exit(allOk ? 0 : 1);
}

main().catch((e) => {
  console.error('FATAL', e && e.message);
  process.exit(2);
});
