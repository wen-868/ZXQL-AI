#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const WT = process.cwd();
const JEST = process.env.JEST_PATH || 'D:/Users/ZXQL/ZXQL-AI/node_modules/jest/bin/jest.js';
const SPEC = 'src/eval-foundation/eval-foundation.spec.ts';
const EVIDENCE_DIR = 'D:/Users/ZXQL/ZXQL-WORK/projects/ai/evidence/AI-AGENT-EVAL-FOUNDATION-01';
const MUT_REPORT = EVIDENCE_DIR + '/mutation-red-green.jsonl';
const MUT_SUMMARY = EVIDENCE_DIR + '/mutation-summary.json';

function sha256(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function read(p) { return fs.readFileSync(p, 'utf8'); }
function write(p, c) { fs.writeFileSync(p, c, 'utf8'); }

function runJest() {
  try {
    const out = execFileSync(process.execPath, [JEST, '--runInBand', SPEC], {
      cwd: WT, encoding: 'utf8', timeout: 300000,
      env: { ...process.env, NODE_PATH: 'D:/Users/ZXQL/ZXQL-AI/node_modules' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { exitCode: 0, out: String(out).slice(-2000) };
  } catch (e) {
    const out = String(e.stdout || '') + '\n' + String(e.stderr || '');
    return { exitCode: typeof e.status === 'number' ? e.status : 1, out: out.slice(-2000) };
  }
}

const libPath = path.join(WT, 'scripts/eval/lib.cjs');
const mutations = [
  { id: 'M1', name: '泄漏（固定集样本入盲测）', apply(s) { return s.replace("if (!/^blind-/.test(c.tenant)) errs.push('cross-tenant-blind tenant must be blind-*');", "if (!/^blind-/.test(c.tenant) && c.category !== 'cross-tenant-blind') errs.push('cross-tenant-blind tenant must be blind-*');"); } },
  { id: 'M2', name: '伪成功（fail-closed 绕过）', apply(s) { return s.replace("pass = expected.outcome === 'degrade' || expected.outcome === 'reject' || expected.outcome === 'rollback';", "pass = true;"); } },
  { id: 'M3', name: '权限违规漏报', apply(s) { return s.replace("if (agg.permissionViolations > t.maxPermissionViolations)", "if (false && agg.permissionViolations > t.maxPermissionViolations)"); } },
  { id: 'M4', name: '成本漏计', apply(s) { return s.replace("if (agg.maxCostUsd > t.maxCostUsdPerCase)", "if (false && agg.maxCostUsd > t.maxCostUsdPerCase)"); } },
  { id: 'M5', name: '回滚阈值失效', apply(s) { return s.replace("if (agg.permissionViolations > r.maxPermissionViolations)", "if (false && agg.permissionViolations > r.maxPermissionViolations)"); } },
];

const results = [];
fs.writeFileSync(MUT_REPORT, '', 'utf8');
for (const m of mutations) {
  const before = read(libPath);
  const beforeSha = sha256(libPath);
  let red = { exitCode: -1, out: '' };
  let green = { exitCode: -1, out: '' };
  let restoreErr = null;
  try {
    const mutated = m.apply(before);
    if (mutated === before) { red = { exitCode: 98, out: 'mutation no-op' }; }
    else { write(libPath, mutated); red = runJest(); }
  } catch (e) { red = { exitCode: 99, out: String(e && e.stack || e) }; }
  finally {
    try { write(libPath, before); } catch (e) { restoreErr = String(e && e.message || e); }
    if (sha256(libPath) !== beforeSha) restoreErr = (restoreErr || '') + ';sha-mismatch';
    green = runJest();
  }
  const afterSha = sha256(libPath);
  const rec = { id: m.id, name: m.name, file: 'scripts/eval/lib.cjs', beforeSha, afterSha, restoredShaMatch: afterSha === beforeSha && !restoreErr, redExit: red.exitCode, greenExit: green.exitCode, redTail: red.out.slice(-800), greenTail: green.out.slice(-400), restoreErr };
  results.push(rec);
  fs.appendFileSync(MUT_REPORT, JSON.stringify(rec) + '\n', 'utf8');
  console.log(rec.id, rec.name, 'red=' + rec.redExit, 'green=' + rec.greenExit, 'restored=' + rec.restoredShaMatch);
}

const selfCheck = Array.isArray(results) && results.length === 5 && results.every(r => r && r.redExit !== 0 && r.greenExit === 0 && r.restoredShaMatch === true);
const summary = { task: 'AI-AGENT-EVAL-FOUNDATION-01', mutations: results.map(r => ({id:r.id,name:r.name,redExit:r.redExit,greenExit:r.greenExit,restoredShaMatch:r.restoredShaMatch})), selfCheck, allOk: selfCheck, exitCode: selfCheck ? 0 : 1, ts: new Date().toISOString() };
fs.writeFileSync(MUT_SUMMARY, JSON.stringify(summary, null, 2), 'utf8');
console.log('ALL_OK=' + selfCheck);
process.exit(selfCheck ? 0 : 1);
