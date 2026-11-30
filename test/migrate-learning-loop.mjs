#!/usr/bin/env node
/**
 * AI-AGENT-LEARNING-LOOP-01 真实迁移验证装置
 *
 * 在隔离库 zxql_ai_learning_loop_verify 上：
 *   1. 建 024/025 迁移后的基线（含 profile/episodic/learning_log 既有列）
 *   2. 灌入跨租户/跨用户存量事件数据
 *   3. 执行 migrations/026_learning_loop.sql
 *   4. 复跑验证幂等
 *   5. 校验新列/新表/索引/存量数据完好
 *   6. 真实读写：双维隔离查询、去重键、效果回采计数、纠错链路
 *   7. 重连验证
 */
import fs from 'fs';
import path from 'path';
import mysql from 'mysql2/promise';

const DB = {
  host: '127.0.0.1',
  port: 3307,
  user: 'root',
  password: '',
  database: 'zxql_ai_learning_loop_verify',
  multipleStatements: true,
};
const WT = process.cwd();
const MIGRATION = path.join(WT, 'migrations/026_learning_loop.sql');
const EVIDENCE_DIR = 'D:/Users/ZXQL/ZXQL-WORK/projects/ai/evidence/AI-AGENT-LEARNING-LOOP-01';

const BASELINE = `
CREATE TABLE IF NOT EXISTS t_ai_learning_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id VARCHAR(36) NOT NULL,
  exp_id BIGINT UNSIGNED NULL,
  hint_key VARCHAR(64) NULL,
  applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  effect VARCHAR(32) NULL,
  note VARCHAR(500) NULL,
  PRIMARY KEY (id),
  KEY idx_learning_tenant (tenant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
`;

function log(...a) { console.log(...a); }

