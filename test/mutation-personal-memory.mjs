#!/usr/bin/env node
/**
 * AI-AGENT-PERSONAL-MEMORY-01 mutation 装置（4 类）
 *
 * M1 跨租户读 ：readFacts 丢掉 tenantId → 隔离反测红
 * M2 缺 userId  ：writeFact 允许空 userId（降级租户级）→ 拒绝反测红
 * M3 软删未过滤：readFacts 丢掉 deletedAt 条件 → 软删反测红
 * M4 过期未过滤：readFacts 不过滤 expiresAt → 过期反测红
 *
 * 每类：红 → 备份复原（SHA256 校验）→ 绿
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const WT = process.cwd();
const JEST = process.env.JEST_PATH || 'D:/Users/ZXQL/ZXQL-AI/node_modules/jest/bin/jest.js';
const SPEC = 'src/brain/memory/personal-memory.service.spec.ts';
const SERVICE = 'src/brain/memory/personal-memory.service.ts';
const EVIDENCE_DIR = 'D:/Users/ZXQL/ZXQL-WORK/projects/ai/evidence/AI-AGENT-PERSONAL-MEMORY-01';

const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const read = (p) => fs.readFileSync(p, 'utf8');
const write = (p, c) => fs.writeFileSync(p, c, 'utf8');

function runJest() {
  try {
    const out = execFileSync(process.execPath, [JEST, '--runInBand', SPEC], {
      cwd: WT, encoding: 'utf8', timeout: 300000,
      env: { ...process.env, NODE_PATH: 'D:/Users/ZXQL/ZXQL-AI/node_modules' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { exitCode: 0, out: String(out).slice(-3000) };
  } catch (e) {
    const out = String(e.stdout || '') + '\n' + String(e.stderr || '');
    return { exitCode: typeof e.status === 'number' ? e.status : 1, out: out.slice(-3000) };
  }
}

const svcPath = path.join(WT, SERVICE);

const mutations = [
  {
    id: 'M1', name: '跨租户读（readFacts 丢弃 tenantId）',
    apply(s) {
      return s.replace(
        '      where: {\n        tenantId,\n        userId,\n        scope,\n        deletedAt: IsNull(),\n      },',
        '      where: {\n        userId,\n        scope,\n        deletedAt: IsNull(),\n      },'
      );
    },
  },
  {
    id: 'M2', name: '缺 userId（writeFact 允许空 userId）',
    apply(s) {
      // 正则容忍 prettier 换行与缩进差异
      return s.replace(
        /if \(!userId\)\s*\n?\s*throw new Error\('writeFact: userId 必填（个人记忆不得写入租户级）'\);/,
        '// M2 mutation: userId 校验被移除'
      );
    },
  },
  {
    id: 'M3', name: '软删未过滤（readFacts 丢弃 deletedAt）',
    apply(s) {
      return s.replace(
        '      where: {\n        tenantId,\n        userId,\n        scope,\n        deletedAt: IsNull(),\n      },',
        '      where: {\n        tenantId,\n        userId,\n        scope,\n      },'
      );
    },
  },
  {
    id: 'M4', name: '过期未过滤（readFacts 返回过期事实）',
    apply(s) {
      return s.replace(
        '      .filter((r) => {\n        if (opts.includeExpired) return true;\n        if (!r.expiresAt) return true;\n        return r.expiresAt.getTime() > now;\n      })',
        '      .filter(() => true)'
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
    try { write(svcPath, before); } catch (e) { restoreErr = String((e && e.message) || e); }
    if (sha256(svcPath) !== beforeSha) restoreErr = (restoreErr || '') + ';sha-mismatch';
    green = runJest();
  }
  const afterSha = sha256(svcPath);
  const rec = {
    id: m.id, name: m.name, file: SERVICE,
    beforeSha, afterSha,
    restoredShaMatch: afterSha === beforeSha && !restoreErr,
    redExit: red.exitCode, greenExit: green.exitCode,
    redTail: red.out.slice(-1500), greenTail: green.out.slice(-500), restoreErr,
  };
  results.push(rec);
  fs.appendFileSync(reportPath, JSON.stringify(rec) + '\n', 'utf8');
  console.log(rec.id, rec.name, 'red=' + rec.redExit, 'green=' + rec.greenExit, 'restored=' + rec.restoredShaMatch);
}

// fail-closed：98=no-op、99=装置异常 不算"红"，必须真实测试失败
const selfCheck =
  results.length === 4 &&
  results.every(
    (r) =>
      r.redExit !== 0 && r.redExit !== 98 && r.redExit !== 99 &&
      r.greenExit === 0 && r.restoredShaMatch === true
  );

const summary = {
  task: 'AI-AGENT-PERSONAL-MEMORY-01',
  mutations: results.map((r) => ({
    id: r.id, name: r.name,
    redExit: r.redExit, greenExit: r.greenExit, restoredShaMatch: r.restoredShaMatch,
  })),
  selfCheck, allOk: selfCheck, exitCode: selfCheck ? 0 : 1,
  ts: new Date().toISOString(),
};
fs.writeFileSync(EVIDENCE_DIR + '/mutation-summary.json', JSON.stringify(summary, null, 2), 'utf8');
console.log('ALL_OK=' + selfCheck);
process.exit(selfCheck ? 0 : 1);
