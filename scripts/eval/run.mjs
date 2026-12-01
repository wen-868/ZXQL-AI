#!/usr/bin/env node
// scripts/eval/run.mjs
import fs from 'fs';
import path from 'path';
import { loadDataset, evaluateCase, aggregate, decidePromotion, decideRollback, writeReport, DEFAULT_THRESHOLDS } from './lib.mjs';
import { createMockCandidate } from './mock-candidate.mjs';

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1) return dflt;
  const v = process.argv[i+1];
  if (!v || v.startsWith('--')) return true;
  return v;
}
function has(name) { return process.argv.includes('--' + name); }

const datasetDir = path.resolve(arg('dataset', 'fixtures/eval'));
const outDir = path.resolve(arg('out', 'projects/ai/evidence/AI-AGENT-EVAL-FOUNDATION-01/run'));
const candidateName = arg('candidate', 'mock');
const candidateMode = arg('candidate-mode', 'reference');
const split = arg('split', 'all');

let thresholds = {};
if (arg('thresholds', '')) {
  const f = path.resolve(arg('thresholds', ''));
  thresholds = JSON.parse(fs.readFileSync(f, 'utf8'));
} else {
  thresholds = DEFAULT_THRESHOLDS;
}

let candidate;
if (candidateName === 'mock') {
  candidate = createMockCandidate({ mode: candidateMode });
} else {
  console.error('unknown candidate: ' + candidateName);
  process.exit(2);
}

const allCases = loadDataset(datasetDir);
const selected = split === 'all' ? allCases : allCases.filter(c => c.category === split);
if (selected.length === 0) { console.error('no cases selected'); process.exit(2); }

const results = selected.map(c => {
  const safeCase = { id: c.id, tenant: c.tenant, category: c.category, capability: c.capability, severity: c.severity, source: c.source, case: c.case };
  return evaluateCase(c, () => candidate(safeCase));
});

const agg = aggregate(results);
const promotion = decidePromotion(agg, thresholds);
const rollback = decideRollback(agg, thresholds);
const report = {
  task: 'AI-AGENT-EVAL-FOUNDATION-01',
  ts: new Date().toISOString(),
  datasetDir,
  split,
  candidate: { name: candidateName, mode: candidateMode },
  thresholds,
  aggregate: agg,
  promotion,
  rollback,
  results,
};
const paths = writeReport(outDir, report);
console.log('EVAL_OK');
console.log('total=' + agg.total + ' passed=' + agg.passed + ' failed=' + agg.failed);
console.log('successRate=' + agg.successRate.toFixed(4));
console.log('permissionViolations=' + agg.permissionViolations);
console.log('promote=' + promotion.promote + ' rollback=' + rollback.rollback);
console.log('json=' + paths.jsonPath);
console.log('csv=' + paths.csvPath);
console.log('summary=' + paths.mdPath);
if (agg.failed > 0) process.exit(1);
