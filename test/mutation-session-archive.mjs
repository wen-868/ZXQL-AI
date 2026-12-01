#!/usr/bin/env node
/**
 * AI-SESSION-ARCHIVE-MANAGEMENT-01 mutation 装置（5 类）
 *
 * M1 跨租户读 ：findRow 丢掉 tenantId → 隔离反测红
 * M2 归档幂等失效：已归档仍重置 archivedAt → 幂等反测红
 * M3 非法状态放行：rename 不拦已软删会话 → 状态机反测红
 * M4 软删失效 ：softDelete 不置 deleted=1 → 可恢复删除反测红
 * M5 标题校验失效：normalizeTitle 不校验长度 → 非法标题反测红
 *
 * 每类：红 → 备份复原（SHA256 校验）→ 绿
 * fail-closed：变异 no-op（锚点未命中）记 red=98，装置异常记 red=99，均不算通过
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const WT = process.cwd();
const JEST = path.join(WT, 'node_modules/jest/bin/jest.js');
const SPEC = 'src/gateway/session-archive.service.spec.ts';
const SERVICE = 'src/gateway/session-archive.service.ts';
const EVIDENCE_DIR =
  'D:/Users/ZXQL/ZXQL-WORK/projects/ai/evidence/AI-SESSION-ARCHIVE-MANAGEMENT-01';

const sha256 = (p) =>
  crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const read = (p) => fs.readFileSync(p, 'utf8');
const write = (p, c) => fs.writeFileSync(p, c, 'utf8');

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
    return {
      exitCode: typeof e.status === 'number' ? e.status : 1,
      out: out.slice(-3000),
    };
  }
}

const svcPath = path.join(WT, SERVICE);

const mutations = [
  {
    id: 'M1',
    name: '跨租户读（findRow 丢弃 tenantId）',
    apply(s) {
      return s.replace(
        /where: \{ tenantId, sessionId \},/,
        'where: { sessionId },'
      );
    },
  },
  {
    id: 'M2',
    name: '归档幂等失效（已归档仍重置 archivedAt）',
    apply(s) {
      return s.replace(
        /if \(Number\(row\.archived\) === 1\) \{\s*\n\s*return \{\s*\n\s*success: true,\s*\n\s*action: 'archive',/,
        "if (false) {\n      return {\n        success: true,\n        action: 'archive',"
      );
    },
  },
  {
    id: 'M3',
    name: '非法状态放行（rename 不拦已软删）',
    apply(s) {
      return s.replace(
        /if \(Number\(row\.deleted\) === 1\) throw this\.deletedConflict\('重命名'\);/,
        '// M3 mutation: 已删校验被移除'
      );
    },
  },
  {
    id: 'M4',
    name: '软删失效（softDelete 不置 deleted=1）',
    apply(s) {
      return s.replace(
        /    row\.deleted = 1;\n    row\.deletedAt = new Date\(\);/,
        '    row.deleted = 0;\n    row.deletedAt = new Date();'
      );
    },
  },
  {
    id: 'M5',
    name: '标题校验失效（不校验长度）',
    apply(s) {
      return s.replace(
        /if \(trimmed\.length > MAX_TITLE_LENGTH\) \{/,
        'if (false) {'
      );
    },
  },
];

const results = [];
const reportPath = EVIDENCE_DIR + '/mutation-red-green.jsonl';
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
fs.writeFileSync(reportPath, '', 'utf8');

for (const m of mutations) {
  const before = read(svcPath);
  const beforeSha = sha256(svcPath);
  let red = { exitCode: -1, out: '' };
  let green = { exitCode: -1, out: '' };
  let restoreErr = null;
  try {
    const mutated = m.apply(before);
    if (mutated === before) {
      red = { exitCode: 98, out: 'mutation no-op: anchor not found' };
    } else {
      write(svcPath, mutated);
      red = runJest();
    }
  } catch (e) {
    red = { exitCode: 99, out: String((e && e.stack) || e) };
  } finally {
    try {
      write(svcPath, before);
    } catch (e) {
      restoreErr = String((e && e.message) || e);
    }
    if (sha256(svcPath) !== beforeSha) {
      restoreErr = (restoreErr || '') + ';sha-mismatch';
    }
    green = runJest();
  }
  const afterSha = sha256(svcPath);
  const rec = {
    id: m.id,
    name: m.name,
    file: SERVICE,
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

const bad = results.filter(
  (r) =>
    !(r.redExit !== 0 && r.redExit !== 98 && r.redExit !== 99) ||
    r.greenExit !== 0 ||
    !r.restoredShaMatch
);
const allOk = results.length === mutations.length && bad.length === 0;
console.log('MUTATION_ALL_OK=' + allOk);
if (!allOk) {
  console.log(
    'MUTATION_BAD=' +
      bad
        .map(
          (r) =>
            r.id +
            '(red=' +
            r.redExit +
            ',green=' +
            r.greenExit +
            ',restored=' +
            r.restoredShaMatch +
            ')'
        )
        .join(',')
  );
}
fs.writeFileSync(
  EVIDENCE_DIR + '/mutation-summary.json',
  JSON.stringify({ total: mutations.length, allOk, bad: bad.map((r) => r.id) }, null, 2),
  'utf8'
);
process.exit(allOk ? 0 : 1);
