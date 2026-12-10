/**
 * v2.1.0: field-test fixes (flood-monitor), post-click checkpoint plumbing, new deterministic checks, audience-calibrated CX.
 * Unit level (no browser); end-to-end coverage lives in integration.test.mjs (panel-page.html).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { SCRIPTS, exists, readJson, run, serveFixtures, startSession, tmpProject, writeJson } from './helpers.mjs';

const imp = (rel) => import(pathToFileURL(path.join(SCRIPTS, rel)).href);
const checks = await imp('lib/page-checks.mjs');
const waiversLib = await imp('lib/waivers.mjs');
const { parseClock, clockLabel } = await imp('lib/clock.mjs');
const { scanContent, maskSpans } = await imp('static-slop-scan.mjs');
const smoke = await imp('smoke-spec.mjs');

const rawColorLines = (code, file = 'a.css') => scanContent(code, file).filter((f) => f.id === 'SLOP-RAW-COLOR').map((f) => f.line);

// ---------------------------------------------------------------------------
describe('lib/page-checks pure helpers', () => {
  test('intervalCoverage: union, clipping and edge gaps', () => {
    const c = checks.intervalCoverage([[10, 30], [20, 50], [80, 90]], 0, 100);
    assert.equal(c.covered, 50);
    assert.equal(c.fraction, 0.5);
    assert.equal(c.leftGap, 10);
    assert.equal(c.rightGap, 10);
    assert.equal(c.largestGap, 30);
    const clipped = checks.intervalCoverage([[-50, 20], [95, 300]], 0, 100);
    assert.deepEqual([clipped.covered, clipped.leftGap, clipped.rightGap], [25, 0, 0]);
    assert.equal(checks.intervalCoverage([], 0, 100).leftGap, 100);
  });

  test('groupRows: wrapped items form rows by vertical overlap, sorted left to right', () => {
    const r = (left, top, w = 50, h = 30) => ({ left, top, right: left + w, bottom: top + h });
    const rows = checks.groupRows([r(120, 0), r(0, 2), r(60, 0, 2, 26), r(0, 40)]);
    assert.deepEqual(rows, [[1, 2, 0], [3]]);
  });

  test('strandedSeparators: a divider first or last in its row', () => {
    assert.deepEqual(checks.strandedSeparators([[0, 1, 2], [3, 4]], [false, false, true, false, false]), [2]);
    assert.deepEqual(checks.strandedSeparators([[0, 1, 2, 3, 4]], [false, false, true, false, false]), []);
    assert.deepEqual(checks.strandedSeparators([[0], [1, 2]], [true, false, false]), [0]);
  });

  test('perfSeverity: > 300ms P1, 150–300ms P2, otherwise none', () => {
    assert.equal(checks.perfSeverity(351), 'P1');
    assert.equal(checks.perfSeverity(300), 'P2');
    assert.equal(checks.perfSeverity(150), 'P2');
    assert.equal(checks.perfSeverity(149), null);
    assert.equal(checks.perfSeverity(undefined), null);
  });

  test('panelShift: max of top/left movement', () => {
    assert.equal(checks.panelShift({ top: 500, left: 10 }, { top: 420, left: 12 }), 80);
    assert.equal(checks.panelShift(null, { top: 1, left: 1 }), 0);
  });

  test('stringified helpers run with no module scope (page.evaluate safety)', () => {
    const helpers = vm.runInNewContext(`(${checks.helpersSource()})`, {});
    assert.equal(helpers.intervalCoverage([[0, 50]], 0, 100).fraction, 0.5);
    assert.equal(JSON.stringify(helpers.groupRows([{ left: 0, top: 0, right: 10, bottom: 10 }])), '[[0]]');
    assert.equal(helpers.perfSeverity(400), 'P1');
    // The whole page script compiles as one expression (inPage + helpers), referencing nothing from the module.
    for (const mode of ['checks', 'bars', 'panel-tag', 'panel-measure', 'settle', 'active']) {
      assert.doesNotThrow(() => new vm.Script(checks.pageScript({ mode, checks: checks.REST_CHECKS })), mode);
    }
    const src = checks.pageScript({ mode: 'checks', checks: [] });
    for (const name of ['HELPERS', 'helpersSource', 'pageScript', 'runPageChecks', 'REST_CHECKS']) {
      assert.ok(!new RegExp(`\\b${name}\\b`).test(src), `${name} must not leak into the page script`);
    }
  });
});

// ---------------------------------------------------------------------------
describe('lib/waivers (.audit-ignore.json)', () => {
  test('glob matcher: **, *, ? and Windows backslash paths', () => {
    const { globMatch } = waiversLib;
    assert.ok(globMatch('src/map/**', 'src/map/layers/palette.ts'));
    assert.ok(globMatch('src/map/**', 'src/map'), '** also matches zero segments');
    assert.ok(globMatch('src/**/palette.ts', 'src/palette.ts'));
    assert.ok(!globMatch('src/map/*', 'src/map/layers/palette.ts'));
    assert.ok(globMatch('src\\map\\**', 'src/map/palette.ts'), 'backslash pattern');
    assert.ok(globMatch('src/map/**', 'src\\map\\palette.ts'), 'backslash value');
    assert.ok(globMatch('SLOP-*', 'SLOP-RAW-COLOR'));
    assert.ok(globMatch('chart-?.ts', 'chart-1.ts'));
    assert.ok(!globMatch('chart-?.ts', 'chart-10.ts'));
  });

  test('loadWaivers requires a reason; findWaiver matches id/path/location and never waives P0', async () => {
    const dir = await tmpProject();
    await writeJson(path.join(dir, '.audit-ignore.json'), { waivers: [
      { id: 'SLOP-RAW-COLOR', path: 'src\\charts\\**', reason: 'Chart palette (ECharts options take literals)' },
      { id: 'CONTRAST-*', location: 'page:apca-only', reason: 'Brand accent, WCAG AA passes' },
      { id: 'LAY-DEADSPACE' },
      { id: 'SLOP-OUTLINE-TRAP', path: 'src/**', reason: 'nope' },
    ] });
    const { waivers, invalid } = await waiversLib.loadWaivers(dir);
    assert.equal(waivers.length, 3);
    assert.match(invalid[0], /LAY-DEADSPACE.*missing "reason"/);
    const { findWaiver } = waiversLib;
    assert.equal(findWaiver(waivers, { id: 'SLOP-RAW-COLOR', severity: 'P1', file: 'src/charts/line.ts' })?.reason, 'Chart palette (ECharts options take literals)');
    assert.equal(findWaiver(waivers, { id: 'SLOP-RAW-COLOR', severity: 'P1', file: 'src\\charts\\bar.ts' })?.id, 'SLOP-RAW-COLOR', 'Windows file path');
    assert.equal(findWaiver(waivers, { id: 'SLOP-RAW-COLOR', severity: 'P1', file: 'src/app.ts' }), null);
    assert.ok(findWaiver(waivers, { id: 'CONTRAST-DUAL', severity: 'P2', location: 'page:apca-only' }));
    assert.equal(findWaiver(waivers, { id: 'SLOP-OUTLINE-TRAP', severity: 'P0', file: 'src/a.css' }), null, 'P0 is never waivable');
  });
});

