/**
 * v2.0 Batch 2: region diffing + ROI crops (visual-triage), destructive classifier, story-flow smoke specs.
 * Unit level (no browser except where noted); end-to-end coverage lives in integration.test.mjs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { SCRIPTS, SKILL, exists, minimalDiagnosis, readJson, run, startSession, tmpProject, writeJson } from './helpers.mjs';

const imp = (rel) => import(pathToFileURL(path.join(SCRIPTS, rel)).href);
const png = await imp('lib/png.mjs');
const triageMod = await imp('visual-triage.mjs');
const { destructiveReason } = await imp('lib/safety.mjs');
const smoke = await imp('smoke-spec.mjs');
const { diff } = createRequire(path.join(SKILL, 'package.json'))('@blazediff/core');

/** Solid RGBA image with optional filled rectangles [{x,y,w,h,c:[r,g,b]}]. */
function image(width, height, rects = [], bg = [255, 255, 255]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([...bg, 255], i * 4);
  for (const { x, y, w, h, c } of rects) for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) data.set([...c, 255], (yy * width + xx) * 4);
  return { width, height, data };
}
async function triageDirs(pairs, { beforeExtra = {}, afterExtra = {} } = {}) {
  const root = await tmpProject();
  const beforeDir = path.join(root, 'baseline'), afterDir = path.join(root, 'latest');
  await fs.mkdir(beforeDir, { recursive: true }); await fs.mkdir(afterDir, { recursive: true });
  for (const [name, b, a] of pairs) {
    if (b) await fs.writeFile(path.join(beforeDir, `${name}.png`), png.encodePng(b));
    if (a) await fs.writeFile(path.join(afterDir, `${name}.png`), png.encodePng(a));
  }
  for (const [f, v] of Object.entries(beforeExtra)) await writeJson(path.join(beforeDir, f), v);
  for (const [f, v] of Object.entries(afterExtra)) await writeJson(path.join(afterDir, f), v);
  const results = await triageMod.triage({ beforeDir, afterDir, diff });
  return { root, afterDir, results, by: Object.fromEntries(results.map((r) => [r.file.replace('.png', ''), r])) };
}

describe('lib/png', () => {
  test('encode → decode round-trips RGBA; crop is native resolution', () => {
    const img = image(37, 21, [{ x: 3, y: 4, w: 5, h: 6, c: [10, 200, 30] }]);
    const back = png.toRgba(png.decodePng(png.encodePng(img)));
    assert.equal(back.width, 37); assert.equal(back.height, 21);
    assert.deepEqual(Array.from(back.data), Array.from(img.data));
    const c = png.crop(img, { x: 3, y: 4, width: 5, height: 6 });
    assert.equal(c.width, 5); assert.equal(c.height, 6);
    assert.deepEqual(Array.from(c.data.subarray(0, 4)), [10, 200, 30, 255]);
  });

  test('pair image: before | red divider | after under a label strip, never wider than 1568px', () => {
    const p = png.pairImage(image(640, 360), image(640, 360, [], [0, 0, 0]));
    assert.equal(p.width, 640 + png.PAIR.divider + 640);
    assert.ok(p.width <= 1568);
    assert.equal(p.height, png.PAIR.strip + 360);
    const px = (x, y) => Array.from(p.data.subarray((y * p.width + x) * 4, (y * p.width + x) * 4 + 3));
    assert.deepEqual(px(640, 100), [220, 38, 38]);
    assert.deepEqual(px(700, 100), [0, 0, 0]);
    assert.notDeepEqual(px(6, 4), px(300, 6), 'BEFORE label drawn in the strip');
    assert.throws(() => png.pairImage(image(800, 10), image(800, 10)), /exceeds 1568/);
  });
});

