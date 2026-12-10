#!/usr/bin/env node
/**
 * Apply verifier verdicts / waivers to .audit/diagnosis.json and .audit/state-matrix.json.
 *
 * Usage:
 *   node scripts/set-status.mjs --id <ID> [--location <loc>] --status VERIFIED|DEFERRED|FAIL|OPEN [--rationale "<why>"]
 *   node scripts/set-status.mjs --state <name> --status VERIFIED|DEFERRED|FAIL|OPEN [--rationale "<why>"]
 *   node scripts/set-status.mjs --verdicts <file.json>
 *       file: { "verdicts": [{ "id", "location"?, "status", "evidence"?, "rationale"? }],
 *               "states":   [{ "state", "status", "evidence"?, "rationale"? }] }
 *
 * Rules:
 *   - VERIFIED is only accepted for critic findings and state cells. Deterministic findings
 *     (source probe|static) resolve by disappearing from a fresh probe-matrix + score-evidence run.
 *   - DEFERRED always requires a rationale (waiver / ticket).
 *   - "FAIL — REVERT" is stored as FAIL with revert: true.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PATHS, readJson, writeJson } from './lib/session.mjs';
import { rescore } from './lib/score.mjs';

const DEFECT_STATUSES = ['OPEN', 'VERIFIED', 'DEFERRED', 'FAIL'];
// FAIL matches the verifier contract (05-sgv-verifier-prompt.md); like OPEN, it keeps the closure gate shut.
const STATE_STATUSES = ['OPEN', 'VERIFIED', 'DEFERRED', 'FAIL'];

function normalizeStatus(raw) {
  const s = String(raw || '').toUpperCase().trim();
  if (/^FAIL\b.*REVERT/.test(s)) return { status: 'FAIL', revert: true };
  return { status: s, revert: false };
}

export function applyDefectVerdict(diag, v) {
  const { status, revert } = normalizeStatus(v.status);
  if (!DEFECT_STATUSES.includes(status)) return `${v.id}: invalid status "${v.status}"`;
  const matches = (diag.defects || []).filter((d) => d.id === v.id && (v.location === undefined || d.location === v.location));
  if (!matches.length) return `${v.id}${v.location ? `@${v.location}` : ''}: no such defect in diagnosis.json`;
  if (matches.length > 1 && v.location === undefined) {
    return `${v.id}: ambiguous (${matches.length} matches); pass --location one of: ${matches.map((d) => d.location).join(' | ')}`;
  }
  const d = matches[0];
  if (status === 'VERIFIED' && d.source !== 'critic') {
    return `${v.id}@${d.location}: source "${d.source}" cannot be marked VERIFIED by hand — re-run probe-matrix.mjs + score-evidence.mjs; it resolves by disappearing.`;
  }
  if (status === 'DEFERRED' && !v.rationale) return `${v.id}@${d.location}: DEFERRED requires --rationale (waiver or ticket).`;
  d.status = status;
  if (v.rationale) d.rationale = v.rationale;
  if (v.evidence) d.evidence = v.evidence;
  if (revert) d.revert = true; else delete d.revert;
  return null;
}

export function applyStateVerdict(matrix, v) {
  const { status } = normalizeStatus(v.status);
  if (!STATE_STATUSES.includes(status)) return `state ${v.state}: invalid status "${v.status}"`;
  const cell = matrix.states?.[v.state];
  if (!cell) return `state ${v.state}: not in state-matrix.json (known: ${Object.keys(matrix.states || {}).join(', ')})`;
  if (status === 'DEFERRED' && !v.rationale) return `state ${v.state}: DEFERRED requires --rationale.`;
  cell.status = status;
  if (v.rationale) cell.rationale = v.rationale;
  if (v.evidence) cell.evidence = v.evidence;
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  const get = (f) => { const i = args.indexOf(f); return i !== -1 ? args[i + 1] : undefined; };

  let defectVerdicts = [];
  let stateVerdicts = [];
  const file = get('--verdicts');
  if (file) {
    const data = await readJson(file);
    if (!data) { console.error(`[set-status] cannot read ${file}`); process.exit(1); }
    defectVerdicts = data.verdicts || [];
    stateVerdicts = data.states || [];
  } else if (get('--id')) {
    defectVerdicts = [{ id: get('--id'), location: get('--location'), status: get('--status'), rationale: get('--rationale') }];
  } else if (get('--state')) {
    stateVerdicts = [{ state: get('--state'), status: get('--status'), rationale: get('--rationale') }];
  } else {
    console.error('Usage: set-status.mjs --id <ID> [--location <loc>] --status <S> [--rationale <r>] | --state <name> --status <S> | --verdicts <file>');
    process.exit(1);
  }

  const errors = [];
  let applied = 0;
  let scoreSummary;
  if (defectVerdicts.length) {
    const diag = await readJson(PATHS.diagnosis);
    if (!diag) { console.error('[set-status] .audit/diagnosis.json missing — run score-evidence.mjs first.'); process.exit(1); }
    for (const v of defectVerdicts) { const e = applyDefectVerdict(diag, v); e ? errors.push(e) : applied++; }
    rescore(diag); // verdicts change the score immediately, not only on the next score-evidence run
    scoreSummary = { score100: diag.unifiedScore.score100, scoreDelta: diag.scoreDelta, counts: diag.counts };
    diag.statusUpdatedAt = new Date().toISOString();
    await writeJson(PATHS.diagnosis, diag);
  }
  if (stateVerdicts.length) {
    const matrix = await readJson(PATHS.stateMatrix);
    if (!matrix) { console.error('[set-status] .audit/state-matrix.json missing — run preflight.mjs to seed it.'); process.exit(1); }
    for (const v of stateVerdicts) { const e = applyStateVerdict(matrix, v); e ? errors.push(e) : applied++; }
    await writeJson(PATHS.stateMatrix, matrix);
  }

  console.log(JSON.stringify({ applied, errors, ...(scoreSummary ? scoreSummary : {}) }, null, 2));
  process.exit(errors.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
