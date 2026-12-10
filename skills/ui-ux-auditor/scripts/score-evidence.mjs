#!/usr/bin/env node
/**
 * Deterministic Evidence-Catalog Score Aggregator (fail-closed, deduplicated).
 *
 * Usage: node scripts/score-evidence.mjs [--probe <path>] [--static <path>] [--critic <path>] [--out <path>]
 * Defaults: .audit/artifacts/latest/{probe,static,critic-evidence}.json → .audit/diagnosis.json
 *
 * - Exits 1 if probe.json is missing (no evidence → no diagnosis → edit gate stays closed).
 * - Dedupes the same root cause across viewports (key: id + selector/rule) and lists viewports.
 * - Status carry-forward:  critic findings keep VERIFIED/DEFERRED;
 *                          probe/static findings keep DEFERRED only (still detected ⇒ OPEN).
 * - First run of a session snapshots latest artifacts into .audit/artifacts/baseline/.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PATHS, exists, projectRoot, readJson, readSession, writeJson } from './lib/session.mjs';
import { defectKey } from './lib/diagnosis.mjs';
import { SEV_ORDER, SEV_WEIGHT, computeScore, rescore } from './lib/score.mjs';

export { computeScore };

const worst = (a, b) => ((SEV_ORDER[a] ?? 9) <= (SEV_ORDER[b] ?? 9) ? a : b);

function severityFromWeight(w) {
  return w <= -5 ? 'P0' : w <= -3 ? 'P1' : w < 0 ? 'P2' : 'P3';
}

/**
 * Critic citations must point at real code. A `path/file.ext:LINE[:COL]` location is rejected when the file does
 * not exist under the project root or LINE is outside 1..lineCount. Selectors and other locations pass through.
 * Returns a reason string for rejects, or null.
 */
export async function checkCitation(location, root = projectRoot()) {
  const m = /^(.+?\.[A-Za-z0-9]+):(\d+)(?::\d+)?$/.exec(String(location || '').trim());
  if (!m) return null;
  const [, file, lineStr] = m;
  const line = Number(lineStr);
  const abs = path.resolve(root, file);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return `${file} is outside the project`;
  const text = await fs.readFile(abs, 'utf8').catch(() => null);
  if (text === null) return `${file} does not exist`;
  const lineCount = text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0);
  if (line < 1 || line > lineCount) return `line ${line} is outside ${file} (1-${lineCount})`;
  return null;
}

async function snapshotBaseline() {
  if (await exists(PATHS.baseline)) return false;
  await fs.mkdir(PATHS.baseline, { recursive: true });
  for (const f of await fs.readdir(PATHS.latest).catch(() => [])) {
    if (/\.(png|json)$/.test(f) && f !== 'visual-triage.json') {
      await fs.copyFile(path.join(PATHS.latest, f), path.join(PATHS.baseline, f));
    }
  }
  return true;
}