describe('visual-triage region diffing', () => {
  test('findRegions: two distant blobs → 2 regions; close blobs merge; specks dropped', () => {
    const w = 200, h = 100, m = new Uint8Array(w * h);
    const blob = (x, y, s) => { for (let yy = y; yy < y + s; yy++) for (let xx = x; xx < x + s; xx++) m[yy * w + xx] = 1; };
    blob(10, 10, 10); blob(150, 60, 12); blob(24, 12, 4); m[0 * w + 199] = 1; // lone pixel far from both blobs → speck, dropped
    const { regions } = triageMod.findRegions(m, w, h);
    assert.equal(regions.length, 2, JSON.stringify(regions));
    assert.deepEqual(regions.map((r) => r.pixels).sort((a, b) => a - b), [116, 144]);
  });

  test('tilesFor: huge regions become ≤640×360 native tiles, busiest first, ≤4', () => {
    const w = 1440, h = 900, m = new Uint8Array(w * h).fill(1);
    const tiles = triageMod.tilesFor({ x: 0, y: 0, width: w, height: h }, m, w, h);
    assert.equal(tiles.length, 4);
    for (const t of tiles) assert.ok(t.width <= 640 && t.height <= 360, JSON.stringify(t));
    assert.ok(tiles[0].pixels >= tiles[3].pixels);
  });

  test('identical → UNCHANGED; <25 changed px → UNCHANGED (noise floor); NEW / MISSING / RESIZED', async () => {
    const base = image(300, 200, [{ x: 50, y: 50, w: 40, h: 20, c: [30, 60, 200] }]);
    const tiny = image(300, 200, [{ x: 50, y: 50, w: 40, h: 20, c: [30, 60, 200] }, { x: 200, y: 100, w: 4, h: 4, c: [0, 0, 0] }]);
    const { by } = await triageDirs([['same', base, base], ['tiny', base, tiny], ['new', null, base], ['gone', base, null], ['sized', base, image(310, 200)]]);
    assert.equal(by.same.status, 'UNCHANGED');
    assert.equal(by.tiny.status, 'UNCHANGED');
    assert.equal(by.tiny.diffPixels, 16);
    assert.match(by.tiny.note, /noise floor/);
    assert.equal(by.new.status, 'NEW');
    assert.equal(by.gone.status, 'MISSING');
    assert.equal(by.sized.status, 'RESIZED');
  });

  test('two separate edits → 2 labelled regions with pair.png crops; masked areas are ignored', async () => {
    const before = image(1440, 900, [{ x: 100, y: 100, w: 120, h: 40, c: [29, 78, 216] }]);
    const after = image(1440, 900, [{ x: 100, y: 100, w: 120, h: 40, c: [185, 28, 28] }, { x: 1000, y: 700, w: 60, h: 30, c: [0, 0, 0] }, { x: 600, y: 400, w: 80, h: 20, c: [0, 0, 0] }]);
    const boxes = { desktop: { boxes: [{ selector: 'main', x: 0, y: 0, width: 1440, height: 900 }, { selector: 'button#cta', x: 100, y: 100, width: 120, height: 40 }],
      masks: [{ x: 590, y: 390, width: 100, height: 40 }] } };
    const beforeProbe = { viewports: { desktop: { defects: [{ id: 'VH-01', samples: [{ selector: 'button#cta', x: 100, y: 100, width: 120, height: 40 }] }] } } };
    const { by } = await triageDirs([['desktop', before, after]], { beforeExtra: { 'probe.json': beforeProbe }, afterExtra: { 'boxes.json': boxes } });
    const r = by.desktop;
    assert.equal(r.status, 'CHANGED');
    assert.equal(r.regions.length, 2, 'masked 600,400 edit excluded');
    const cta = r.regions.find((g) => g.x === 100);
    assert.deepEqual(cta.selectors, ['button#cta', 'main']);
    assert.deepEqual(cta.defects, ['VH-01'], 'fixed defect from the BEFORE probe labels its region');
    for (const g of r.regions) for (const c of g.crops) {
      assert.ok(c.width <= 640 && c.height <= 360);
      const dec = png.decodePng(await fs.readFile(c.pair));
      assert.equal(dec.width, c.width * 2 + png.PAIR.divider);
      assert.ok(dec.width <= 1568);
    }
  });

  test('CLI writes visual-triage.json with blazediff method and compact stdout', async () => {
    const dir = await tmpProject();
    const latest = path.join(dir, '.audit', 'artifacts', 'latest'), baseline = path.join(dir, '.audit', 'artifacts', 'baseline');
    await fs.mkdir(latest, { recursive: true }); await fs.mkdir(baseline, { recursive: true });
    await fs.writeFile(path.join(baseline, 'mobile.png'), png.encodePng(image(390, 844)));
    await fs.writeFile(path.join(latest, 'mobile.png'), png.encodePng(image(390, 844, [{ x: 20, y: 20, w: 50, h: 50, c: [0, 0, 0] }])));
    const r = await run('visual-triage.mjs', [], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.json.changed.map((c) => [c.file, c.regions, c.pairs]), [['mobile.png', 1, 1]]);
    const j = await readJson(path.join(latest, 'visual-triage.json'));
    assert.equal(j.method, 'blazediff');
    assert.equal(j.noiseFloorPx, 25);
  });
});

