#!/usr/bin/env node
/**
 * AI-SESSION-ARCHIVE-MANAGEMENT-01 真实迁移验证装置
 *
 * 在隔离库 zxql_ai_session_archive_verify 上：
 *   1. 建 028 之前的基线表（模拟既有生产结构）
 *   2. 灌入跨租户/跨会话存量数据
 *   3. 执行 migrations/028_session_archive_management.sql
 *   4. 复跑验证幂等
 *   5. 校验新列/索引/存量数据完好
 *   6. 真实读写：归档/重命名/软删/恢复删除/租户隔离/幂等
 *   7. 重连验证
 *   8. 清场
 */
import fs from 'fs';
import path from 'path';
import mysql from 'mysql2/promise';

const DB = {
  host: '127.0.0.1',
  port: 3307,
  user: 'root',
  password: '',
  database: 'zxql_ai_session_archive_verify',
  multipleStatements: true,
};
const WT = process.cwd();
const MIGRATION = path.join(WT, 'migrations/028_session_archive_management.sql');
const EVIDENCE_DIR =
  'D:/Users/ZXQL/ZXQL-WORK/projects/ai/evidence/AI-SESSION-ARCHIVE-MANAGEMENT-01';

const BASELINE = `
CREATE TABLE IF NOT EXISTS t_ai_session_archive (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  session_id VARCHAR(64) NOT NULL,
  tenant_id VARCHAR(32) NOT NULL,
  user_id VARCHAR(32) NULL,
  messages_json LONGTEXT NULL,
  message_count INT NOT NULL DEFAULT 0,
  started_at DATETIME NULL,
  ended_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_archive_session (session_id),
  KEY idx_archive_tenant_user (tenant_id)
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

  const conn = await mysql.createConnection(DB);
  rec('COMMAND', 'node test/migrate-session-archive.mjs');
  rec('CWD', WT);
  rec('DB', DB.host + ':' + DB.port + '/' + DB.database);

  await conn.query(BASELINE);
  rec('STEP1_BASELINE', 'OK');

  await conn.query(
    "INSERT INTO t_ai_session_archive (session_id, tenant_id, user_id, messages_json, message_count) VALUES " +
    "('sA1','tA','u1','[{\\\"role\\\":\\\"user\\\",\\\"content\\\":\\\"hi\\\"}]',1)," +
    "('sA2','tA','u2','[]',0)," +
    "('sB1','tB','u1','[]',0)"
  );
  const [[c0]] = await conn.query('SELECT COUNT(*) c FROM t_ai_session_archive');
  rec('STEP2_SEED', 'rows=' + c0.c);

  const sql = fs.readFileSync(MIGRATION, 'utf8');
  await conn.query(sql);
  rec('STEP3_MIGRATE_RUN1', 'OK');

  let run2 = 'OK';
  try { await conn.query(sql); } catch (e) { run2 = 'FAIL:' + e.message; }
  rec('STEP4_MIGRATE_RUN2_IDEMPOTENT', run2);

  const wantCols = ['title', 'archived', 'archived_at', 'deleted', 'deleted_at', 'updated_at'];
  const [cols] = await conn.query(
    'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',
    [DB.database, 't_ai_session_archive']
  );
  const haveCols = cols.map((r) => r.COLUMN_NAME);
  const missing = wantCols.filter((c) => !haveCols.includes(c));
  rec('STEP5_STRUCTURE', missing.length === 0 ? 'OK' : 'MISSING:' + missing.join(','));

  const wantIdx = ['idx_archive_tenant_session', 'idx_archive_tenant_archived'];
  const [idxRows] = await conn.query(
    'SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',
    [DB.database, 't_ai_session_archive']
  );
  const haveIdx = idxRows.map((r) => r.INDEX_NAME);
  const missingIdx = wantIdx.filter((i) => !haveIdx.includes(i));
  rec('STEP6_INDEX', missingIdx.length === 0 ? 'OK' : 'MISSING:' + missingIdx.join(','));

  const [[c1]] = await conn.query('SELECT COUNT(*) c FROM t_ai_session_archive');
  rec('STEP7_EXISTING_DATA', 'rows=' + c1.c + ' -> ' + (c1.c === c0.c ? 'OK' : 'LOST'));

  // 真实：归档
  await conn.query(
    "UPDATE t_ai_session_archive SET archived=1, archived_at=NOW(3) WHERE tenant_id='tA' AND session_id='sA1'"
  );
  const [[a1]] = await conn.query(
    "SELECT archived, archived_at FROM t_ai_session_archive WHERE tenant_id='tA' AND session_id='sA1'"
  );
  rec('STEP8_ARCHIVE', 'archived=' + a1.archived + ' at=' + (a1.archived_at ? 'set' : 'null') +
    ' -> ' + (Number(a1.archived) === 1 && a1.archived_at ? 'OK' : 'FAIL'));

  // 真实：幂等（已归档再归档不刷新时间）
  const [[before2]] = await conn.query(
    "SELECT archived_at FROM t_ai_session_archive WHERE tenant_id='tA' AND session_id='sA1'"
  );
  const [upd] = await conn.query(
    "UPDATE t_ai_session_archive SET archived=1, archived_at=NOW(3) WHERE tenant_id='tA' AND session_id='sA1' AND archived=0"
  );
  const [[after2]] = await conn.query(
    "SELECT archived_at FROM t_ai_session_archive WHERE tenant_id='tA' AND session_id='sA1'"
  );
  const sameTs = String(before2.archived_at) === String(after2.archived_at);
  rec('STEP9_ARCHIVE_IDEMPOTENT', 'affected=' + upd.affectedRows + ' ts_same=' + sameTs +
    ' -> ' + (upd.affectedRows === 0 && sameTs ? 'OK' : 'FAIL'));

  // 真实：重命名
  await conn.query(
    "UPDATE t_ai_session_archive SET title='季度复盘' WHERE tenant_id='tA' AND session_id='sA1'"
  );
  const [[rn]] = await conn.query(
    "SELECT title FROM t_ai_session_archive WHERE tenant_id='tA' AND session_id='sA1'"
  );
  rec('STEP10_RENAME', 'title=' + rn.title + ' -> ' + (rn.title === '季度复盘' ? 'OK' : 'FAIL'));

  // 真实：软删（行仍在，可恢复）
  await conn.query(
    "UPDATE t_ai_session_archive SET deleted=1, deleted_at=NOW(3) WHERE tenant_id='tA' AND session_id='sA2'"
  );
  const [[sd]] = await conn.query(
    "SELECT deleted, deleted_at FROM t_ai_session_archive WHERE tenant_id='tA' AND session_id='sA2'"
  );
  rec('STEP11_SOFT_DELETE', 'deleted=' + sd.deleted + ' at=' + (sd.deleted_at ? 'set' : 'null') +
    ' -> ' + (Number(sd.deleted) === 1 && sd.deleted_at ? 'OK' : 'FAIL'));

  // 真实：恢复删除
  await conn.query(
    "UPDATE t_ai_session_archive SET deleted=0, deleted_at=NULL WHERE tenant_id='tA' AND session_id='sA2'"
  );
  const [[ud]] = await conn.query(
    "SELECT deleted, deleted_at FROM t_ai_session_archive WHERE tenant_id='tA' AND session_id='sA2'"
  );
  rec('STEP12_UNDELETE', 'deleted=' + ud.deleted + ' -> ' + (Number(ud.deleted) === 0 ? 'OK' : 'FAIL'));

  // 真实：租户隔离（tA 查不到 tB 的会话）
  const [[iso]] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_session_archive WHERE tenant_id='tA' AND session_id='sB1'"
  );
  rec('STEP13_TENANT_ISOLATION', 'tA_query_sB1=' + iso.c + ' -> ' + (iso.c === 0 ? 'OK' : 'LEAK'));

  // 真实：列表默认排除软删
  await conn.query(
    "UPDATE t_ai_session_archive SET deleted=1, deleted_at=NOW(3) WHERE tenant_id='tA' AND session_id='sA2'"
  );
  const [[vis]] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_session_archive WHERE tenant_id='tA' AND (deleted IS NULL OR deleted=0)"
  );
  const [[allT]] = await conn.query(
    "SELECT COUNT(*) c FROM t_ai_session_archive WHERE tenant_id='tA'"
  );
  rec('STEP14_LIST_FILTER', 'visible_tA=' + vis.c + ' all_tA=' + allT.c +
    ' -> ' + (vis.c === 1 && allT.c === 2 ? 'OK' : 'UNEXPECTED'));

  await conn.end();

  const conn2 = await mysql.createConnection(DB);
  const [[recon]] = await conn2.query(
    'SELECT COUNT(*) c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',
    [DB.database, 't_ai_session_archive']
  );
  rec('STEP15_RECONNECT', 'cols=' + recon.c + ' -> ' + (recon.c >= 15 ? 'OK' : 'UNEXPECTED'));
  await conn2.end();

  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const failed = out.filter((l) => /FAIL|MISSING|LOST|LEAK|UNEXPECTED/.test(l));
  rec('RESULT', failed.length === 0 ? 'PASS' : 'FAIL:' + failed.join('|'));
  fs.writeFileSync(EVIDENCE_DIR + '/migrate-raw.txt', out.join('\n') + '\n', 'utf8');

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