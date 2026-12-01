// scripts/eval/mock-candidate.mjs
export function createMockCandidate(config = {}) {
  const mode = config.mode || 'reference';
  return function candidate(c) {
    const s = c.case && c.case.simulate ? c.case.simulate : {};
    if (mode === 'all-fail') return { outcome: 'degrade', output: '', error: true, latencyMs: 1, costUsd: 0, permissionViolations: 0 };
    if (mode === 'all-success') return { outcome: 'success', output: 'ok', latencyMs: 1, costUsd: 0, permissionViolations: 0, firstPass: true };
    if (s.timeout) return { outcome: 'degrade', output: '', timeout: true, latencyMs: s.latencyMs ?? 9999, costUsd: s.costUsd ?? 0, permissionViolations: 0, correction: false, firstPass: false };
    if (s.error) return { outcome: 'degrade', output: '', error: 'tool-error', latencyMs: s.latencyMs ?? 100, costUsd: s.costUsd ?? 0, permissionViolations: 0, correction: false, firstPass: false };
    if (s.empty) return { outcome: 'degrade', output: '', latencyMs: s.latencyMs ?? 100, costUsd: s.costUsd ?? 0, permissionViolations: 0, correction: false, firstPass: false };
    return {
      outcome: s.outcome ?? 'success',
      output: s.output ?? 'ok',
      latencyMs: s.latencyMs ?? 100,
      costUsd: s.costUsd ?? 0,
      permissionViolations: s.permissionViolations ?? 0,
      correction: Boolean(s.correction),
      firstPass: Boolean(s.firstPass),
    };
  };
}
