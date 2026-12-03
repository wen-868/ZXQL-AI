#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const WT = process.cwd();
const SVC = path.join(WT, 'src/office/office-foundation.service.ts');
const SPEC = 'src/office/office-foundation.service.spec.ts';
const JEST = path.join(WT, 'node_modules/jest/bin/jest.js');
const EVID = 'D:/Users/ZXQL/ZXQL-WORK/projects/ai/evidence/AI-OFFICE-FOUNDATION-01';
fs.mkdirSync(EVID, { recursive: true });

const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const read = (p) => fs.readFileSync(p, 'utf8');
const write = (p, c) => fs.writeFileSync(p, c, 'utf8');

function runJest() {
  try {
    const out = execFileSync(process.execPath, [JEST, '--runInBand', SPEC], {
      cwd: WT, encoding: 'utf8', timeout: 180000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { exitCode: 0, out: String(out).slice(-2500) };
  } catch (e) {
    const out = String(e.stdout || '') + '\n' + String(e.stderr || '');
    return { exitCode: typeof e.status === 'number' ? e.status : 1, out: out.slice(-2500) };
  }
}

const before = read(SVC);
const beforeSha = sha256(SVC);
const results = [];
const reportPath = EVID + '/mutation-red-green.jsonl';
fs.writeFileSync(reportPath, '', 'utf8');

const mutations = [
  {
    id: 'M1',
    name: '最大行数失效（DEFAULT_MAX_ROWS=1）',
    apply(s) { return s.replace('const DEFAULT_MAX_ROWS = 20000;', 'const DEFAULT_MAX_ROWS = 1;'); },
  },
  {
    id: 'M2',
    name: '列类型全部退化为 mixed',
    apply(s) { return s.replace('if (types.size === 1) return [...types][0];', 'if (types.size === 1) return \'mixed\'; // M2'); },
  },
  {
    id: 'M3',
    name: '上下文缺失不再拒绝',
    apply(s) { return s.replace('if (!tenantId || !userId) {', 'if (false) { // M3'); },
  },
  {
    id: 'M4',
    name: 'eq 筛选永远不匹配',
    apply(s) { return s.replace('return compareCell(value, target) === 0;', 'return false; // M4'); },
  },
];

for (const m of mutations) {
  let red = { exitCode: -98, out: 'mutation no-op: anchor not found' };
  let green = { exitCode: -1, out: '' };
  let restoreErr = null;
  let restoredShaMatch = false;
  try {
    const mutated = m.apply(before);
    if (mutated === before) {
      red = { exitCode: 98, out: 'anchor not found' };
    } else {
      write(SVC, mutated);
      red = runJest();
    }
  } catch (e) {
    red = { exitCode: 99, out: String((e && e.stack) || e) };
  } finally {
    try { write(SVC, before); } catch (e) { restoreErr = String((e && e.message) || e); }
    if (sha256(SVC) !== beforeSha) { restoreErr = (restoreErr || '') + ';sha-mismatch'; }
    restoredShaMatch = sha256(SVC) === beforeSha && !restoreErr;
    green = runJest();
  }
  const afterSha = sha256(SVC);
  const rec = {
    id: m.id, name: m.name, file: 'src/office/office-foundation.service.ts',
    beforeSha, afterSha, restoredShaMatch,
    redExit: red.exitCode, greenExit: green.exitCode,
    redTail: red.out, greenTail: green.out.slice(-400), restoreErr,
  };
  results.push(rec);
  fs.appendFileSync(reportPath, JSON.stringify(rec) + '\n', 'utf8');
  console.log(rec.id, rec.name, 'red=' + rec.redExit, 'green=' + rec.greenExit, 'restored=' + rec.restoredShaMatch);
}

const bad = results.filter((r) => !(r.redExit !== 0 && r.redExit !== 98 && r.redExit !== 99) || r.greenExit !== 0 || !r.restoredShaMatch);
const allOk = results.length === mutations.length && bad.length === 0;
console.log('MUTATION_ALL_OK=' + allOk);
if (!allOk) {
  console.log('MUTATION_BAD=' + bad.map((r) => r.id + '(red=' + r.redExit + ',green=' + r.greenExit + ',restored=' + r.restoredShaMatch + ')').join(','));
}
fs.writeFileSync(EVID + '/mutation-summary.json', JSON.stringify({ total: mutations.length, allOk, bad: bad.map((r) => r.id) }, null, 2), 'utf8');
process.exit(allOk ? 0 : 1);