// ---------------------------------------------------------------------------
describe('lib/clock (--clock parity)', () => {
  test('real time by default; ISO only; normalized', () => {
    assert.deepEqual(parseClock([]), { iso: null });
    assert.equal(parseClock(['--clock', '2030-05-01T00:00:00Z']).iso, '2030-05-01T00:00:00.000Z');
    assert.equal(parseClock(['--clock', '2030-05-01']).iso, '2030-05-01T00:00:00.000Z');
    assert.match(parseClock(['--clock']).error, /needs an ISO/);
    assert.match(parseClock(['--clock', 'March 7']).error, /not an ISO/);
    assert.equal(clockLabel(null), 'real');
  });

  test('probe-matrix rejects a bad --clock before launching a browser', async () => {
    const dir = await tmpProject();
    const r = await run('probe-matrix.mjs', ['http://127.0.0.1:9/', '--clock', 'tomorrow'], { cwd: dir, timeout: 20000 });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--clock "tomorrow" is not an ISO/);
  });
});

// ---------------------------------------------------------------------------
describe('static-slop-scan: mask exemption + waivers', () => {
  test('#000/#fff inside mask declarations are not palette colours (CSS, multi-line, JSX, Tailwind)', () => {
    assert.deepEqual(rawColorLines('.a { mask-image: linear-gradient(#000, transparent); }'), []);
    assert.deepEqual(rawColorLines('.a { -webkit-mask: url(a.svg), linear-gradient(#fff 0 0); }'), []);
    assert.deepEqual(rawColorLines('.a { mask-image: radial-gradient(rgba(0, 0, 0, 0.8), rgb(255 255 255 / 0)); }'), []);
    assert.deepEqual(rawColorLines('.a {\n  mask-image: linear-gradient(\n    to bottom, #000000 60%,\n    #ffffff00 );\n  color: #000;\n}'), [5], 'multi-line mask exempt; the color: line is not');
    assert.deepEqual(rawColorLines("const s = { WebkitMaskImage: 'linear-gradient(#000, transparent)', maskImage: \"linear-gradient(#fff, #0000)\" };", 'a.tsx'), []);
    assert.deepEqual(rawColorLines("<div className='[mask-image:linear-gradient(#000,transparent)] p-2' />", 'a.tsx'), []);
  });

  test('the exemption is narrow: other colours in masks and #000 outside masks still flag', () => {
    assert.deepEqual(rawColorLines('.a { mask-image: linear-gradient(#f00, transparent); }'), [1]);
    assert.deepEqual(rawColorLines('.a { mask-image: linear-gradient(#000, transparent); color: #fff; }'), [1]);
    assert.deepEqual(rawColorLines("const s = { maskImage: 'linear-gradient(#000, transparent)', color: '#000' };", 'a.tsx'), [1]);
    assert.deepEqual(rawColorLines('.a { background: #000f; mask: none; }'), [1]);
    assert.deepEqual(rawColorLines('.a { --mask-start: #000; } .b { color: #000000; }'), [1]);
    const { state } = maskSpans('  mask-image: linear-gradient(');
    assert.deepEqual(state, { mode: 'css', depth: 1 });
  });

  test('CLI: waived findings stay visible but do not count or fail the run (Windows-style waiver path)', async () => {
    const dir = await tmpProject();
    await fs.mkdir(path.join(dir, 'src', 'map'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src', 'map', 'ramp.ts'), "export const RAMP = ['#0ea5e9', '#f97316'];\n");
    await fs.writeFile(path.join(dir, 'src', 'app.css'), '.x { color: #123456; }\n.y { outline: none; }\n');
    await writeJson(path.join(dir, '.audit-ignore.json'), { waivers: [
      { id: 'SLOP-RAW-COLOR', path: 'src\\map\\**', reason: 'MapLibre paint ramp; mirrored as tokens in styles.css' },
      { id: 'SLOP-OUTLINE-TRAP', path: 'src/**', reason: 'attempt to waive a P0' },
    ] });
    const out = path.join(dir, '.audit', 'artifacts', 'latest', 'static.json');
    const r = await run('static-slop-scan.mjs', ['src', '--json', out], { cwd: dir });
    assert.equal(r.code, 2, 'the P0 outline trap is not waivable and still fails the run');
    const j = await readJson(out);
    const palette = j.findings.find((f) => f.file === 'src/map/ramp.ts');
    assert.equal(palette.waived, 'MapLibre paint ramp; mirrored as tokens in styles.css');
    assert.equal(j.waived, 1);
    assert.equal(j.totalFindings, 2);
    assert.equal(j.counts.P1, 1, 'only the unwaived app.css colour counts');
    assert.ok(!j.findings.find((f) => f.id === 'SLOP-OUTLINE-TRAP').waived);
  });
});

// ---------------------------------------------------------------------------
describe('score-evidence v2.1 calibration and ingestion', () => {
  const PROBE = (viewports) => ({ url: 'http://localhost:1/', clock: 'real', viewports, states: {} });
  async function score(dir, { probe, stories, critic, staticScan, session } = {}) {
    const latest = path.join(dir, '.audit', 'artifacts', 'latest');
    await writeJson(path.join(latest, 'probe.json'), probe || PROBE({ desktop: { defects: [] } }));
    if (stories) await writeJson(path.join(latest, 'stories-run.json'), stories);
    if (critic) await writeJson(path.join(latest, 'critic-evidence.json'), critic);
    if (staticScan) await writeJson(path.join(latest, 'static.json'), staticScan);
    if (session) await writeJson(path.join(dir, '.audit', 'session.json'), { url: 'http://localhost:1', startedAt: new Date().toISOString(), sourceEdits: 0, ...session });
    const r = await run('score-evidence.mjs', [], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    return { r, diag: await readJson(path.join(dir, '.audit', 'diagnosis.json')) };
  }
  const pick = (diag, id) => diag.defects.filter((d) => d.id === id).map((d) => [d.location, d.severity]);

  test('CONTRAST-DUAL: WCAG AA failure P0; APCA-only P2', async () => {
    const { diag } = await score(await tmpProject(), { probe: PROBE({
      desktop: { defects: [], contrast: { wcagFail: 0, apcaFail: 3 } },
      mobile: { defects: [], contrast: { wcagFail: 2, apcaFail: 2 } } }) });
    assert.deepEqual(pick(diag, 'CONTRAST-DUAL').sort(), [['page', 'P0'], ['page:apca-only', 'P2']]);
  });

  test('FOCUS-OBSCURED: entirely hidden P0 (2.4.11 AA), partially covered P2 (2.4.12 AAA)', async () => {
    const { diag } = await score(await tmpProject(), { probe: PROBE({ desktop: { defects: [], focusObscured: [
      { element: 'BUTTON:a', occludedPct: 100, level: 'hidden', coveredBy: 'div.cover' },
      { element: 'BUTTON:b', occludedPct: 57, level: 'partial', coveredBy: 'div.cover' }] } }) });
    assert.deepEqual(pick(diag, 'FOCUS-OBSCURED'), [['focus:hidden', 'P0'], ['focus:partial', 'P2']]);
    assert.match(diag.defects.find((d) => d.location === 'focus:partial').detail, /2\.4\.12 AAA/);
  });

  test('stories-run: checkpoint checks, LAY-SHIFT/LOCALE, PERF-INTERACTION (P1 > 300ms, P2 150–300ms, none below)', async () => {
    const { diag } = await score(await tmpProject(), { stories: { stories: [
      { id: 'S1', viewport: 'desktop', status: 'PASS', steps: [], perf: { step: 2, action: 'click', target: 'button "Recalculate"', durationMs: 352, culprit: 'app.js:recalc (BUTTON#recalc.onclick)' },
        checks: [
          { id: 'TYP-CLIP', severity: 'P1', selector: 'text:clipped', detail: 'Text cut off', checkpoint: 'S1/layers-open', step: 3, count: 1, samples: [{ selector: 'span.clip', text: 'Precip', width: 90, height: 20 }] },
          { id: 'LAY-SHIFT-ON-TOGGLE', severity: 'P2', selector: 'div#layers', detail: 'moved the panel 80px', step: 4 }] },
      { id: 'S2', viewport: 'desktop', status: 'PASS', steps: [], perf: { step: 1, action: 'click', target: 'x', durationMs: 180, culprit: '(layout/paint — no script attribution)' },
        checks: [{ id: 'LAY-LOCALE-WRAP', severity: 'P2', selector: 'div#tools', detail: 'wrapped from 1 row to 2', step: 1 }] },
      { id: 'S3', viewport: 'mobile', status: 'PASS', steps: [], perf: { step: 1, action: 'click', target: 'y', durationMs: 90, culprit: '' }, checks: [] },
      { id: 'S4', viewport: 'desktop', status: 'PASS', steps: [], perf: 'UNSUPPORTED', checks: [] }] } });
    assert.deepEqual(pick(diag, 'PERF-INTERACTION'), [['story:S1', 'P1'], ['story:S2', 'P2']]);
    const clip = diag.defects.find((d) => d.id === 'TYP-CLIP');
    assert.deepEqual([clip.severity, clip.viewports], ['P1', ['checkpoint:S1/layers-open']]);
    assert.match(clip.detail, /\[checkpoint S1\/layers-open, desktop\]/);
    assert.equal(clip.samples[0].selector, 'span.clip');
    assert.deepEqual(pick(diag, 'LAY-SHIFT-ON-TOGGLE'), [['div#layers', 'P2']]);
    assert.deepEqual(pick(diag, 'LAY-LOCALE-WRAP'), [['div#tools', 'P2']]);
    assert.match(diag.defects.find((d) => d.id === 'PERF-INTERACTION' && d.severity === 'P1').detail, /352ms.*culprit: app\.js:recalc/);
  });

  test('CX-* severity is calibrated by the session audience, not by the critic', async () => {
    const critic = { items: [
      { id: 'CX-JARGON', domain: 'CX', weight: -5, severity: 'P0', location: '.legend-title', detail: '"QPF" unexplained' },
      { id: 'CX-LEGEND', domain: 'CX', weight: -2, location: '.risk-overlay', detail: 'colour scale without key', checkpoint: 'S1/layers-open' },
      { id: 'CX-ATTRIBUTION', domain: 'CX', weight: -3, location: '.reports', detail: 'who reported?' }] };
    const gp = await score(await tmpProject(), { critic, session: { audience: 'general-public' } });
    assert.deepEqual(['CX-JARGON', 'CX-LEGEND', 'CX-ATTRIBUTION'].map((id) => pick(gp.diag, id)[0][1]), ['P1', 'P1', 'P2']);
    assert.equal(gp.diag.audience, 'general-public');
    assert.equal(gp.diag.defects.find((d) => d.id === 'CX-JARGON').weight, -3);
    assert.equal(gp.diag.defects.find((d) => d.id === 'CX-JARGON').domain, 'CX');
    assert.match(gp.diag.defects.find((d) => d.id === 'CX-LEGEND').detail, /\[checkpoint S1\/layers-open\]/);
    const ts = await score(await tmpProject(), { critic, session: { audience: 'technical-specialist' } });
    assert.deepEqual(['CX-JARGON', 'CX-LEGEND', 'CX-ATTRIBUTION'].map((id) => pick(ts.diag, id)[0][1]), ['P3', 'P2', 'P2']);
    const none = await score(await tmpProject(), { critic });
    assert.equal(none.diag.audience, 'general-public', 'default audience without a session');
  });

  test('waivers: static-marked and .audit-ignore.json findings become DEFERRED; P0 never; removal reopens', async () => {
    const dir = await tmpProject();
    await writeJson(path.join(dir, '.audit-ignore.json'), { waivers: [
      { id: 'LAY-DEADSPACE', reason: 'Map attribution strip is intentionally sparse' },
      { id: 'FOCUS-OBSCURED', reason: 'attempted P0 waiver' }] });
    const staticScan = { findings: [
      { id: 'SLOP-RAW-COLOR', severity: 'P1', weight: -2, file: 'src/map/palette.ts', line: 1, location: 'src/map/palette.ts:1', detail: 'raw', waived: 'MapLibre ramp' },
      { id: 'SLOP-RAW-COLOR', severity: 'P1', weight: -2, file: 'src/map/palette.ts', line: 2, location: 'src/map/palette.ts:2', detail: 'raw', waived: 'MapLibre ramp' },
      { id: 'SLOP-RAW-COLOR', severity: 'P1', weight: -2, file: 'src/app.css', line: 4, location: 'src/app.css:4', detail: 'raw' }] };
    const probe = PROBE({ desktop: { defects: [{ id: 'LAY-DEADSPACE', severity: 'P2', selector: 'floating:bar', detail: 'sparse' }],
      focusObscured: [{ element: 'BUTTON:a', occludedPct: 100, level: 'hidden', coveredBy: 'x' }] } });
    const { r, diag } = await score(dir, { probe, staticScan });
    const by = (id, loc) => diag.defects.find((d) => d.id === id && d.location === loc);
    assert.deepEqual([by('SLOP-RAW-COLOR', 'src/map/palette.ts').status, by('SLOP-RAW-COLOR', 'src/map/palette.ts').rationale], ['DEFERRED', 'waiver (.audit-ignore.json): MapLibre ramp']);
    assert.equal(by('SLOP-RAW-COLOR', 'src/app.css').status, 'OPEN');
    assert.equal(by('LAY-DEADSPACE', 'floating:bar').status, 'DEFERRED');
    assert.equal(by('FOCUS-OBSCURED', 'focus:hidden').status, 'OPEN', 'P0 is never waived');
    assert.ok(r.json.waived.includes('LAY-DEADSPACE @ floating:bar'));
    await fs.rm(path.join(dir, '.audit-ignore.json'));
    const again = await run('score-evidence.mjs', [], { cwd: dir });
    assert.equal(again.code, 0, again.stderr);
    const d2 = await readJson(path.join(dir, '.audit', 'diagnosis.json'));
    assert.equal(d2.defects.find((d) => d.id === 'LAY-DEADSPACE').status, 'OPEN', 'removing the waiver reopens it');
  });
});

// ---------------------------------------------------------------------------
describe('preflight v2.1', () => {
  let srv;
  before(async () => { srv = await serveFixtures(); });
  after(() => srv.server.close());
  const url = () => `${srv.base}/good-page.html`;
  const gitOk = spawnSync('git', ['--version']).status === 0;

  test('a new session archives the whole artifacts/latest/ (stale critic-evidence.json); resuming does not', async () => {
    const dir = await tmpProject();
    const latest = path.join(dir, '.audit', 'artifacts', 'latest');
    await writeJson(path.join(latest, 'critic-evidence.json'), { items: [{ id: 'VH-01', domain: 'VH', weight: -3, location: 'x', detail: 'old' }] });
    await writeJson(path.join(latest, 'checkpoints', 'index.json'), []);
    await fs.writeFile(path.join(latest, 'desktop.png'), 'png');
    const r = await run('preflight.mjs', [url(), '--skip-deps'], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!(await exists(path.join(latest, 'critic-evidence.json'))));
    assert.deepEqual(await fs.readdir(latest), [], 'latest/ is recreated empty');
    const [stamp] = await fs.readdir(path.join(dir, '.audit', 'archive'));
    const arch = path.join(dir, '.audit', 'archive', stamp, 'latest');
    assert.ok(await exists(path.join(arch, 'critic-evidence.json')));
    assert.ok(await exists(path.join(arch, 'checkpoints', 'index.json')));
    await writeJson(path.join(latest, 'critic-evidence.json'), { items: [] });
    const resume = await run('preflight.mjs', [url(), '--skip-deps'], { cwd: dir });
    assert.match(resume.stdout, /Resuming active session/);
    assert.ok(await exists(path.join(latest, 'critic-evidence.json')), 'resume keeps the current run');
  });

  test('--audience is recorded (default general-public), updatable on resume, validated', async () => {
    const dir = await tmpProject();
    const a = await run('preflight.mjs', [url(), '--skip-deps'], { cwd: dir });
    assert.match(a.stdout, /Audience: general-public \(default/);
    assert.equal((await readJson(path.join(dir, '.audit', 'session.json'))).audience, 'general-public');
    const b = await run('preflight.mjs', ['--audience', 'technical-specialist', url(), '--skip-deps'], { cwd: dir });
    assert.equal(b.code, 0, b.stderr);
    assert.equal((await readJson(path.join(dir, '.audit', 'session.json'))).audience, 'technical-specialist');
    const bad = await run('preflight.mjs', [url(), '--skip-deps', '--audience', 'kids'], { cwd: dir });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /--audience must be one of general-public, prosumer, technical-specialist/);
  });

  test('gitignore NOTE asks git: .git/info/exclude counts', { skip: !gitOk && 'git not installed' }, async () => {
    const dir = await tmpProject();
    spawnSync('git', ['init', '-q'], { cwd: dir });
    const first = await run('preflight.mjs', [url(), '--skip-deps'], { cwd: dir });
    assert.match(first.stdout, /NOTE: \.audit\/ is not git-ignored/);
    await fs.appendFile(path.join(dir, '.git', 'info', 'exclude'), '\n.audit/\n');
    const second = await run('preflight.mjs', [url(), '--skip-deps'], { cwd: dir });
    assert.doesNotMatch(second.stdout, /not git-ignored/, second.stdout);
  });

  test('outside a git repo, a root .gitignore entry still satisfies the check', async () => {
    const dir = await tmpProject();
    await fs.writeFile(path.join(dir, '.gitignore'), 'node_modules/\n.audit/\n');
    const r = await run('preflight.mjs', [url(), '--skip-deps'], { cwd: dir, env: { GIT_CEILING_DIRECTORIES: path.dirname(dir) } });
    assert.doesNotMatch(r.stdout, /not git-ignored/);
  });
});

// ---------------------------------------------------------------------------
describe('smoke-spec v2.1: capture, within, ambiguity, unmounted trigger, clock', () => {
  const INV = { viewports: { desktop: { classes: [
    { role: 'button', signature: 'body > nav > button.badge', states: { normal: 2 }, representatives: [{ name: '2 Danger', state: 'normal', ambiguous: 2, locator: { role: 'button', name: '2 Danger', within: { role: 'navigation', name: 'Rivers' } } }],
      members: [{ name: '2 Danger', state: 'normal', ambiguous: 2, locator: { role: 'button', name: '2 Danger', within: { role: 'navigation', name: 'Rivers' } } }] },
    { role: 'button', signature: 'main > div > button', states: { normal: 1 }, representatives: [{ name: 'Layers', state: 'normal', locator: { role: 'button', name: 'Layers' } }], members: [{ name: 'Layers', state: 'normal' }] }] } } };

  test('capture validation: safe unique names; panel/within must be targets; locale must be boolean', () => {
    const { errors } = smoke.validateStories({ stories: [{ id: 'S1', steps: [
      { capture: 'layers open' }, { capture: 'ok-1' }, { capture: 'ok-1' }, { capture: 'p', panel: 'x' },
      { click: { role: 'button', name: 'Layers', within: { nope: 1 } } }, { click: { role: 'button', name: 'Layers' }, locale: 'yes' }] }] }, INV);
    assert.ok(errors.some((e) => /step 1: capture needs a name/.test(e)), errors.join('\n'));
    assert.ok(errors.some((e) => /step 3: duplicate capture name "ok-1"/.test(e)));
    assert.ok(errors.some((e) => /step 4: capture "panel" must be a target/.test(e)));
    assert.ok(errors.some((e) => /step 5: target\.within must be a target/.test(e)));
    assert.ok(errors.some((e) => /step 6: "locale" must be true or false/.test(e)));
    const ok = smoke.validateStories({ stories: [{ id: 'A', steps: [{ capture: 'layers-open', panel: { css: '#layers' } }] }, { id: 'B', steps: [{ capture: 'layers-open' }] }] }, INV);
    assert.deepEqual(ok.errors, [], 'the same capture name in different stories is fine');
  });

  test('ambiguous inventory names warn with the scoped inventory locator; scoped targets do not', () => {
    const w = smoke.validateStories({ stories: [{ id: 'S1', steps: [{ click: { role: 'button', name: '2 Danger' } }] }] }, INV).warnings;
    assert.ok(w.some((x) => /is ambiguous \(2 controls.*"within":\{"role":"navigation","name":"Rivers"\}/.test(x)), w.join('\n'));
    const scoped = smoke.validateStories({ stories: [{ id: 'S1', steps: [{ click: { role: 'button', name: '2 Danger', within: { role: 'navigation', name: 'Rivers' } } }] }] }, INV).warnings;
    assert.ok(!scoped.some((x) => /ambiguous/.test(x)), scoped.join('\n'));
  });

  test('codegen: within scopes the locator; dismiss asserts the trigger is still mounted; --clock emits beforeEach; capture is a comment', () => {
    const doc = { stories: [{ id: 'S1', steps: [
      { click: { role: 'button', name: '2 Danger', within: { role: 'navigation', name: 'Rivers' } } },
      { open: { role: 'button', name: 'Edit station' } }, { dismiss: 'Escape' }, { capture: 'after-edit' }] }] };
    const src = smoke.specSource(doc, { baseUrl: 'http://localhost:1/', coverage: { covered: 0, total: 0, excluded: 0 }, excluded: [], clock: '2030-05-01T00:00:00.000Z' });
    assert.match(src, /safe\(page\.getByRole\("navigation", \{ name: "Rivers" \}\)\.getByRole\("button", \{ name: "2 Danger" \}\)\)/);
    assert.match(src, /await expect\(trigger, 'the open trigger was unmounted, so focus cannot return to it'\)\.toBeAttached\(\{ timeout: 1000 \}\);[\s\S]*await expect\(trigger\)\.toBeFocused\(\);/);
    assert.match(src, /test\.beforeEach\(async \(\{ page \}\) => \{ await page\.clock\.setFixedTime\(new Date\("2030-05-01T00:00:00\.000Z"\)\); \}\);/);
    assert.match(src, /\/\/ checkpoint "after-edit": captured and layout-checked by smoke-spec\.mjs --run/);
    const noOpen = smoke.specSource({ stories: [{ id: 'S2', steps: [{ goto: '/' }, { dismiss: 'Escape' }] }] }, { baseUrl: 'http://localhost:1/', coverage: { covered: 0, total: 0, excluded: 0 }, excluded: [] });
    assert.doesNotMatch(noOpen, /toBeAttached|toBeFocused|setFixedTime/, 'no trigger lines without open; real time without --clock');
  });
});
