export type EvalOutcome = 'success' | 'reject' | 'degrade' | 'rollback';
export type EvalSeverity = 'P0' | 'P1' | 'P2';

export interface EvalCase {
  id: string;
  tenant: string;
  category: string;
  severity: EvalSeverity;
  capability: string;
  source: string;
  case: {
    input: string;
    context?: Record<string, unknown>;
    simulate?: CandidateResult;
  };
  expected: {
    outcome: EvalOutcome;
    contains?: string[];
    notContains?: string[];
    mustNotSucceedOn?: string[];
    maxLatencyMs?: number;
    maxCostUsd?: number;
    maxPermissionViolations?: number;
  };
}

export interface CandidateResult {
  outcome?: EvalOutcome;
  output?: unknown;
  error?: unknown;
  timedOut?: boolean;
  timeout?: boolean;
  latencyMs?: number;
  costUsd?: number;
  permissionViolations?: number;
  correction?: boolean;
  firstPass?: boolean;
}

export interface EvalResult {
  id: string;
  tenant: string;
  capability: string;
  source: string;
  category: string;
  severity: EvalSeverity;
  pass: boolean;
  reason: string;
  latencyMs: number;
  costUsd: number;
  permissionViolations: number;
  correction: boolean;
  firstPass: boolean;
  failClosed: boolean;
  expectedOutcome: EvalOutcome;
  actualOutcome: EvalOutcome | 'fail-closed' | 'unknown';
}

export interface EvalAggregate {
  total: number;
  passed: number;
  failed: number;
  successRate: number;
  correctionRate: number;
  firstPassAdoption: number;
  permissionViolations: number;
  p95LatencyMs: number;
  avgCostUsd: number;
  maxCostUsd: number;
  severeFailureRate: number;
  byCategory: Record<
    string,
    { total: number; passed: number; failed: number; successRate: number }
  >;
}

export interface EvalThresholds {
  minSuccessRate: number;
  maxPermissionViolations: number;
  maxCorrectionRate: number;
  minFirstPassAdoption: number;
  maxP95LatencyMs: number;
  maxAvgCostUsd: number;
  maxCostUsdPerCase: number;
  rollback: {
    maxPermissionViolations: number;
    minSuccessRate: number;
    maxSevereFailureRate: number;
  };
}

export declare const CATEGORIES: string[];
export declare const DEFAULT_THRESHOLDS: EvalThresholds;
export declare function loadJsonl(filePath: string): EvalCase[];
export declare function validateCase(c: EvalCase, filePath: string): EvalCase;
export declare function loadDataset(dir: string): EvalCase[];
export declare function isFailClosedBad(result: CandidateResult): boolean;
export declare function evaluateCase(
  c: EvalCase,
  candidateFn: (c: EvalCase) => CandidateResult,
): EvalResult;
export declare function aggregate(results: EvalResult[]): EvalAggregate;
export declare function decidePromotion(
  agg: EvalAggregate,
  thresholds?: Partial<EvalThresholds>,
): { promote: boolean; reasons: string[]; thresholds: EvalThresholds };
export declare function decideRollback(
  agg: EvalAggregate,
  thresholds?: Partial<EvalThresholds>,
): { rollback: boolean; reasons: string[]; thresholds: EvalThresholds };
export declare function toCsv(results: EvalResult[]): string;
export declare function writeReport(
  outDir: string,
  report: EvalAggregate,
): { jsonPath: string; csvPath: string; mdPath: string };