describe('lib/safety destructive classifier', () => {
  test('action verbs and hrefs are excluded; status classes and toggles never are', () => {
    for (const c of [{ name: 'Delete station' }, { name: 'Log out' }, { name: 'Sign out' }, { name: 'Pay now' }, { name: 'Publish' }, { name: 'Revoke token' },
      { name: 'Reset password' }, { name: 'Account', href: '/account/logout' }, { name: 'Remove member' }]) assert.ok(destructiveReason(c), JSON.stringify(c));
    for (const c of [{ name: 'Critical', pressed: 'false' }, { name: 'Danger', role: 'tab' }, { name: 'Delete mode', role: 'switch' }, { name: 'Removed items' },
      { name: 'Release notes' }, { name: 'Payment methods' }, { name: 'Reset filters' }, { name: 'Search' }]) assert.equal(destructiveReason(c), null, JSON.stringify(c));
  });
});

const INVENTORY = { viewports: { desktop: { controls: 5, classes: [
  { id: 'C1', role: 'button', signature: 'main > div.toolbar > button', states: { normal: 2 }, members: [{ name: 'Show alerts', state: 'normal' }, { name: 'Compact view', state: 'normal' }], representatives: [{ name: 'Show alerts', state: 'normal', selector: 'button#alerts' }] },
  { id: 'C2', role: 'button', signature: 'main > div.toolbar > button', states: { danger: 1 }, excluded: 'action "delete"', members: [{ name: 'Delete station', state: 'danger' }], representatives: [{ name: 'Delete station', state: 'danger', selector: 'button#del' }] },
  { id: 'C3', role: 'button', signature: 'main > li > button.station', states: { normal: 2, danger: 1 }, members: [{ name: 'Riverside', state: 'normal' }, { name: 'Lowfield', state: 'danger' }], representatives: [{ name: 'Riverside', state: 'normal', selector: 'button.station' }] },
] } } };

