#!/usr/bin/env node
/**
 * AI-AGENT-LEARNING-LOOP-01 mutation 装置（5 类）
 *
 * M1 跨租户读 ：listEvents 丢弃 tenantId → 隔离反测红
 * M2 跨用户读 ：scopeWhere 忽略 userId（当租户级处理）→ 隔离反测红
 * M3 去重失效 ：recordEvent 不查 dedupKey → 幂等反测红
 * M4 评分越界 ：recordRating 不校验 score 区间 → 区间反测红
 * M5 效果分错 ：computeEffectScore 用 fail/success 反向 → 效果回采反测红
 *
 * 每类：红 → 备份复原（SHA256 校验）→ 绿
 * fail-closed：变异 no-op（锚点未命中）记 red=98，装置异常记 red=99，均不算通过
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const WT = process.cwd();
const JEST = process.env.JEST_PATH || 'D:/Users/ZXQL/ZXQL-AI/node_modules/jest/bin/jest.js';
const SPEC = 'src/brain/learning/learning-loop.service.spec.ts';
const SERVICE = 'src/brain/learning/learning-loop.service.ts';
const EVIDENCE_DIR = 'D:/Users/ZXQL/ZXQL-WORK/projects/ai/evidence/AI-AGENT-LEARNING-LOOP-01';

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
    id: 'M1', name: '跨租户读（listEvents 丢弃 tenantId）',
    apply(s) {
      return s.replace(
        /const where: Record<string, unknown> = this\.scopeWhere\(\s*tenantId,\s*userId,?\s*\);/,
        'const where: Record<string, unknown> = { userId };'
      );
    },
  },
  {
    id: 'M2', name: '跨用户读（scopeWhere 忽略 userId，一律按租户级）',
    apply(s) {
      return s.replace(
        /userId: userId === undefined \|\| userId === null \? IsNull\(\) : userId,/,
        'userId: IsNull(),'
      );
    },
  },
  {
    id: 'M3', name: '去重失效（recordEvent 不查 dedupKey）',
    apply(s) {
      return s.replace(
        /if \(event\.dedupKey\) \{\s*\n\s*const dup = await this\.logRepo\.findOne\(\{[\s\S]*?\}\);\s*\n\s*if \(dup\) \{\s*\n\s*return \{ recorded: false, deduped: true, id: dup\.id \?\? null \};\s*\n\s*\}\s*\n\s*\}/,
        'if (false) { /* M3 mutation: 去重被移除 */ }'
      );
    },
  },
  {
    id: 'M4', name: '评分越界（recordEvent 不校验 score 区间）',
    apply(s) {
      return s.replace(
        /if \(s < MIN_SCORE \|\| s > MAX_SCORE\) \{[\s\S]*?\n\s*\}/,
        '/* M4 mutation: 区间校验被移除 */'
      );
    },
  },
  {
    id: 'M5', name: '效果分反向（computeEffectScore 用 fail-success）',
    apply(s) {
      return s.replace(
        /\(successCount - failCount\) \/ total/,
        '(failCount - successCount) / total'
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

// fail-closed 聚合：每类必须真实红（非 0、非 98/99）、复原绿（0）、SHA 复原一致
const bad = results.filter(
  (r) => !(r.redExit !== 0 && r.redExit !== 98 && r.redExit !== 99) || r.greenExit !== 0 || !r.restoredShaMatch
);
const allOk = results.length === mutations.length && bad.length === 0;
console.log('MUTATION_ALL_OK=' + allOk);
if (!allOk) {
  console.log('MUTATION_BAD=' + bad.map((r) => r.id + '(red=' + r.redExit + ',green=' + r.greenExit + ',restored=' + r.restoredShaMatch + ')').join(','));
}
fs.writeFileSync(
  EVIDENCE_DIR + '/mutation-summary.json',
  JSON.stringify({ total: mutations.length, allOk, bad: bad.map((r) => r.id) }, null, 2),
  'utf8'
);
process.exit(allOk ? 0 : 1);