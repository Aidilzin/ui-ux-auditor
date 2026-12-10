/**
 * Deterministic score math shared by score-evidence.mjs and set-status.mjs.
 *
 * Every piece of evidence keeps its place in `n` (so confidence does not swing as defects close), but a
 * defect that is VERIFIED (fixed and graded) or DEFERRED (waived with a rationale) contributes weight 0
 * instead of its negative penalty. Closing P0/P1s therefore moves the score; it does not just relabel them.
 */
export const SEV_ORDER = { P0: 0, P1: 1, P2: 2, P3: 3 };
export const SEV_WEIGHT = { P0: -5, P1: -3, P2: -2, P3: -1 };
export const RESOLVED = ['VERIFIED', 'DEFERRED'];

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

export function computeScore(weights, nRef) {
  const n = weights.length;
  if (n === 0) return { score100: 50, score4: 2.0, evidenceCount: 0, confidence: 0.75 };
  const sum = weights.reduce((a, b) => a + b, 0);
  const raw100 = clamp(50 + 8.0 * (sum / Math.sqrt(n)), 0, 100);
  const m = 0.75 + 0.25 * clamp(n / nRef, 0, 1);
  const final100 = 50 + (raw100 - 50) * m;
  return {
    score100: Number(final100.toFixed(1)),
    score4: Number(((final100 * 4) / 100).toFixed(2)),
    evidenceCount: n,
    confidence: Number(m.toFixed(3)),
  };
}

/** Penalty a defect currently contributes (0 once resolved). Older diagnoses without `weight` fall back to severity. */
export const effectiveWeight = (d) => (RESOLVED.includes(d.status) ? 0 : (typeof d.weight === 'number' ? d.weight : SEV_WEIGHT[d.severity] ?? -2));

/**
 * Recompute unifiedScore / domainScores / counts / scoreDelta in place from `defects` (+ `positiveEvidence`).
 * `positiveEvidence` = [{ domain, weight }] for non-defect evidence (weight >= 0).
 */
export function rescore(diag) {
  const positives = diag.positiveEvidence || [];
  const items = [...diag.defects.map((d) => ({ domain: d.domain || 'UX', weight: effectiveWeight(d) })), ...positives];
  diag.unifiedScore = computeScore(items.map((i) => i.weight), 50);
  const byDomain = {};
  for (const i of items) (byDomain[i.domain] ||= []).push(i.weight);
  diag.domainScores = Object.fromEntries(Object.entries(byDomain).map(([d, w]) => [d, computeScore(w, 20)]));
  if (typeof diag.baselineScore === 'number') diag.scoreDelta = Number((diag.unifiedScore.score100 - diag.baselineScore).toFixed(1));
  const count = (pred) => diag.defects.filter(pred).length;
  const open = (sev) => count((d) => d.severity === sev && !RESOLVED.includes(d.status));
  diag.counts = {
    P0: count((d) => d.severity === 'P0'), P1: count((d) => d.severity === 'P1'),
    P2: count((d) => d.severity === 'P2'), P3: count((d) => d.severity === 'P3'),
    openP0: open('P0'), openP1: open('P1'), openP2: open('P2'),
    verified: count((d) => d.status === 'VERIFIED'), deferred: count((d) => d.status === 'DEFERRED'),
  };
  return diag;
}