describe('smoke-spec: validation, coverage, codegen', () => {
  test('rejects destructive targets (by name and by inventory), bad actions, fill without value', () => {
    const doc = { stories: [{ id: 'S1', steps: [{ goto: '/' }, { click: { role: 'button', name: 'Delete station' } }, { fill: { label: 'Q' } }, { jump: {} }, { click: { css: '#x' }, toggle: { css: '#y' } }] }] };
    const { errors, warnings } = smoke.validateStories(doc, INVENTORY);
    assert.ok(errors.some((e) => /step 2: button "Delete station" is EXCLUDED \(safety/.test(e)), errors.join('\n'));
    assert.ok(errors.some((e) => /step 3: fill needs a string "value"/.test(e)));
    assert.ok(errors.some((e) => /step 4: exactly one action/.test(e)));
    assert.ok(errors.some((e) => /step 5: exactly one action/.test(e)));
    assert.ok(warnings.some((w) => /1 stories/.test(w)));
    const ok = smoke.validateStories({ stories: [{ id: 'A', steps: [{ toggle: { role: 'button', name: 'Danger' } }] }] }, null);
    assert.deepEqual(ok.errors, [], 'a toggle named like a status is not destructive');
  });

  test('coverage: X/Y excludes safety classes; row FAIL only from its own step', () => {
    const doc = { stories: [{ id: 'S1', steps: [{ goto: '/' }, { toggle: { role: 'button', name: 'Show alerts' } }, { click: { role: 'button', name: 'Lowfield' } }] }] };
    const run1 = { stories: [{ id: 'S1', status: 'FAIL', steps: [{ n: 1, status: 'PASS' }, { n: 2, status: 'PASS' }, { n: 3, status: 'FAIL' }] }] };
    const cov = smoke.computeCoverage(doc, INVENTORY, run1);
    assert.deepEqual([cov.covered, cov.total, cov.excluded], [2, 2, 1]);
    const row = (sig, ex) => cov.rows.find((r) => r.signature === sig && !!r.excluded === ex);
    assert.equal(row('main > div.toolbar > button', false).status, 'PASS');
    assert.equal(row('main > li > button.station', false).status, 'FAIL');
    assert.deepEqual(row('main > li > button.station', false).statesTested, ['danger']);
    assert.match(row('main > div.toolbar > button', true).status, /^EXCLUDED/);
    assert.match(smoke.coverageMarkdown(cov), /\*\*2 \/ 2\*\* \(1 excluded for safety\)/);
  });

  test('spec codegen: read-back assertions, focus return only after open, excluded list as comments', () => {
    const doc = { stories: [
      { id: 'S1', title: 'Search', steps: [{ goto: '/' }, { fill: { label: 'Search' }, value: 'ri' }, { expectUrl: '?q=ri' }, { dismiss: 'Escape' }] },
      { id: 'S2', title: 'Dialog', viewport: 'mobile', steps: [{ open: { role: 'button', name: 'Details' } }, { dismiss: 'Escape' }, { toggle: { role: 'switch', name: 'Units' }, attr: 'aria-checked' }] }] };
    const src = smoke.specSource(doc, { baseUrl: 'http://localhost:5173/', coverage: { covered: 1, total: 2, excluded: 1 }, excluded: ['button#del "Delete station" (action "delete")'] });
    assert.match(src, /import \{ test, expect \} from '@playwright\/test';/);
    assert.match(src, /toHaveValue\("ri"\); \/\/ read-back/);
    assert.match(src, /toHaveURL\(\/\\\?q=ri\/\)/);
    assert.match(src, /\/\/ EXCLUDED \(safety: destructive\/account-altering control\): button#del "Delete station"/);
    assert.match(src, /test\.use\(\{"viewport":\{"width":390,"height":844\},"isMobile":true,"hasTouch":true\}\)/);
    assert.match(src, /toHaveAttribute\("aria-checked", before3 === 'true' \? 'false' : 'true'\)/);
    const s1 = src.slice(src.indexOf('S1: Search'), src.indexOf('ui-audit smoke (mobile)'));
    assert.doesNotMatch(s1, /toBeFocused/, 'no trigger to return focus to in S1');
    const guarded = smoke.specSource({ stories: [{ id: 'G', steps: [{ goto: '/' }, { click: { css: '#del' } }, { toggle: { role: 'button', name: 'Critical' } }] }] },
      { baseUrl: 'http://localhost:1/', coverage: { covered: 0, total: 0, excluded: 0 }, excluded: [] });
    assert.match(guarded, /async function safe\(locator, isToggle = false\)/, 'emitted spec carries the destructive-control guard');
    assert.match(guarded, /await \(await safe\(page\.locator\("#del"\)\)\)\.click\(\);/, 'css targets cannot bypass it');
    assert.match(guarded, /await \(await safe\(page\.getByRole\("button", \{ name: "Critical" \}\), true\)\)\.click\(\);/);
    const s2 = src.slice(src.indexOf('S2: Dialog'));
    assert.match(s2, /let trigger;\s*await page.goto\(new URL\('\/', BASE_URL\)\.href\);[\s\S]*trigger = page\.getByRole\("button", \{ name: "Details" \}\);[\s\S]*await expect\(trigger\)\.toBeFocused\(\);/);
  });
});

describe('smoke-spec: runner-safe spec location', () => {
  test('Playwright config → its testDir with a .spec.ts name; none → e2e/*.pw.ts + dedicated config', async () => {
    const a = await tmpProject();
    await fs.writeFile(path.join(a, 'playwright.config.ts'), "export default { testDir: './tests/e2e', use: {} };");
    const ra = await smoke.detectRunners(a);
    assert.equal(ra.testDir, './tests/e2e');
    assert.equal(path.relative(a, smoke.specLocation(a, ra).spec).replaceAll('\\', '/'), 'tests/e2e/ui-audit.smoke.spec.ts');
    const b = await tmpProject();
    await writeJson(path.join(b, 'package.json'), { devDependencies: { vitest: '^2.0.0' }, jest: { testEnvironment: 'node' } });
    const rb = await smoke.detectRunners(b);
    assert.deepEqual([rb.pwConfig, rb.hasVitest, rb.hasJest, rb.hasPlaywrightTest], [null, true, true, false]);
    const lb = smoke.specLocation(b, rb);
    assert.equal(path.relative(b, lb.spec).replaceAll('\\', '/'), 'e2e/ui-audit.smoke.pw.ts');
    assert.equal(path.relative(b, lb.config).replaceAll('\\', '/'), 'e2e/playwright.config.mjs');
    // Default include patterns never match the standalone name.
    const vitestDefault = /\.(test|spec)\.(c|m)?[jt]sx?$/;
    assert.doesNotMatch('ui-audit.smoke.pw.ts', vitestDefault);
  });

  test('runner check never shells out when the binary is not installed locally', async () => {
    const dir = await tmpProject();
    const t0 = Date.now();
    const r = await smoke.runnerCheck(dir, { hasVitest: true, hasJest: true }, path.join(dir, 'e2e', 'ui-audit.smoke.pw.ts'));
    assert.match(r.vitest, /^SKIPPED \(vitest binary not in node_modules\/\.bin/);
    assert.match(r.jest, /^SKIPPED/);
    assert.ok(Date.now() - t0 < 2000, 'no npx spawn / download');
  });

  test('runner check asks a locally installed runner and reports when it would collect the spec', async () => {
    const dir = await tmpProject();
    const bin = path.join(dir, 'node_modules', '.bin');
    await fs.mkdir(bin, { recursive: true });
    const fake = path.join(dir, 'node_modules', 'fake-runner.cjs');
    await fs.writeFile(fake, "console.log(process.argv.includes('--listTests') ? 'tests/a.test.ts' : 'e2e/ui-audit.smoke.spec.ts');");
    for (const name of ['vitest', 'jest']) {
      await fs.writeFile(path.join(bin, name), `#!/bin/sh\nexec node "$(dirname "$0")/../fake-runner.cjs" "$@"\n`, { mode: 0o755 });
      await fs.writeFile(path.join(bin, `${name}.cmd`), `@node "%~dp0\\..\\fake-runner.cjs" %*\r\n`);
    }
    await writeJson(path.join(dir, 'package.json'), { name: 'x', private: true });
    const r = await smoke.runnerCheck(dir, { hasVitest: true, hasJest: true }, path.join(dir, 'e2e', 'ui-audit.smoke.spec.ts'), { timeoutMs: 60000 });
    assert.match(r.vitest, /^FAIL \(vitest collects ui-audit\.smoke\.spec\.ts; add it to test\.exclude\)/, JSON.stringify(r));
    assert.match(r.jest, /^PASS \(jest does not collect/, JSON.stringify(r));
  });
});

describe('Batch 2 pipeline wiring', () => {
  test('score-evidence ingests FLOW-READBACK (P1) from stories-run.json; it blocks closure until a passing re-run', async () => {
    const dir = await tmpProject();
    const latest = path.join(dir, '.audit', 'artifacts', 'latest');
    await writeJson(path.join(latest, 'probe.json'), { url: 'http://localhost:1/', viewports: { desktop: { defects: [] } }, states: {} });
    await writeJson(path.join(latest, 'stories-run.json'), { stories: [
      { id: 'S2', title: 'Toggles', viewport: 'desktop', status: 'FAIL', failure: { step: 4, action: 'toggle', target: 'button "Compact view"', kind: 'readback', message: 'aria-pressed stayed "false"' } },
      { id: 'S3', title: 'Flaky selector', viewport: 'desktop', status: 'INCONCLUSIVE', failure: { step: 2, action: 'click', target: 'css', kind: 'action', message: 'timeout' } }] });
    await startSession(dir, { sourceEdits: 1 });
    const r = await run('score-evidence.mjs', [], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    const flows = (await readJson(path.join(dir, '.audit', 'diagnosis.json'))).defects.filter((d) => d.id === 'FLOW-READBACK');
    assert.deepEqual(flows.map((d) => [d.location, d.severity, d.status]), [['story:S2', 'P1', 'OPEN']], 'action errors are INCONCLUSIVE, not defects');
    const end = await run('preflight.mjs', ['--end'], { cwd: dir });
    assert.equal(end.code, 2);
    assert.match(end.stderr, /FLOW-READBACK@story:S2/);
    await writeJson(path.join(latest, 'stories-run.json'), { stories: [{ id: 'S2', status: 'PASS', steps: [] }] });
    await run('score-evidence.mjs', [], { cwd: dir });
    assert.ok(!(await readJson(path.join(dir, '.audit', 'diagnosis.json'))).defects.some((d) => d.id === 'FLOW-READBACK'));
  });

  test('a new session archives stale stories.json and stories-run.json (v2.1: inside archived latest/)', async () => {
    const { serveFixtures } = await import('./helpers.mjs');
    const srv = await serveFixtures();
    try {
      const dir = await tmpProject();
      await writeJson(path.join(dir, '.audit', 'stories.json'), { stories: [] });
      await writeJson(path.join(dir, '.audit', 'artifacts', 'latest', 'stories-run.json'), { stories: [] });
      await writeJson(path.join(dir, '.audit', 'diagnosis.json'), minimalDiagnosis([]));
      const r = await run('preflight.mjs', [`${srv.base}/good-page.html`, '--skip-deps'], { cwd: dir });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /Archived stale .*stories\.json.*latest/);
      assert.ok(!(await exists(path.join(dir, '.audit', 'stories.json'))));
      assert.ok(!(await exists(path.join(dir, '.audit', 'artifacts', 'latest', 'stories-run.json'))));
      const [stamp] = await fs.readdir(path.join(dir, '.audit', 'archive'));
      assert.ok(await exists(path.join(dir, '.audit', 'archive', stamp, 'latest', 'stories-run.json')), 'v2.1: the whole latest/ folder is archived');
    } finally { srv.server.close(); }
  });

  test('smoke-spec refuses invalid stories (exit 2) and --run on NON-LOCAL targets', async () => {
    const dir = await tmpProject();
    await writeJson(path.join(dir, '.audit', 'session.json'), { url: 'https://staging.example.com/', target: 'NON-LOCAL', allowNonLocal: false, startedAt: new Date().toISOString(), sourceEdits: 0 });
    await writeJson(path.join(dir, '.audit', 'stories.json'), { stories: [{ id: 'S1', steps: [{ click: { role: 'button', name: 'Sign out' } }] }] });
    const bad = await run('smoke-spec.mjs', [], { cwd: dir });
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /Sign out" is EXCLUDED \(safety/);
    await writeJson(path.join(dir, '.audit', 'stories.json'), { stories: [{ id: 'S1', steps: [{ goto: '/' }] }] });
    const nl = await run('smoke-spec.mjs', ['--run'], { cwd: dir });
    assert.equal(nl.code, 2);
    assert.match(nl.stderr, /REFUSED --run: NON-LOCAL target/);
    const ok = await run('smoke-spec.mjs', [], { cwd: dir });
    assert.equal(ok.code, 0, ok.stderr);
  });
});
