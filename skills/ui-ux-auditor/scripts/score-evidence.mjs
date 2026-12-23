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
 * - Severity calibration: FOCUS-OBSCURED hidden = P0 (WCAG 2.4.11 AA), partial = P2 (2.4.12 AAA);
 *   CONTRAST-DUAL = P0 when WCAG AA fails, P2 when only APCA fails.
 * - stories-run.json: FLOW-READBACK, checkpoint/step layout checks (TYP-CLIP, LAY-COLLIDE, IA-BURIED-SIBLINGS,
 *   LAY-SHIFT-ON-TOGGLE, LAY-LOCALE-WRAP) and PERF-INTERACTION.
 * - CX-* critic items are re-calibrated deterministically from the session's `audience` (CX_SEVERITY).
 * - `.audit-ignore.json` waivers turn matching non-P0 findings into DEFERRED with the waiver's reason.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AUDIENCES, PATHS, exists, projectRoot, readJson, readSession, writeJson } from './lib/session.mjs';
import { ENGINES, defectKey } from './lib/diagnosis.mjs';
import { SEV_ORDER, SEV_WEIGHT, computeScore, rescore } from './lib/score.mjs';
import { perfSeverity } from './lib/page-checks.mjs';
import { findWaiver, loadWaivers, waiverRationale } from './lib/waivers.mjs';

export { computeScore };

const worst = (a, b) => ((SEV_ORDER[a] ?? 9) <= (SEV_ORDER[b] ?? 9) ? a : b);

