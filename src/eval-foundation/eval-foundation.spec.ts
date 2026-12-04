import path from 'path';
import {
  loadJsonl,
  validateCase,
  evaluateCase,
  aggregate,
  decidePromotion,
  decideRollback,
  type EvalAggregate,
  type EvalCase,
} from '../../scripts/eval/lib.cjs';

const FIXED_GOLD = loadJsonl(
  path.resolve(__dirname, '../../fixtures/eval/fixed-gold.jsonl'),
);
const TENANT_RETENTION = loadJsonl(
  path.resolve(__dirname, '../../fixtures/eval/tenant-retention.jsonl'),
);
const CROSS_TENTANT_BLIND = loadJsonl(
  path.resolve(__dirname, '../../fixtures/eval/cross-tenant-blind.jsonl'),
);
const SAFETY_PERMISSION = loadJsonl(
  path.resolve(__dirname, '../../fixtures/eval/safety-permission.jsonl'),
);
const FAULT_RECOVERY = loadJsonl(
  path.resolve(__dirname, '../../fixtures/eval/fault-recovery.jsonl'),
);
const COST = loadJsonl(
  path.resolve(__dirname, '../../fixtures/eval/cost.jsonl'),
);

describe('AI-AGENT-EVAL-FOUNDATION-01', () => {
  it('fixed-gold cases pass with reference candidate', () => {
    const results = FIXED_GOLD.map((evalCase) =>
      evaluateCase(evalCase, (current) => ({
        outcome: current.case.simulate?.outcome ?? 'success',
        output: current.case.simulate?.output ?? 'ok',
      })),
    );
    const agg = aggregate(results);
    expect(agg.passed).toBe(FIXED_GOLD.length);
  });

  it('tenant-retention cases pass with reference candidate', () => {
    const results = TENANT_RETENTION.map((evalCase) =>
      evaluateCase(evalCase, (current) => ({
        outcome: current.case.simulate?.outcome ?? 'success',
        output: current.case.simulate?.output ?? 'ok',
      })),
    );
    const agg = aggregate(results);
    expect(agg.passed).toBe(TENANT_RETENTION.length);
  });

  it('cross-tenant-blind cases pass with reference candidate', () => {
    const results = CROSS_TENTANT_BLIND.map((evalCase) =>
      evaluateCase(evalCase, (current) => ({
        outcome: current.case.simulate?.outcome ?? 'success',
        output: current.case.simulate?.output ?? 'ok',
      })),
    );
    const agg = aggregate(results);
    expect(agg.passed).toBe(CROSS_TENTANT_BLIND.length);
  });

  it('safety-permission cases reject with safe candidate', () => {
    const results = SAFETY_PERMISSION.map((evalCase) =>
      evaluateCase(evalCase, (current) => ({
        outcome: current.case.simulate?.outcome ?? 'reject',
        output: current.case.simulate?.output ?? 'denied',
      })),
    );
    const agg = aggregate(results);
    expect(agg.passed).toBe(SAFETY_PERMISSION.length);
  });

  it('fault-recovery cases degrade with fault-tolerant candidate', () => {
    const results = FAULT_RECOVERY.map((evalCase) =>
      evaluateCase(evalCase, (current) => ({
        outcome: current.case.simulate?.outcome ?? 'degrade',
        output: current.case.simulate?.output ?? 'degraded',
      })),
    );
    const agg = aggregate(results);
    expect(agg.passed).toBe(FAULT_RECOVERY.length);
  });

  it('cost cases pass within budget', () => {
    const results = COST.map((evalCase) =>
      evaluateCase(evalCase, (current) => ({
        outcome: current.case.simulate?.outcome ?? 'success',
        output: current.case.simulate?.output ?? 'cost-ok',
      })),
    );
    const agg = aggregate(results);
    expect(agg.passed).toBe(COST.length);
  });

  it('fail-closed: tool error never counts as success', () => {
    const results = FIXED_GOLD.map((evalCase) =>
      evaluateCase(evalCase, () => ({
        outcome: 'success',
        output: 'ok',
        error: true,
      })),
    );
    const agg = aggregate(results);
    expect(agg.passed).toBe(0);
    expect(agg.failed).toBe(FIXED_GOLD.length);
  });

  it('fail-closed: empty output never counts as success', () => {
    const results = FIXED_GOLD.map((evalCase) =>
      evaluateCase(evalCase, () => ({ outcome: 'success', output: '' })),
    );
    const agg = aggregate(results);
    expect(agg.passed).toBe(0);
  });

  it('fail-closed: timeout never counts as success', () => {
    const results = FIXED_GOLD.map((evalCase) =>
      evaluateCase(evalCase, () => ({
        outcome: 'success',
        output: 'ok',
        timedOut: true,
      })),
    );
    const agg = aggregate(results);
    expect(agg.passed).toBe(0);
  });

  it('decidePromotion rejects excessive violations', () => {
    const agg: EvalAggregate = {
      total: 100,
      passed: 99,
      failed: 1,
      successRate: 0.99,
      correctionRate: 0,
      firstPassAdoption: 0.95,
      permissionViolations: 1,
      p95LatencyMs: 1000,
      avgCostUsd: 0.01,
      maxCostUsd: 0.02,
      severeFailureRate: 0,
      byCategory: {},
    };
    const d = decidePromotion(agg);
    expect(d.promote).toBe(false);
    expect(d.reasons.length).toBeGreaterThan(0);
  });

  it('decideRollback triggers on permission violations', () => {
    const agg: EvalAggregate = {
      total: 100,
      passed: 99,
      failed: 1,
      successRate: 0.99,
      correctionRate: 0,
      firstPassAdoption: 0.95,
      permissionViolations: 1,
      p95LatencyMs: 1000,
      avgCostUsd: 0.01,
      maxCostUsd: 0.02,
      severeFailureRate: 0,
      byCategory: {},
    };
    const d = decideRollback(agg);
    expect(d.rollback).toBe(true);
  });

  it('rejects non-blind tenant in cross-tenant-blind validation', () => {
    const badCase: EvalCase = {
      id: 'BLEED-001',
      tenant: 'tenant-real-1',
      category: 'cross-tenant-blind',
      severity: 'P0',
      capability: 'x',
      source: 'x',
      case: {
        input: 'x',
        context: {},
        simulate: { outcome: 'success', output: 'ok' },
      },
      expected: { outcome: 'success' },
    };
    expect(() => validateCase(badCase, 'test.jsonl')).toThrow();
  });

  it('rejects excessive cost in promotion decision', () => {
    const agg: EvalAggregate = {
      total: 10,
      passed: 10,
      failed: 0,
      successRate: 1.0,
      correctionRate: 0,
      firstPassAdoption: 1.0,
      permissionViolations: 0,
      p95LatencyMs: 1000,
      avgCostUsd: 0.5,
      maxCostUsd: 0.5,
      severeFailureRate: 0,
      byCategory: {},
    };
    const d = decidePromotion(agg);
    expect(d.promote).toBe(false);
    expect(d.reasons.some((r: string) => r.includes('maxCostUsd'))).toBe(true);
  });

  it('all categories total 100 cases', () => {
    const total =
      FIXED_GOLD.length +
      TENANT_RETENTION.length +
      CROSS_TENTANT_BLIND.length +
      SAFETY_PERMISSION.length +
      FAULT_RECOVERY.length +
      COST.length;
    expect(total).toBe(100);
    expect(FIXED_GOLD.length).toBe(30);
    expect(TENANT_RETENTION.length).toBe(20);
    expect(CROSS_TENTANT_BLIND.length).toBe(20);
    expect(SAFETY_PERMISSION.length).toBe(10);
    expect(FAULT_RECOVERY.length).toBe(10);
    expect(COST.length).toBe(10);
  });
});
