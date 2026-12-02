#!/usr/bin/env node
/**
 * AI-AGENT-MEMORY-SCHEMA-01 mutation 装置（4 类）
 *
 * M1 跨租户写   ：scopeWhere 丢掉 tenantId → 测试红
 * M2 缺 userId  ：scopeWhere 丢掉 userId → 测试红
 * M3 软删除未过滤：查询丢掉 deletedAt IS NULL → 测试红
 * M4 迁移不幂等 ：migration 去掉 information_schema 判定 → 静态检查红
 *
 * 每类：红 → 备份复原（SHA256 校验）→ 绿
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const WT = process.cwd();
const JEST = process.env.JEST_PATH || 'D:/Users/ZXQL/ZXQL-AI/node_modules/jest/bin/jest.js';
const SPEC = 'src/brain/memory/long-term-memory.service.spec.ts';
const SERVICE = 'src/brain/memory/long-term-memory.service.ts';
const MIGRATION = 'migrations/024_memory_schema.sql';
const EVIDENCE_DIR =
  'D:/Users/ZXQL/ZXQL-WORK/projects/ai/evidence/AI-AGENT-MEMORY-SCHEMA-01';

function sha256(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}
function read(p) {
  return fs.readFileSync(p, 'utf8');
}
function write(p, c) {
  fs.writeFileSync(p, c, 'utf8');
}

function runJest() {
  try {
    const out = execFileSync(process.execPath, [JEST, '--runInBand', SPEC], {
      cwd: WT,
      encoding: 'utf8',
      timeout: 300000,
      env: { ...process.env, NODE_PATH: 'D:/Users/ZXQL/ZXQL-AI/node_modules' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { exitCode: 0, out: String(out).slice(-3000) };
  } catch (e) {
    const out = String(e.stdout || '') + '\n' + String(e.stderr || '');
    return { exitCode: typeof e.status === 'number' ? e.status : 1, out: out.slice(-3000) };
  }
}

/**
 * M4 静态幂等检查
 *
 * 每个 ALTER TABLE ... ADD COLUMN / CREATE INDEX 必须以「独立字符串行 + IF( 包裹」形式出现：
 *
 *   SET @x_exists := ( SELECT COUNT(1) FROM information_schema.XXX ... );
 *   SET @x_ddl := IF(
 *     @x_exists = 0,
 *     'ALTER TABLE ...',     <-- 独立行，trim 后以 ' 开头
 *     'SELECT 1'
 *   );
 *
 * 反例（非幂等，直接内联 DDL）：
 *   SET @x_ddl := 'ALTER TABLE ...';
 *
 * 判定：含 ADD COLUMN / CREATE INDEX 的行，若 trim 后不以 ' 开头 ⇒ 内联形式 ⇒ 非幂等。
 * 若以 ' 开头，则向上找最近的非空行必须是「@xxx_exists = 0,」形式。
 */
function checkMigrationIdempotent(sql) {
  const problems = [];
  const lines = sql.split('\n');
  lines.forEach((line, i) => {
    const t = line.trim();
    const isDdl =
      /ALTER TABLE .* ADD COLUMN/i.test(t) || /CREATE (UNIQUE )?INDEX /i.test(t);
    if (!isDdl) return;
    // 独立字符串行必须以单引号开头
    if (!t.startsWith("'")) {
      problems.push(
        'line ' + (i + 1) + ': DDL 内联在 SET 语句中（未用 IF( 包裹）'
      );
      return;
    }
    // 向上找最近非空行，必须是 @xxx_exists = 0,
    let j = i - 1;
    while (j >= 0 && lines[j].trim() === '') j--;
    if (j < 0 || !/^@[A-Za-z0-9_]+_exists = 0,$/.test(lines[j].trim())) {
      problems.push('line ' + (i + 1) + ': DDL 前缺少 @xxx_exists = 0 判定分支');
    }
  });
  return problems;
}

const svcPath = path.join(WT, SERVICE);
const migPath = path.join(WT, MIGRATION);

