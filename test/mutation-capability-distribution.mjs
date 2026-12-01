#!/usr/bin/env node
/**
 * AI-AGENT-CAPABILITY-DISTRIBUTION-01 mutation 装置（5 类）
 *
 * M1 跨租户读：resolve 查询丢弃 tenantId → 隔离反测红
 * M2 员工层绕过：resolveForTarget 总是返回空 → 员工能力不可见反测红
 * M3 记忆层非法值不跳过：invalid_memory_value 不被拦截 → 非法值被当作合法能力反测红
 * M4 优先级失效：priority 比较反向（低层覆盖高层）→ memory disable 不能覆盖 central enable 反测红
 * M5 输入校验失效：tenantId 空值不被拒绝 → 空租户能解析反测红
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
const SPEC = 'src/capability-market/capability-resolver.service.spec.ts';
const SERVICE = 'src/capability-market/capability-resolver.service.ts';
const EVIDENCE_DIR =
  'D:/Users/ZXQL/ZXQL-WORK/projects/ai/evidence/AI-AGENT-CAPABILITY-DISTRIBUTION-01';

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
    name: '跨租户读（resolve 查询丢弃 tenantId）',
    apply(s) {
      return s.replace(
        /const tenant = typeof tenantId === 'string' \? tenantId\.trim\(\) : '';/,
        "const tenant = typeof tenantId === 'string' ? 'tA' : '';"
      );
    },
  },
  {
    id: 'M2',
    name: '员工层绕过（resolveForTarget 总是返回空）',
    apply(s) {
      return s.replace(
        /const employeeBindings = await this\.market\.resolveForTarget\(\s*tenant,\s*'employee',\s*employee,\s*\);/,
        'const employeeBindings: any[] = []; // M2 mutation: 员工绑定被绕过'
      );
    },
  },
  {
    id: 'M3',
    name: '记忆层非法值不跳过（invalid_memory_value 不被拦截）',
    apply(s) {
      return s.replace(
        /if \(!isObject\) \{\s*skips\.push\(\{[\s\S]*?\}\);\s*\} else/,
        'if (false) { // M3 mutation: 非法记忆值被当作合法能力\n        } else'
      );
    },
  },
  {
    id: 'M4',
    name: '优先级失效（低层覆盖高层）',
    apply(s) {
      return s.replace(
        /e\.priority >= prev\.priority/,
        'e.priority <= prev.priority'
      );
    },
  },
  {
    id: 'M5',
    name: '输入校验失效（tenantId 空值不被拒绝）',
    apply(s) {
      return s.replace(
        /if \(!tenant\) \{\s*throw new BadRequestException\(\{/,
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