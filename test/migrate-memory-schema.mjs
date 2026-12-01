#!/usr/bin/env node
/**
 * AI-AGENT-MEMORY-SCHEMA-01 真实迁移执行装置
 *
 * 在隔离库 zxql_ai_mem_schema_verify 上：
 *   1. 建迁移前基线三表
 *   2. 灌入存量数据（跨租户 2 条）
 *   3. 执行 migrations/024_memory_schema.sql
 *   4. 复跑一次验证幂等
 *   5. 校验字段/索引/存量数据完好
 */
import fs from 'fs';
import path from 'path';
import mysql from 'mysql2/promise';

const DB = {
  host: '127.0.0.1',
  port: 3307,
  user: 'root',
  password: '',
  database: 'zxql_ai_mem_schema_verify',
  multipleStatements: true,
};
const WT = process.cwd();
const MIGRATION = path.join(WT, 'migrations/024_memory_schema.sql');
const BASELINE = 'D:/Users/ZXQL/ZXQL-WORK/projects/ai/evidence/AI-AGENT-MEMORY-SCHEMA-01/baseline-ltm-schema.sql';

function log(...a) { console.log(...a); }

async function main() {
  const conn = await mysql.createConnection(DB);
  const out = [];
  const rec = (k, v) => { out.push(k + '=' + v); log(k + '=' + v); };

  rec('COMMAND', 'node test/migrate-memory-schema.mjs');
  rec('CWD', WT);
  rec('DB', DB.host + ':' + DB.port + '/' + DB.database);

  // 1. 基线
  await conn.query(fs.readFileSync(BASELINE, 'utf8'));
  rec('STEP1_BASELINE', 'OK');

  // 2. 存量数据
  await conn.query(
    "INSERT INTO t_ai_ltm_profile (tenant_id, entity_type, k, v_json) VALUES ('tA','tenant','k1','{\"value\":1}'),('tB','tenant','k2','{\"value\":2}')"
  );
  await conn.query(
    "INSERT INTO t_ai_ltm_episodic (tenant_id, what, outcome) VALUES ('tA','legacy-a','good'),('tB','legacy-b','bad')"
  );
  await conn.query(
    "INSERT INTO t_ai_ltm_archival (tenant_id, title, body) VALUES ('tA','arch-a','body-a'),('tB','arch-b','body-b')"
  );
  const [[p0]] = await conn.query('SELECT COUNT(*) c FROM t_ai_ltm_profile');
  const [[e0]] = await conn.query('SELECT COUNT(*) c FROM t_ai_ltm_episodic');
  const [[a0]] = await conn.query('SELECT COUNT(*) c FROM t_ai_ltm_archival');
  rec('STEP2_SEED', 'profile=' + p0.c + ',episodic=' + e0.c + ',archival=' + a0.c);

  // 3. 首次迁移
  const sql = fs.readFileSync(MIGRATION, 'utf8');
  await conn.query(sql);
  rec('STEP3_MIGRATE_RUN1', 'OK');

  // 4. 幂等复跑
  let run2 = 'OK';
  try {
    await conn.query(sql);
  } catch (e) {
    run2 = 'FAIL:' + e.message;
  }
  rec('STEP4_MIGRATE_RUN2_IDEMPOTENT', run2);

  // 5. 结构校验
  const want = {
    t_ai_ltm_profile: ['user_id', 'customer_id', 'deleted_at', 'correction_of', 'audit_trace_id', 'expires_at'],
    t_ai_ltm_episodic: ['user_id', 'customer_id', 'deleted_at', 'correction_of', 'audit_trace_id', 'expires_at'],
    t_ai_ltm_archival: ['user_id', 'customer_id', 'deleted_at', 'correction_of', 'audit_trace_id', 'expires_at'],
  };
  let structOk = true;
  for (const [table, cols] of Object.entries(want)) {
    const [rows] = await conn.query(
      'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',
      [DB.database, table]
    );
    const have = rows.map((r) => r.COLUMN_NAME);
    for (const c of cols) {
      if (!have.includes(c)) { structOk = false; rec('MISSING_COLUMN', table + '.' + c); }
    }
  }
  rec('STEP5_STRUCTURE', structOk ? 'OK' : 'FAIL');

  // 6. 索引校验
  const wantIdx = [
    'idx_ltm_profile_user', 'idx_ltm_episodic_user', 'idx_ltm_archival_user',
    'idx_ltm_profile_tenant_user', 'idx_ltm_episodic_tenant_user', 'idx_ltm_archival_tenant_user',
  ];
  const [idxRows] = await conn.query(
    'SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=?',
    [DB.database]
  );
  const haveIdx = idxRows.map((r) => r.INDEX_NAME);
  let idxOk = true;
  for (const i of wantIdx) {
    if (!haveIdx.includes(i)) { idxOk = false; rec('MISSING_INDEX', i); }
  }
  rec('STEP6_INDEX', idxOk ? 'OK' : 'FAIL');

  // 7. 存量数据完好
  const [[p1]] = await conn.query('SELECT COUNT(*) c FROM t_ai_ltm_profile');
  const [[e1]] = await conn.query('SELECT COUNT(*) c FROM t_ai_ltm_episodic');
  const [[a1]] = await conn.query('SELECT COUNT(*) c FROM t_ai_ltm_archival');
  const dataOk = p1.c === p0.c && e1.c === e0.c && a1.c === a0.c;
  rec('STEP7_EXISTING_DATA', 'profile=' + p1.c + ',episodic=' + e1.c + ',archival=' + a1.c + ' -> ' + (dataOk ? 'OK' : 'LOST'));

  // 8. 新维度可用性：写入带 userId 的记录
  await conn.query(
    "INSERT INTO t_ai_ltm_episodic (tenant_id, user_id, what, outcome) VALUES ('tA','u1','with-user','good')"
  );
  const [uRows] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_ltm_episodic WHERE tenant_id='tA' AND user_id='u1'"
  );
  rec('STEP8_USER_DIMENSION', uRows[0].c === 1 ? 'OK' : 'FAIL');

  // 9. 软删可用性
  await conn.query(
    "UPDATE t_ai_ltm_episodic SET deleted_at=NOW(3) WHERE tenant_id='tA' AND user_id='u1'"
  );
  const [dRows] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_ltm_episodic WHERE tenant_id='tA' AND user_id='u1' AND deleted_at IS NULL"
  );
  rec('STEP9_SOFT_DELETE', dRows[0].c === 0 ? 'OK' : 'FAIL');

  await conn.end();
  const allOk =
    structOk && idxOk && dataOk && run2 === 'OK' &&
    uRows[0].c === 1 && dRows[0].c === 0;
  rec('RESULT', allOk ? 'PASS' : 'FAIL');
  fs.writeFileSync(
    'D:/Users/ZXQL/ZXQL-WORK/projects/ai/evidence/AI-AGENT-MEMORY-SCHEMA-01/migration-raw.txt',
    out.join('\n') + '\nEXIT_CODE=' + (allOk ? 0 : 1) + '\n',
    'utf8'
  );
  process.exit(allOk ? 0 : 1);
}

main().catch((e) => {
  console.error('FATAL', e && e.message);
  process.exit(2);
});