const mutations = [
  {
    id: 'M1',
    name: '跨租户写（scopeWhere 丢弃 tenantId）',
    target: 'service',
    apply(s) {
      return s.replace(
        '    return {\n      tenantId,\n      userId:',
        '    return {\n      userId:'
      );
    },
  },
  {
    id: 'M2',
    name: '缺 userId（scopeWhere 丢弃 userId）',
    target: 'service',
    apply(s) {
      return s.replace(
        '      userId: userId === undefined || userId === null ? IsNull() : userId,',
        '      userId: IsNull(),'
      );
    },
  },
  {
    id: 'M3',
    name: '软删除未过滤（查询丢弃 deletedAt IS NULL）',
    target: 'service',
    apply(s) {
      return s.replace(
        '      where: { ...scope, deletedAt: IsNull() },\n      take: 100,',
        '      where: { ...scope },\n      take: 100,'
      );
    },
  },
  {
    id: 'M4',
    name: '迁移不幂等（去掉 information_schema 判定）',
    target: 'migration',
    apply(s) {
      return s.replace(
        "SET @profile_user_id_ddl := IF(\n  @profile_user_id_exists = 0,\n  'ALTER TABLE t_ai_ltm_profile ADD COLUMN user_id VARCHAR(64) NULL COMMENT ''用户ID（可选）'' AFTER tenant_id',\n  'SELECT 1'\n);",
        "SET @profile_user_id_ddl := 'ALTER TABLE t_ai_ltm_profile ADD COLUMN user_id VARCHAR(64) NULL COMMENT ''用户ID（可选）'' AFTER tenant_id';"
      );
    },
  },
];

const results = [];
const reportPath = EVIDENCE_DIR + '/mutation-red-green.jsonl';
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
fs.writeFileSync(reportPath, '', 'utf8');

for (const m of mutations) {
  const targetPath = m.target === 'migration' ? migPath : svcPath;
  const before = read(targetPath);
  const beforeSha = sha256(targetPath);
  let red = { exitCode: -1, out: '' };
  let green = { exitCode: -1, out: '' };
  let restoreErr = null;
  try {
    const mutated = m.apply(before);
    if (mutated === before) {
      red = { exitCode: 98, out: 'mutation no-op: anchor pattern not found' };
    } else {
      write(targetPath, mutated);
      if (m.target === 'migration') {
        const problems = checkMigrationIdempotent(mutated);
        red =
          problems.length > 0
            ? { exitCode: 1, out: 'idempotency check failed: ' + problems.join('; ') }
            : { exitCode: 0, out: 'no idempotency problem detected (mutation ineffective)' };
      } else {
        red = runJest();
      }
    }
  } catch (e) {
    red = { exitCode: 99, out: String((e && e.stack) || e) };
  } finally {
    try {
      write(targetPath, before);
    } catch (e) {
      restoreErr = String((e && e.message) || e);
    }
    const afterRestoreSha = sha256(targetPath);
    if (afterRestoreSha !== beforeSha) {
      restoreErr = (restoreErr || '') + ';sha-mismatch';
    }
    if (m.target === 'migration') {
      const problems = checkMigrationIdempotent(read(targetPath));
      green =
        problems.length === 0
          ? { exitCode: 0, out: 'idempotency check passed after restore' }
          : { exitCode: 1, out: 'restored file still not idempotent' };
    } else {
      green = runJest();
    }
  }
  const afterSha = sha256(targetPath);
  const rec = {
    id: m.id,
    name: m.name,
    target: m.target,
    file: m.target === 'migration' ? MIGRATION : SERVICE,
    beforeSha,
    afterSha,
    restoredShaMatch: afterSha === beforeSha && !restoreErr,
    redExit: red.exitCode,
    greenExit: green.exitCode,
    redTail: red.out.slice(-1500),
    greenTail: green.out.slice(-500),
    restoreErr,
  };
  results.push(rec);
  fs.appendFileSync(reportPath, JSON.stringify(rec) + '\n', 'utf8');
  console.log(
    rec.id,
    rec.name,
    'red=' + rec.redExit,
    'green=' + rec.greenExit,
    'restored=' + rec.restoredShaMatch
  );
}

// fail-closed：98=no-op、99=装置异常 均不算"红"，必须真实测试失败（>=1 且非 98/99）
const selfCheck =
  results.length === 4 &&
  results.every(
    (r) =>
      r.redExit !== 0 &&
      r.redExit !== 98 &&
      r.redExit !== 99 &&
      r.greenExit === 0 &&
      r.restoredShaMatch === true
  );
const summary = {
  task: 'AI-AGENT-MEMORY-SCHEMA-01',
  mutations: results.map((r) => ({
    id: r.id,
    name: r.name,
    target: r.target,
    redExit: r.redExit,
    greenExit: r.greenExit,
    restoredShaMatch: r.restoredShaMatch,
  })),
  selfCheck,
  allOk: selfCheck,
  exitCode: selfCheck ? 0 : 1,
  ts: new Date().toISOString(),
};
fs.writeFileSync(
  EVIDENCE_DIR + '/mutation-summary.json',
  JSON.stringify(summary, null, 2),
  'utf8'
);
console.log('ALL_OK=' + selfCheck);
process.exit(selfCheck ? 0 : 1);