/** Zero-Context Novice comprehension items: severity by target audience (rubric §2 CX). */
export const CX_SEVERITY = {
  'CX-JARGON': { 'general-public': 'P1', prosumer: 'P2', 'technical-specialist': 'P3' },
  'CX-LEGEND': { 'general-public': 'P1', prosumer: 'P2', 'technical-specialist': 'P2' },
  'CX-SILENT-TOGGLE': { 'general-public': 'P2', prosumer: 'P2', 'technical-specialist': 'P2' },
  'CX-ATTRIBUTION': { 'general-public': 'P2', prosumer: 'P2', 'technical-specialist': 'P2' },
  'CX-OVERLAY-LEGIBILITY': { 'general-public': 'P2', prosumer: 'P2', 'technical-specialist': 'P2' },
  'CX-EMOJI-OVERUSE': { 'general-public': 'P2', prosumer: 'P2', 'technical-specialist': 'P2' },
};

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

  const defaultDomain = (id) => {
    const s = String(id || '');
    if (s.startsWith('MOB-') || s.startsWith('ERG-')) return 'MOBILE';
    if (s.startsWith('ERR-')) return 'STATES';
    return 'LAYOUT';
  };
  const viewportContexts = {};
  const probeEngineSet = new Set(Array.isArray(probe.engines) ? probe.engines.filter((e) => ENGINES.includes(e)) : []);
  for (const [vp, v] of Object.entries(probe.viewports || {})) {
    const ctx = v?.context;
    if (ctx && typeof ctx === 'object' && !Array.isArray(ctx)) {
      const clean = {};
      if (ENGINES.includes(ctx.engine)) { clean.engine = ctx.engine; probeEngineSet.add(ctx.engine); }
      if (typeof ctx.isMobile === 'boolean') clean.isMobile = ctx.isMobile;
      if (typeof ctx.hasTouch === 'boolean') clean.hasTouch = ctx.hasTouch;
      if (typeof ctx.deviceScaleFactor === 'number' && ctx.deviceScaleFactor >= 1) clean.deviceScaleFactor = ctx.deviceScaleFactor;
      if (Number.isInteger(ctx.width) && ctx.width >= 1) clean.width = ctx.width;
      if (Number.isInteger(ctx.height) && ctx.height >= 1) clean.height = ctx.height;
      if (typeof ctx.userAgent === 'string') clean.userAgent = ctx.userAgent;
      if (Object.keys(clean).length) viewportContexts[vp] = clean;
    }
  }
  const probeEngines = [...probeEngineSet];

  /** key -> merged finding */
  const merged = new Map();
  const add = ({ id, domain, severity, weight, location, detail, source, viewport, engine, count, samples }) => {
    const key = `${id}::${location}`;
    const cur = merged.get(key);
    if (cur) {
      cur.severity = worst(cur.severity, severity);
      cur.weight = Math.min(cur.weight, weight);
      if (viewport && !cur.viewports.includes(viewport)) cur.viewports.push(viewport);
      if (engine && ENGINES.includes(engine) && !cur._engines.includes(engine)) cur._engines.push(engine);
      if (count) cur.count = Math.max(cur.count || 0, count);
      if (!cur.samples && samples?.length) cur.samples = samples.slice(0, 5);
      return;
    }
    const _engines = engine && ENGINES.includes(engine) ? [engine] : [];
    merged.set(key, { id, domain, severity, weight, location, detail, source, viewports: viewport ? [viewport] : [], _engines, ...(count ? { count } : {}),
      ...(samples?.length ? { samples: samples.slice(0, 5) } : {}) });
  };

  // Static findings roll up per (rule, file): one file with 60 hex literals is ONE root cause, not 60
  // pieces of evidence (otherwise a single legacy stylesheet drives the score to 0).
  const staticGroups = new Map();
  for (const f of staticScan?.findings || []) {
    const file = f.file || String(f.location).replace(/:\d+$/, '');
    const key = `${f.id}::${file}`;
    const g = staticGroups.get(key) || { ...f, file, lines: [], waivedLines: [], waivedReasons: new Set() };
    const line = f.line ?? Number(String(f.location).split(':').pop());
    // static-slop-scan.mjs marks waived findings (`waived: "<reason>"`) instead of dropping them.
    if (f.waived) { g.waivedLines.push(line); g.waivedReasons.add(String(f.waived)); } else g.lines.push(line);
    staticGroups.set(key, g);
  }
  for (const g of staticGroups.values()) {
    const allWaived = !g.lines.length;
    if (allWaived) g.lines = g.waivedLines;
    const n = g.lines.length;
    const shown = g.lines.slice(0, 8).join(', ') + (n > 8 ? ', …' : '');
    add({ id: g.id, domain: 'CRAFT', severity: g.severity, weight: g.weight ?? SEV_WEIGHT[g.severity], location: g.file,
      detail: `${g.detail} (line${n > 1 ? 's' : ''} ${shown})`, source: 'static', count: n > 1 ? n : undefined });
    const m = merged.get(`${g.id}::${g.file}`);
    if (m) {
      m.lines = g.lines;
      if (allWaived) m.waivedReason = [...g.waivedReasons].join('; ');
      else if (g.waivedLines.length) m.waivedLines = g.waivedLines;
    }
  }

  for (const [vp, v] of Object.entries(probe.viewports || {})) {
    const vpEngine = ENGINES.includes(v.context?.engine) ? v.context.engine : undefined;
    for (const d of v.defects || []) {
      const defEngine = ENGINES.includes(d.engine) ? d.engine : vpEngine;
      add({ id: d.id, domain: d.domain || defaultDomain(d.id), severity: d.severity, weight: SEV_WEIGHT[d.severity] ?? -2,
        location: d.selector || d.rule || 'page', detail: d.detail, source: 'probe', viewport: vp, engine: defEngine, count: d.count,
        samples: Array.isArray(d.samples) && typeof d.samples[0] === 'object' ? d.samples : undefined });
    }
    for (const a of v.axeViolations || []) {
      add({ id: `AXE-${a.id}`, domain: 'A11Y', severity: 'P0', weight: -5, location: 'page',
        detail: `axe-core ${a.id} (${a.impact})`, source: 'probe', viewport: vp, engine: vpEngine, count: a.nodes });
    }
    const c = v.contrast || {};
    if ((c.wcagFail || 0) > 0 || (c.apcaFail || 0) > 0) {
      // WCAG AA failure = P0. APCA-only (WCAG AA passes) is advisory perceptual tuning = P2.
      const wcag = c.wcagFail > 0;
      add({ id: 'CONTRAST-DUAL', domain: 'A11Y', severity: wcag ? 'P0' : 'P2', weight: wcag ? -5 : -2,
        location: wcag ? 'page' : 'page:apca-only',
        detail: wcag ? 'Text below WCAG 2.2 AA (and possibly APCA) thresholds (see probe.json samples)' : 'APCA-only contrast shortfall; WCAG 2.2 AA passes (see probe.json samples)',
        source: 'probe', viewport: vp, engine: vpEngine, count: wcag ? c.wcagFail : c.apcaFail });
    }
    const levelOf = (o) => o.level || (o.occludedPct >= 100 ? 'hidden' : 'partial');
    for (const level of ['hidden', 'partial']) {
      const hits = (v.focusObscured || []).filter((o) => levelOf(o) === level);
      if (!hits.length) continue;
      const hidden = level === 'hidden';
      add({ id: 'FOCUS-OBSCURED', domain: 'A11Y', severity: hidden ? 'P0' : 'P2', weight: hidden ? -5 : -2, location: `focus:${level}`,
        detail: `${hidden ? 'Focused element(s) entirely hidden (WCAG 2.4.11 AA)' : 'Focused element(s) partially covered (WCAG 2.4.12 AAA)'}: ${hits.slice(0, 2).map((o) => `${o.element} ${o.occludedPct}% under ${o.coveredBy || '?'}`).join('; ')}`.slice(0, 300),
        source: 'probe', viewport: vp, engine: vpEngine, count: hits.length });
    }
    if ((v.pageErrors?.length || 0) > 0) {
      add({ id: 'RUNTIME-ERROR', domain: 'STATES', severity: 'P0', weight: -5, location: 'page',
        detail: `Uncaught exception(s): ${v.pageErrors[0]}`.slice(0, 200), source: 'probe', viewport: vp, engine: vpEngine, count: v.pageErrors.length });
    }
  }
  for (const [mode, s] of Object.entries(probe.states || {})) {
    for (const d of s.defects || []) {
      add({ id: d.id, domain: 'STATES', severity: d.severity, weight: SEV_WEIGHT[d.severity] ?? -2,
        location: d.selector || `state:${mode}`, detail: d.detail, source: 'probe', viewport: `state:${mode}` });
    }
  }

  // Fault-injection scenarios from probe.json (object keyed by scenario id).
  const faultSummaries = [];
  if (probe.faults && typeof probe.faults === 'object' && !Array.isArray(probe.faults)) {
    for (const [fid, f] of Object.entries(probe.faults)) {
      if (!f || typeof f !== 'object') continue;
      const fDefs = Array.isArray(f.defects) ? f.defects : [];
      const fEngine = ENGINES.includes(f.engine) ? f.engine : undefined;
      for (const d of fDefs) {
        if (!d?.id) continue;
        add({ id: d.id, domain: d.domain || 'STATES', severity: d.severity || 'P1', weight: SEV_WEIGHT[d.severity] ?? -3,
          location: d.selector || `fault:${fid}`, detail: d.detail, source: 'probe', viewport: `fault:${fid}`,
          engine: ENGINES.includes(d.engine) ? d.engine : fEngine, count: d.count,
          samples: Array.isArray(d.samples) && typeof d.samples[0] === 'object' ? d.samples : undefined });
      }
      faultSummaries.push({
        id: fid,
        ...(typeof f.label === 'string' ? { label: f.label } : {}),
        ...(typeof f.viewport === 'string' ? { viewport: f.viewport } : {}),
        ...(typeof f.network === 'string' ? { network: f.network } : {}),
        source: 'probe',
        defectCount: fDefs.length,
        ...(f.error ? { error: String(f.error) } : {}),
      });
    }
  }

  // Story-flow read-back failures (smoke-spec.mjs --run). Deterministic: they resolve by passing on re-run.
  const storiesRun = await readJson(getArg('--stories-run', path.join(PATHS.latest, 'stories-run.json')));
  if (Array.isArray(storiesRun?.faults)) {
    for (const f of storiesRun.faults) {
      if (!f || typeof f !== 'object') continue;
      const fid = String(f.id || 'unknown');
      const fDefs = Array.isArray(f.defects) ? f.defects : [];
      const fEngine = ENGINES.includes(f.engine) ? f.engine : undefined;
      for (const d of fDefs) {
        if (!d?.id) continue;
        add({ id: d.id, domain: d.domain || 'STATES', severity: d.severity || 'P1', weight: SEV_WEIGHT[d.severity] ?? -3,
          location: d.selector || `fault:${fid}`, detail: d.detail, source: 'probe', viewport: `fault:${fid}`,
          engine: ENGINES.includes(d.engine) ? d.engine : fEngine, count: d.count,
          samples: Array.isArray(d.samples) && typeof d.samples[0] === 'object' ? d.samples : undefined });
      }
      faultSummaries.push({
        id: fid,
        ...(typeof f.label === 'string' ? { label: f.label } : {}),
        ...(typeof f.viewport === 'string' ? { viewport: f.viewport } : {}),
        ...(typeof f.network === 'string' ? { network: f.network } : {}),
        source: 'stories',
        defectCount: fDefs.length,
        ...(f.error ? { error: String(f.error) } : {}),
      });
    }
  }
  for (const s of storiesRun?.stories || []) {
    if (s.failure?.kind === 'readback') {
      add({ id: 'FLOW-READBACK', domain: 'FLOWS', severity: 'P1', weight: -3, location: `story:${s.id}`,
        detail: `${s.title ? s.title + ': ' : ''}step ${s.failure.step} ${s.failure.action} ${s.failure.target}: ${s.failure.message}`.slice(0, 300), source: 'probe', viewport: s.viewport });
    }
    // Post-click layout checks: checkpoint captures (TYP-CLIP, LAY-COLLIDE, IA-BURIED-SIBLINGS) and step measurements
    // (LAY-SHIFT-ON-TOGGLE, LAY-LOCALE-WRAP). Same id+selector as a resting-page finding merges into it.
    for (const c of s.checks || []) {
      if (!c?.id || !SEV_WEIGHT[c.severity]) continue;
      const storyEngine = ENGINES.includes(c.engine) ? c.engine : (ENGINES.includes(s.engine) ? s.engine : undefined);
      add({ id: c.id, domain: c.domain || defaultDomain(c.id), severity: c.severity, weight: SEV_WEIGHT[c.severity], location: c.selector || `story:${s.id}`,
        detail: `${c.detail}${c.checkpoint ? ` [checkpoint ${c.checkpoint}, ${s.viewport}]` : ''}`.slice(0, 300), source: 'probe',
        viewport: c.checkpoint ? `checkpoint:${c.checkpoint}` : `story:${s.id}`, engine: storyEngine, count: c.count,
        samples: Array.isArray(c.samples) && typeof c.samples[0] === 'object' ? c.samples : undefined });
    }
    const sev = s.perf && typeof s.perf === 'object' ? perfSeverity(s.perf.durationMs) : null;
    if (sev) {
      add({ id: 'PERF-INTERACTION', domain: 'PERF', severity: sev, weight: SEV_WEIGHT[sev], location: `story:${s.id}`,
        detail: `Worst UI-triggered main-thread stall ${s.perf.durationMs}ms (Long Animation Frame) at step ${s.perf.step} ${s.perf.action} ${s.perf.target || ''}; culprit: ${s.perf.culprit}`.slice(0, 300),
        source: 'probe', viewport: s.viewport });
    }
  }

  const session = await readSession();
  const audience = AUDIENCES.includes(session.data?.audience) ? session.data.audience : 'general-public';
  const rejectedCitations = [];
  for (const item of critic?.items || []) {
    if (typeof item.weight !== 'number' || !item.id) continue;
    const bad = await checkCitation(item.location);
    if (bad) { rejectedCitations.push({ id: item.id, location: item.location, reason: bad }); continue; }
    let sev = ['P0', 'P1', 'P2', 'P3'].includes(item.severity) ? item.severity : severityFromWeight(item.weight);
    let weight = item.weight;
    // Comprehension findings are calibrated by audience here, not by the critic, so subagent drift cannot move them.
    const cx = CX_SEVERITY[item.id];
    if (cx && weight < 0) { sev = cx[audience]; weight = SEV_WEIGHT[sev]; }
    add({ id: item.id, domain: cx ? 'CX' : item.domain || 'UX', severity: sev, weight,
      location: item.location || 'page', detail: `${item.detail || ''}${item.checkpoint ? ` [checkpoint ${item.checkpoint}]` : ''}`, source: 'critic' });
  }

  const evidence = [...merged.values()];
  const { waivers, invalid: invalidWaivers } = await loadWaivers();
  const defects = [];
  for (const e of evidence) {
    if (e.weight >= 0) continue;
    const seenEngines = e._engines || [];
    const d = { ...e, status: 'OPEN' };
    delete d._engines;
    if (seenEngines.length === 1 && (probeEngines.length > 1 || seenEngines[0] !== 'chromium')) {
      d.engine = seenEngines[0];
    }
    const prior = prevByKey.get(defectKey(d));
    if (prior) {
      // A1: deterministic findings re-detected stay OPEN unless explicitly DEFERRED with rationale.
      const carry = e.source === 'critic' ? ['VERIFIED', 'DEFERRED'] : ['DEFERRED'];
      // Waiver-made DEFERREDs are re-derived every run, so removing a waiver reopens the finding.
      if (carry.includes(prior.status) && (prior.status !== 'DEFERRED' || (prior.rationale && !prior.rationale.startsWith('waiver (')))) {
        d.status = prior.status;
        if (prior.rationale) d.rationale = prior.rationale;
        if (prior.evidence) d.evidence = prior.evidence;
      }
    }
    // Waivers: static findings already marked by static-slop-scan, or any non-P0 finding matching .audit-ignore.json.
    if (d.status === 'OPEN' && d.severity !== 'P0') {
      const w = d.waivedReason ? { reason: d.waivedReason } : findWaiver(waivers, {
        id: d.id, severity: d.severity, file: d.source === 'static' ? d.location : null, location: d.location,
        engine: d.engine, viewports: d.viewports,
      });
      if (w) { d.status = 'DEFERRED'; d.rationale = waiverRationale(w); }
    }
    delete d.waivedReason;
    if (!d.viewports.length) delete d.viewports;
    defects.push(d);
  }
  defects.sort((a, b) => (SEV_ORDER[a.severity] ?? 9) - (SEV_ORDER[b.severity] ?? 9));

  const diagnosis = rescore({
    generatedAt: new Date().toISOString(),
    sessionStartedAt: session.data?.startedAt ?? null,
    url: probe.url,
    audience,
    ...(typeof probe.mobileEngine === 'string' ? { mobileEngine: probe.mobileEngine } : {}),
    ...(probeEngines.length ? { engines: probeEngines } : {}),
    ...(Object.keys(viewportContexts).length ? { viewportContexts } : {}),
    ...(probe.secureContext && typeof probe.secureContext === 'object' && !Array.isArray(probe.secureContext)
      ? { secureContext: probe.secureContext } : {}),
    ...(faultSummaries.length ? { faults: faultSummaries } : {}),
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
    ...(invalidWaivers.length ? { invalidWaivers } : {}),
    ...(defects.some((d) => d.rationale?.startsWith('waiver')) ? { waived: defects.filter((d) => d.rationale?.startsWith('waiver')).map((d) => `${d.id} @ ${d.location}`) } : {}),
    ...(regressed ? { WARNING: 'P0/P1 count increased vs previous run — non-monotonic; consider FAIL — REVERT.' } : {}),
    top: defects.slice(0, 8).map((d) => `${d.severity} ${d.id} @ ${d.location} [${d.status}]`),
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