async function main() {
  const out = [];
  const rec = (k, v) => { out.push(k + '=' + v); log(k + '=' + v); };

  const root = await mysql.createConnection({ ...DB, database: undefined });
  await root.query('DROP DATABASE IF EXISTS ' + DB.database);
  await root.query('CREATE DATABASE ' + DB.database + ' DEFAULT CHARSET utf8mb4');
  await root.end();

  let conn = await mysql.createConnection(DB);
  rec('COMMAND', 'node test/migrate-learning-loop.mjs');
  rec('CWD', WT);
  rec('DB', DB.host + ':' + DB.port + '/' + DB.database);

  await conn.query(BASELINE);
  rec('STEP1_BASELINE', 'OK');

  await conn.query(
    "INSERT INTO t_ai_learning_log (tenant_id, hint_key, effect, note) VALUES " +
    "('tA','k1','positive','存量A')," +
    "('tA','k2','negative','存量B')," +
    "('tB','k1','positive','存量C')"
  );
  const [[c0]] = await conn.query('SELECT COUNT(*) c FROM t_ai_learning_log');
  rec('STEP2_SEED', 'rows=' + c0.c);

  const sql = fs.readFileSync(MIGRATION, 'utf8');
  await conn.query(sql);
  rec('STEP3_MIGRATE_RUN1', 'OK');

  let run2 = 'OK';
  try { await conn.query(sql); } catch (e) { run2 = 'FAIL:' + e.message; }
  rec('STEP4_MIGRATE_RUN2_IDEMPOTENT', run2);

  const wantCols = ['user_id', 'signal_type', 'score', 'source_ref', 'dedup_key'];
  const [cols] = await conn.query(
    'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',
    [DB.database, 't_ai_learning_log']
  );
  const haveCols = cols.map((r) => r.COLUMN_NAME);
  const missing = wantCols.filter((c) => !haveCols.includes(c));
  rec('STEP5_LOG_STRUCTURE', missing.length === 0 ? 'OK' : 'MISSING:' + missing.join(','));

  const [tables] = await conn.query(
    'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',
    [DB.database, 't_ai_learning_experience']
  );
  rec('STEP6_EXP_TABLE', tables.length === 1 ? 'OK' : 'MISSING');

  const wantIdx = ['idx_learning_tenant_user_signal', 'idx_learning_dedup', 'idx_learning_exp_tenant_user_status'];
  const [idxRows] = await conn.query(
    'SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=?',
    [DB.database]
  );
  const haveIdx = idxRows.map((r) => r.INDEX_NAME);
  const missingIdx = wantIdx.filter((i) => !haveIdx.includes(i));
  rec('STEP7_INDEX', missingIdx.length === 0 ? 'OK' : 'MISSING:' + missingIdx.join(','));

  const [[c1]] = await conn.query('SELECT COUNT(*) c FROM t_ai_learning_log');
  rec('STEP8_EXISTING_DATA', 'rows=' + c1.c + ' -> ' + (c1.c === c0.c ? 'OK' : 'LOST'));

  // 真实读写：双维隔离事件回流
  await conn.query(
    "INSERT INTO t_ai_learning_log (tenant_id, user_id, signal_type, effect, score, source_ref, dedup_key) VALUES " +
    "('tA','u1','correction','negative',NULL,'mem:称呼','evt-1')," +
    "('tA','u2','adoption','positive',NULL,'mem:称呼','evt-1')," +
    "('tB','u1','rating','positive',90.00,'mem:口味','evt-1')"
  );
  const [[iso1]] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_learning_log WHERE tenant_id='tA' AND user_id='u1' AND signal_type IS NOT NULL"
  );
  const [[iso2]] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_learning_log WHERE tenant_id='tB' AND user_id='u1' AND signal_type IS NOT NULL"
  );
  rec('STEP9_ISOLATION_QUERY', 'tA/u1=' + iso1.c + ' tB/u1=' + iso2.c + ' -> ' + (iso1.c === 1 && iso2.c === 1 ? 'OK' : 'LEAK'));

  const [[dup]] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_learning_log WHERE tenant_id='tA' AND dedup_key='evt-1'"
  );
  rec('STEP10_DEDUP_KEY', 'tA_evt1=' + dup.c + ' -> ' + (dup.c === 2 ? 'OK(按用户各一条)' : 'UNEXPECTED'));

  // 经验表 + 效果回采
  await conn.query(
    "INSERT INTO t_ai_learning_experience (tenant_id, user_id, exp_type, source_kind, source_ref, payload, confidence) VALUES " +
    "('tA','u1','experience','manual','exp-1','{\"note\":\"先查库存\"}',0.80)"
  );
  const [[expRow]] = await conn.query(
    "SELECT id FROM t_ai_learning_experience WHERE tenant_id='tA' AND user_id='u1' AND source_ref='exp-1'"
  );
  await conn.query(
    "UPDATE t_ai_learning_experience SET hit_count=hit_count+1, success_count=success_count+2, fail_count=fail_count+1, " +
    "effect_score=ROUND((success_count-fail_count)/(success_count+fail_count)*100,2) WHERE id=?",
    [expRow.id]
  );
  const [[reaped]] = await conn.query(
    'SELECT hit_count h, success_count s, fail_count f, effect_score e FROM t_ai_learning_experience WHERE id=?',
    [expRow.id]
  );
  rec('STEP11_EFFECT_REAP', 'hit=' + reaped.h + ' success=' + reaped.s + ' fail=' + reaped.f + ' score=' + reaped.e +
    ' -> ' + (reaped.h === 1 && reaped.s === 2 && reaped.f === 1 && Number(reaped.e) === 33.33 ? 'OK' : 'UNEXPECTED'));

  const [[leakExp]] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_learning_experience WHERE tenant_id='tB' AND user_id='u1'"
  );
  rec('STEP12_EXP_ISOLATION', 'tB/u1=' + leakExp.c + ' -> ' + (leakExp.c === 0 ? 'OK' : 'LEAK'));

  // 纠错链路
  await conn.query(
    "UPDATE t_ai_learning_experience SET deleted_at=NOW(3), status='retired' WHERE id=?",
    [expRow.id]
  );
  await conn.query(
    "INSERT INTO t_ai_learning_experience (tenant_id, user_id, exp_type, source_kind, source_ref, payload, correction_of, status) VALUES " +
    "('tA','u1','experience','manual','exp-1','{\"note\":\"先查库存再下单\"}',?,'active')",
    [expRow.id]
  );
  const [[chain]] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_learning_experience WHERE correction_of=? AND status='active' AND deleted_at IS NULL",
    [expRow.id]
  );
  rec('STEP13_CORRECTION_CHAIN', 'new_of_old=' + chain.c + ' -> ' + (chain.c === 1 ? 'OK' : 'BROKEN'));

  await conn.end();

  conn = await mysql.createConnection(DB);
  const [[recon]] = await conn.query(
    'SELECT COUNT(*) c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',
    [DB.database, 't_ai_learning_log']
  );
  rec('STEP14_RECONNECT', 'log_cols=' + recon.c + ' -> ' + (recon.c >= 12 ? 'OK' : 'UNEXPECTED'));
  await conn.end();

  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(EVIDENCE_DIR + '/migrate-raw.txt', out.join('\n') + '\n', 'utf8');

  const failed = out.filter((l) => /FAIL|MISSING|LOST|LEAK|BROKEN|UNEXPECTED/.test(l));
  rec('RESULT', failed.length === 0 ? 'PASS' : 'FAIL:' + failed.join('|'));

  const root2 = await mysql.createConnection({ ...DB, database: undefined });
  await root2.query('DROP DATABASE IF EXISTS ' + DB.database);
  const [left] = await root2.query(
    'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?',
    [DB.database]
  );
  await root2.end();
  rec('CLEANUP_REMAINING_DBS', left.length);
  fs.writeFileSync(EVIDENCE_DIR + '/migrate-raw.txt', out.join('\n') + '\n', 'utf8');
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((e) => { console.error('DEVICE_ERROR', e); process.exit(2); });