export async function main(argv = process.argv.slice(2)) {
  const getArg = (flag, fallback) => {
    const i = argv.indexOf(flag);
    return i !== -1 ? argv[i + 1] : fallback;
  };
  const probePath = getArg('--probe', path.join(PATHS.latest, 'probe.json'));
  const staticPath = getArg('--static', path.join(PATHS.latest, 'static.json'));
  const criticPath = getArg('--critic', path.join(PATHS.latest, 'critic-evidence.json'));
  const outPath = getArg('--out', PATHS.diagnosis);

  const probe = await readJson(probePath);
  if (!probe) {
    console.error(`[score-evidence] ERROR: required probe file missing at ${probePath}. Run probe-matrix.mjs first.`);
    process.exit(1);
  }
  const staticScan = await readJson(staticPath);
  const critic = await readJson(criticPath);
  const prevDiag = await readJson(outPath);
  const prevByKey = new Map((prevDiag?.defects || []).map((d) => [defectKey(d), d]));

  /** key -> merged finding */
  const merged = new Map();
  const add = ({ id, domain, severity, weight, location, detail, source, viewport, count, samples }) => {
    const key = `${id}::${location}`;
    const cur = merged.get(key);
    if (cur) {
      cur.severity = worst(cur.severity, severity);
      cur.weight = Math.min(cur.weight, weight);
      if (viewport && !cur.viewports.includes(viewport)) cur.viewports.push(viewport);
      if (count) cur.count = Math.max(cur.count || 0, count);
      if (!cur.samples && samples?.length) cur.samples = samples.slice(0, 5);
      return;
    }
    merged.set(key, { id, domain, severity, weight, location, detail, source, viewports: viewport ? [viewport] : [], ...(count ? { count } : {}),
      ...(samples?.length ? { samples: samples.slice(0, 5) } : {}) });
  };

  // Static findings roll up per (rule, file): one file with 60 hex literals is ONE root cause, not 60
  // pieces of evidence (otherwise a single legacy stylesheet drives the score to 0).
  const staticGroups = new Map();
  for (const f of staticScan?.findings || []) {
    const file = f.file || String(f.location).replace(/:\d+$/, '');
    const key = `${f.id}::${file}`;
    const g = staticGroups.get(key) || { ...f, file, lines: [] };
    g.lines.push(f.line ?? Number(String(f.location).split(':').pop()));
    staticGroups.set(key, g);
  }
  for (const g of staticGroups.values()) {
    const n = g.lines.length;
    const shown = g.lines.slice(0, 8).join(', ') + (n > 8 ? ', …' : '');
    add({ id: g.id, domain: 'CRAFT', severity: g.severity, weight: g.weight ?? SEV_WEIGHT[g.severity], location: g.file,
      detail: `${g.detail} (line${n > 1 ? 's' : ''} ${shown})`, source: 'static', count: n > 1 ? n : undefined });
    const m = merged.get(`${g.id}::${g.file}`);
    if (m) m.lines = g.lines;
  }

  for (const [vp, v] of Object.entries(probe.viewports || {})) {
    for (const d of v.defects || []) {
      add({ id: d.id, domain: d.domain || 'LAYOUT', severity: d.severity, weight: SEV_WEIGHT[d.severity] ?? -2,
        location: d.selector || d.rule || 'page', detail: d.detail, source: 'probe', viewport: vp, count: d.count,
        samples: Array.isArray(d.samples) && typeof d.samples[0] === 'object' ? d.samples : undefined });
    }
    for (const a of v.axeViolations || []) {
      add({ id: `AXE-${a.id}`, domain: 'A11Y', severity: 'P0', weight: -5, location: 'page',
        detail: `axe-core ${a.id} (${a.impact})`, source: 'probe', viewport: vp, count: a.nodes });
    }
    const c = v.contrast || {};
    if ((c.wcagFail || 0) > 0 || (c.apcaFail || 0) > 0) {
      add({ id: 'CONTRAST-DUAL', domain: 'A11Y', severity: c.wcagFail > 0 ? 'P0' : 'P1', weight: c.wcagFail > 0 ? -5 : -3,
        location: 'page', detail: 'Text below WCAG 2.2 AA and/or APCA thresholds (see probe.json samples)', source: 'probe',
        viewport: vp, count: Math.max(c.wcagFail || 0, c.apcaFail || 0) });
    }
    if ((v.focusObscured?.length || 0) > 0) {
      add({ id: 'FOCUS-OBSCURED', domain: 'A11Y', severity: 'P0', weight: -5, location: 'page',
        detail: `Focused element(s) >20% occluded (WCAG 2.4.11): ${v.focusObscured.slice(0, 2).map((o) => `${o.element} ${o.occludedPct}% under ${o.coveredBy || '?'}`).join('; ')}`.slice(0, 300), source: 'probe', viewport: vp, count: v.focusObscured.length });
    }
    if ((v.pageErrors?.length || 0) > 0) {
      add({ id: 'RUNTIME-ERROR', domain: 'STATES', severity: 'P0', weight: -5, location: 'page',
        detail: `Uncaught exception(s): ${v.pageErrors[0]}`.slice(0, 200), source: 'probe', viewport: vp, count: v.pageErrors.length });
    }
  }
  for (const [mode, s] of Object.entries(probe.states || {})) {
    for (const d of s.defects || []) {
      add({ id: d.id, domain: 'STATES', severity: d.severity, weight: SEV_WEIGHT[d.severity] ?? -2,
        location: d.selector || `state:${mode}`, detail: d.detail, source: 'probe', viewport: `state:${mode}` });
    }
  }

  // Story-flow read-back failures (smoke-spec.mjs --run). Deterministic: they resolve by passing on re-run.
  const storiesRun = await readJson(getArg('--stories-run', path.join(PATHS.latest, 'stories-run.json')));
  for (const s of storiesRun?.stories || []) {
    if (s.failure?.kind !== 'readback') continue;
    add({ id: 'FLOW-READBACK', domain: 'FLOWS', severity: 'P1', weight: -3, location: `story:${s.id}`,
      detail: `${s.title ? s.title + ': ' : ''}step ${s.failure.step} ${s.failure.action} ${s.failure.target}: ${s.failure.message}`.slice(0, 300), source: 'probe', viewport: s.viewport });
  }

  const rejectedCitations = [];
  for (const item of critic?.items || []) {
    if (typeof item.weight !== 'number' || !item.id) continue;
    const bad = await checkCitation(item.location);
    if (bad) { rejectedCitations.push({ id: item.id, location: item.location, reason: bad }); continue; }
    const sev = ['P0', 'P1', 'P2', 'P3'].includes(item.severity) ? item.severity : severityFromWeight(item.weight);
    add({ id: item.id, domain: item.domain || 'UX', severity: sev, weight: item.weight,
      location: item.location || 'page', detail: item.detail || '', source: 'critic' });
  }

  const evidence = [...merged.values()];
  const defects = [];
  for (const e of evidence) {
    if (e.weight >= 0) continue;
    const d = { ...e, status: 'OPEN' };
    const prior = prevByKey.get(defectKey(d));
    if (prior) {
      // A1: deterministic findings re-detected stay OPEN unless explicitly DEFERRED with rationale.
      const carry = e.source === 'critic' ? ['VERIFIED', 'DEFERRED'] : ['DEFERRED'];
      if (carry.includes(prior.status) && (prior.status !== 'DEFERRED' || prior.rationale)) {
        d.status = prior.status;
        if (prior.rationale) d.rationale = prior.rationale;
        if (prior.evidence) d.evidence = prior.evidence;
      }
    }
    if (!d.viewports.length) delete d.viewports;
    defects.push(d);
  }
  defects.sort((a, b) => (SEV_ORDER[a.severity] ?? 9) - (SEV_ORDER[b.severity] ?? 9));

  const session = await readSession();
  const diagnosis = rescore({
    generatedAt: new Date().toISOString(),
    sessionStartedAt: session.data?.startedAt ?? null,
    url: probe.url,
    inputs: { probe: probePath, static: staticScan ? staticPath : null, critic: critic ? criticPath : null },
    previousCounts: prevDiag?.counts ?? null,
    positiveEvidence: evidence.filter((e) => e.weight >= 0).map((e) => ({ id: e.id, domain: e.domain, weight: e.weight })),
    ...(rejectedCitations.length ? { rejectedCitations } : {}),
    defects,
  });
  // Baseline is the very first run's score; later runs (and set-status) report scoreDelta against it.
  diagnosis.baselineScore = typeof prevDiag?.baselineScore === 'number' ? prevDiag.baselineScore : diagnosis.unifiedScore.score100;
  diagnosis.scoreDelta = Number((diagnosis.unifiedScore.score100 - diagnosis.baselineScore).toFixed(1));
  const unifiedScore = diagnosis.unifiedScore;
  const baselineScore = diagnosis.baselineScore;

  await writeJson(outPath, diagnosis);
  const baselineCreated = await snapshotBaseline();
  const regressed = prevDiag?.counts && (diagnosis.counts.P0 > prevDiag.counts.P0 || diagnosis.counts.P1 > prevDiag.counts.P1);
  console.log(JSON.stringify({
    outPath, baselineCreated, baselineScore, scoreDelta: diagnosis.scoreDelta,
    score100: unifiedScore.score100, counts: diagnosis.counts,
    ...(rejectedCitations.length ? { rejectedCitations: rejectedCitations.map((r) => `${r.id} @ ${r.location}: ${r.reason}`) } : {}),
    ...(regressed ? { WARNING: 'P0/P1 count increased vs previous run — non-monotonic; consider FAIL — REVERT.' } : {}),
    top: defects.slice(0, 8).map((d) => `${d.severity} ${d.id} @ ${d.location} [${d.status}]`),
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
