/**
 * End-to-end: real Chromium against fixture pages.
 * Requires `npm run setup` (Playwright + Chromium in skills/ui-ux-auditor).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { SKILL, exists, readJson, run, serveFixtures, tmpProject, writeJson } from './helpers.mjs';

let srv;
before(async () => { srv = await serveFixtures(); });
after(() => srv.server.close());

async function audit(page, { env = {}, query = '' } = {}) {
  const dir = await tmpProject();
  const url = `${srv.base}/${page}${query}`;
  const pre = await run('preflight.mjs', [url], { cwd: dir, env });
  assert.equal(pre.code, 0, pre.stderr);
  const probe = await run('probe-matrix.mjs', [url], { cwd: dir, env, timeout: 300000 });
  assert.equal(probe.code, 0, probe.stderr);
  const score = await run('score-evidence.mjs', [], { cwd: dir });
  assert.equal(score.code, 0, score.stderr);
  return { dir, url, pre, probe, score, diag: await readJson(path.join(dir, '.audit', 'diagnosis.json')),
    report: await readJson(path.join(dir, '.audit', 'artifacts', 'latest', 'probe.json')) };
}

describe('bad-page.html', { timeout: 300000 }, () => {
  let r;
  before(async () => { r = await audit('bad-page.html'); });

  test('stdout stays compact (full telemetry on disk)', () => {
    assert.ok(r.probe.stdout.length < 4000, `probe stdout ${r.probe.stdout.length} chars`);
    assert.ok(r.score.stdout.length < 4000, `score stdout ${r.score.stdout.length} chars`);
  });

  test('detects the planted defects', () => {
    const found = new Set(r.diag.defects.map((d) => d.id));
    for (const id of ['LAY-OVERFLOW', 'IA-02', 'CONTRAST-DUAL', 'ERG-TARGET', 'STATE-FOCUS', 'LAY-ALIGN']) {
      assert.ok(found.has(id), `expected ${id}; got ${[...found].join(', ')}`);
    }
  });

  test('v0.1.2: ERG-TARGET / MOB-INPUT / TYP-MEASURE carry actionable samples', async () => {
    const probe = await readJson(path.join(r.dir, '.audit', 'artifacts', 'latest', 'probe.json'));
    const find = (vp, id) => probe.viewports[vp].defects.find((d) => d.id === id);
    const erg = find('mobile', 'ERG-TARGET');
    assert.ok(erg.samples.length >= 1 && erg.samples.length <= 10);
    const tiny = erg.samples.find((s) => s.selector === 'button#tiny.ghost');
    assert.ok(tiny, JSON.stringify(erg.samples));
    assert.equal(tiny.text, 'x');
    assert.ok(tiny.width < 44 && tiny.height < 44);
    assert.match(erg.detail, /button#tiny/);
    const inp = find('mobile', 'MOB-INPUT');
    assert.equal(inp.samples[0].selector, 'input#filter');
    assert.equal(inp.samples[0].text, 'Filter items');
    const prose = find('desktop', 'TYP-MEASURE');
    assert.equal(prose.samples[0].selector, 'p#essay');
    assert.ok(prose.samples[0].width > 1000);
  });

  test('overflow is attributed to narrow viewports only', () => {
    const d = r.diag.defects.find((x) => x.id === 'LAY-OVERFLOW');
    assert.ok(d.viewports.includes('reflow320'));
    assert.ok(!d.viewports.includes('desktop'));
  });

  test('baseline + viewport-sized captures exist; visual-triage reports unchanged on re-probe', async () => {
    for (const f of ['desktop.png', 'reflow320.png', 'state-error.png', 'probe.json']) {
      assert.ok(await exists(path.join(r.dir, '.audit', 'artifacts', 'baseline', f)), f);
    }
    const t = await run('visual-triage.mjs', [], { cwd: r.dir });
    assert.equal(t.code, 0, t.stderr);
    assert.deepEqual(t.json.changed, []);
  });

  test('error state: mocked 500 crash is caught', () => {
    assert.ok(r.diag.defects.some((d) => d.id === 'STATE-CRASH' || d.id === 'STATE-ERROR-ANNOUNCE'));
  });
});

describe('mobile-page.html (Batch 1 probes: collide, clip, caps, color-scheme, mobile CSS, spacing)', { timeout: 400000 }, () => {
  let r;
  before(async () => { r = await audit('mobile-page.html'); });
  const vp = (name) => r.report.viewports[name];
  const def = (name, id) => vp(name).defects.find((d) => d.id === id);
  const sels = (d) => (d?.samples || []).map((s) => s.selector);

  test('667x375 landscape viewport is probed; tool status + LOCAL safety are recorded', () => {
    assert.ok(vp('landscape'), Object.keys(r.report.viewports).join(','));
    assert.equal(r.report.safety.target, 'LOCAL');
    assert.equal(r.report.toolStatus.rtlStress, 'PASS');
    assert.match(r.report.toolStatus['state-error'], /^INCONCLUSIVE \(no request matched/);
    assert.match(r.report.toolStatus.axe, /^(PASS|FAIL)/);
    assert.ok(r.probe.json.toolStatus && r.probe.json.safety, 'compact stdout carries safety + toolStatus');
  });

  test('LAY-COLLIDE: toast over dock fires; dialog over header and full-bleed canvas do not', () => {
    for (const v of ['desktop', 'mobile', 'landscape']) {
      const s = sels(def(v, 'LAY-COLLIDE'));
      assert.deepEqual(s, ['div#toast × footer#dock'], `${v}: ${s}`);
    }
  });

  test('TYP-CLIP flags hard-clipped text only (not ellipsis, not sr-only)', () => {
    const d = def('mobile', 'TYP-CLIP');
    assert.equal(d.severity, 'P1');
    assert.deepEqual(sels(d), ['div#clipme']);
    assert.ok(d.samples[0].clippedPx > 0 && d.samples[0].text.startsWith('Long unbroken'));
  });

  test('TYP-CAPS flags <11px all-caps labels, not bare acronyms', () => {
    assert.deepEqual(sels(def('mobile', 'TYP-CAPS')), ['span#eyebrow']);
  });

  test('VH-07: dark surface without color-scheme: dark', () => {
    assert.match(def('desktop', 'VH-07').detail, /without color-scheme: dark/);
  });

  test('MOB-SAFEAREA reads rule text (incl. custom-property indirection): top bar flagged, dock passes; mobile only', () => {
    const d = def('mobile', 'MOB-SAFEAREA');
    assert.equal(d.severity, 'P2');
    assert.deepEqual(d.samples.map((s) => `${s.selector}:${s.edge}`), ['header#top:top']);
    assert.equal(def('desktop', 'MOB-SAFEAREA'), undefined);
  });

  test('MOB-OVERSCROLL: open sheet scroller without overscroll-behavior: contain', () => {
    const d = def('mobile', 'MOB-OVERSCROLL');
    assert.deepEqual(sels(d), ['div#sheet']);
    assert.match(d.detail, /overscroll-behavior: auto/);
  });

  test('MOB-HOVERONLY: hover-only reveal flagged; rule with a :focus-within twin passes', () => {
    const s = sels(def('mobile', 'MOB-HOVERONLY'));
    assert.deepEqual(s, ['.card:hover .actions']);
  });

  test('ERG: mobile stays strict at 44px; desktop applies the WCAG 2.5.8 spacing exception; <8px gaps are ERG-SPACING', () => {
    assert.ok(sels(def('mobile', 'ERG-TARGET')).includes('button#lone'));
    const desk = sels(def('desktop', 'ERG-TARGET'));
    assert.ok(desk.includes('button#duo-a') && desk.includes('button#duo-b'), desk.join(','));
    assert.ok(!desk.includes('button#lone'), 'isolated 16px target passes via the spacing exception');
    const sp = def('mobile', 'ERG-SPACING');
    assert.equal(sp.severity, 'P2');
    assert.ok(sels(sp).includes('button#pa ↔ button#pb'), sels(sp).join(','));
    assert.equal(def('desktop', 'ERG-SPACING'), undefined);
  });

  test('console text is credential-redacted in probe.json; diagnosis keeps samples', () => {
    const c = vp('mobile').consoleErrors.join(' ');
    assert.match(c, /api_key=REDACTED&page=2/);
    assert.doesNotMatch(c, /sk_live_ABC123/);
    const collide = r.diag.defects.find((d) => d.id === 'LAY-COLLIDE');
    assert.equal(collide.samples[0].selector, 'div#toast × footer#dock');
    assert.ok(collide.viewports.includes('landscape'));
  });
});

describe('NON-LOCAL target (read-only probe)', { timeout: 400000 }, () => {
  test('skips mocked states + RTL mutation, warns, and redacts the target URL', async () => {
    const r = await audit('bad-page.html', { env: { UI_AUDIT_FORCE_NON_LOCAL: '1' }, query: '?token=secret123&view=list' });
    assert.match(r.probe.stderr, /NON-LOCAL.*read-only probes only/s);
    assert.equal(r.report.safety.target, 'NON-LOCAL');
    assert.match(r.report.safety.mutations, /^SKIPPED/);
    for (const mode of ['empty', 'error']) {
      assert.match(r.report.states[mode].skipped, /--allow-non-local/);
      assert.equal(r.report.toolStatus[`state-${mode}`], 'SKIPPED (NON-LOCAL target)');
      assert.ok(!(await exists(path.join(r.dir, '.audit', 'artifacts', 'latest', `state-${mode}.png`))));
    }
    assert.equal(r.report.toolStatus.rtlStress, 'SKIPPED (NON-LOCAL target)');
    assert.ok(!r.diag.defects.some((d) => ['STATE-CRASH', 'STATE-ERROR-ANNOUNCE', 'MC-06'].includes(d.id)));
    assert.ok(r.diag.defects.some((d) => d.id === 'ERG-TARGET'), 'read-only checks still run');
    const all = r.pre.stdout + r.pre.stderr + r.probe.stdout + r.probe.stderr + JSON.stringify(r.report);
    assert.doesNotMatch(all, /secret123/);
    assert.match(r.report.url, /token=REDACTED&view=list/);
  });
});

describe('flow-page.html (Batch 2: inventory, story run, read-back, coverage, spec emit)', { timeout: 400000 }, () => {
  let r, run1, inv;
  const STORIES = { stories: [
    { id: 'S1', title: 'Search narrows the list', steps: [{ goto: '/flow-page.html' }, { fill: { label: 'Search stations' }, value: 'river' },
      { expect: { role: 'button', name: 'Riverside' }, visible: true }, { fill: { label: 'Search stations' }, value: 'zzz' }, { expect: { text: 'No stations match.' }, visible: true }] },
    { id: 'S2', title: 'Toggles and filters', steps: [{ goto: '/flow-page.html' }, { toggle: { role: 'button', name: 'Show alerts' } },
      { toggle: { role: 'button', name: 'Critical' } }, { toggle: { role: 'button', name: 'Compact view' } }] },
    { id: 'S3', title: 'Details dialog', viewport: 'mobile', steps: [{ goto: '/flow-page.html' }, { open: { role: 'button', name: 'Details' } },
      { dismiss: 'Escape' }, { click: { role: 'button', name: 'Lowfield' } }, { click: { role: 'button', name: 'Millbrook' } }] },
    { id: 'S4', title: 'Runtime guard', steps: [{ goto: '/flow-page.html' }, { click: { css: '#del' } }] },
  ] };
  before(async () => {
    r = await audit('flow-page.html');
    inv = await readJson(path.join(r.dir, '.audit', 'artifacts', 'latest', 'inventory.json'));
    await writeJson(path.join(r.dir, '.audit', 'stories.json'), STORIES);
    run1 = await run('smoke-spec.mjs', ['--run', '--emit'], { cwd: r.dir, timeout: 240000 });
  });

  test('inventory: equivalence classes with one representative per data state; action-based exclusion only', () => {
    const classes = inv.viewports.desktop.classes;
    const station = classes.find((c) => c.signature.endsWith('button.station'));
    assert.deepEqual(Object.keys(station.states).sort(), ['danger', 'normal', 'warning']);
    assert.equal(station.count, 5);
    assert.deepEqual(station.representatives.map((m) => m.state).sort(), ['danger', 'normal', 'warning']);
    const excluded = classes.filter((c) => c.excluded).flatMap((c) => c.representatives.map((m) => m.name)).sort();
    assert.deepEqual(excluded, ['Delete station', 'Log out']);
    const pills = classes.find((c) => c.signature.endsWith('button.pill'));
    assert.ok(!pills.excluded, 'a "danger" status class on an aria-pressed filter is not destructive');
    assert.ok(r.probe.json.inventory.desktop.excluded === 2);
  });

  test('--run: read-backs pass on working controls, catch the silent no-op, and the runtime guard refuses #del', () => {
    assert.equal(run1.code, 0, run1.stderr);
    const res = run1.json.run;
    assert.equal(res.S1, 'PASS');
    assert.equal(res.S3, 'PASS', 'dialog opens, focus moves in, Escape closes, focus returns to Details');
    assert.match(res.S2, /^FAIL @ step 4 toggle: aria-pressed stayed "false" after click \(expected true\): silent no-op/);
    assert.match(res.S4, /^INCONCLUSIVE @ step 2 click: EXCLUDED \(safety: destructive\/account-altering control\): "Delete station"/);
    assert.equal(run1.json.readbackFailures, 1);
  });

  test('stories-run.json → FLOW-READBACK (P1) in diagnosis; coverage is report-only', async () => {
    const s = await run('score-evidence.mjs', [], { cwd: r.dir });
    assert.equal(s.code, 0, s.stderr);
    const diag = await readJson(path.join(r.dir, '.audit', 'diagnosis.json'));
    assert.deepEqual(diag.defects.filter((d) => d.id === 'FLOW-READBACK').map((d) => d.location), ['story:S2']);
    const md = await fs.readFile(path.join(r.dir, '.audit', 'artifacts', 'latest', 'coverage.md'), 'utf8');
    assert.match(md, /Unique interactive patterns exercised: \*\*4 \/ 5\*\* \(2 excluded for safety\)/);
    assert.match(md, /`main > div\.pills > button\.pill` \| Critical \| danger, warning \| danger \| S2 \| PASS/);
    assert.match(md, /`main > div\.toolbar > button` \| Show alerts .*\| FAIL/);
  });

  test('--emit: standalone .pw.ts spec + dedicated config (no Playwright/Vitest/Jest in the repo)', async () => {
    const e = run1.json.emit;
    assert.equal(e.spec, 'e2e/ui-audit.smoke.pw.ts');
    assert.equal(e.config, 'e2e/playwright.config.mjs');
    assert.deepEqual(e.runnerCheck, {});
    assert.match(e.install, /npm i -D @playwright\/test/);
    const spec = await fs.readFile(path.join(r.dir, 'e2e', 'ui-audit.smoke.pw.ts'), 'utf8');
    assert.match(spec, /EXCLUDED \(safety: destructive\/account-altering control\): button#del\.danger "Delete station"/);
    assert.match(spec, /Coverage: 4\/5 unique interactive patterns \(2 excluded for safety\)/);
    const cfg = await fs.readFile(path.join(r.dir, 'e2e', 'playwright.config.mjs'), 'utf8');
    assert.match(cfg, /testMatch: "ui-audit\.smoke\.pw\.ts"/);
  });
});

describe('triage-a/b.html (Batch 2: real-browser region diff + mask)', { timeout: 400000 }, () => {
  test('one changed button → one labelled region per viewport; the masked clock never shows up', async () => {
    const r = await audit('triage-a.html');
    const b = await run('probe-matrix.mjs', [`${srv.base}/triage-b.html`], { cwd: r.dir, timeout: 300000 });
    assert.equal(b.code, 0, b.stderr);
    const t = await run('visual-triage.mjs', [], { cwd: r.dir });
    assert.equal(t.code, 0, t.stderr);
    const j = await readJson(path.join(r.dir, '.audit', 'artifacts', 'latest', 'visual-triage.json'));
    const desk = j.results.find((x) => x.file === 'desktop.png');
    assert.equal(desk.status, 'CHANGED');
    assert.equal(desk.regions.length, 1, JSON.stringify(desk.regions.map((g) => [g.x, g.y, g.width, g.height, g.selectors])));
    assert.equal(desk.regions[0].selectors[0], 'button#cta');
    const pair = desk.regions[0].crops[0];
    assert.ok(await exists(pair.pair));
    assert.ok(pair.width <= 640 && pair.height <= 360);
    for (const name of ['tablet.png', 'mobile.png', 'reflow320.png', 'landscape.png']) {
      const res = j.results.find((x) => x.file === name);
      if (res.status === 'CHANGED') assert.ok(res.regions.every((g) => g.selectors.includes('button#cta')), `${name}: ${JSON.stringify(res.regions.map((g) => g.selectors))}`);
    }
  });
});

describe('canvas-page.html (full-bleed focus target)', { timeout: 300000 }, () => {
  test('v0.1.2: a full-bleed <canvas> under chrome is exempt; a covered small control is still flagged', async () => {
    const r = await audit('canvas-page.html');
    const probe = await readJson(path.join(r.dir, '.audit', 'artifacts', 'latest', 'probe.json'));
    const hits = probe.viewports.desktop.focusObscured;
    assert.ok(!hits.some((h) => h.element.startsWith('CANVAS')), JSON.stringify(hits));
    assert.ok(hits.some((h) => h.element === 'BUTTON:hidden-btn' && h.coveredBy.startsWith('div.chrome') && h.level === 'hidden'), JSON.stringify(hits));
    const focus = r.diag.defects.filter((d) => d.id === 'FOCUS-OBSCURED');
    assert.ok(focus.some((d) => d.location === 'focus:hidden' && d.severity === 'P0'), JSON.stringify(focus));
  });
});

describe('shaped-page.html (object-shaped APIs)', { timeout: 300000 }, () => {
  test('empty state keeps API shapes, so empty data does not crash', async () => {
    const r = await audit('shaped-page.html');
    const probe = await readJson(path.join(r.dir, '.audit/artifacts/latest/probe.json'));
    const empty = probe.states.empty;
    assert.ok(empty.routeHits >= 2, JSON.stringify(empty));
    assert.equal(empty.stubKinds.shaped, 2, JSON.stringify(empty.stubKinds));
    assert.equal(empty.uncaughtErrors, 0);
    assert.ok(!r.diag.defects.some((d) => d.id === 'STATE-CRASH' && d.location === 'state:empty'));
  });
});

describe('good-page.html', { timeout: 300000 }, () => {
  test('no P0 defects', async () => {
    const r = await audit('good-page.html');
    const p0 = r.diag.defects.filter((d) => d.severity === 'P0');
    assert.deepEqual(p0.map((d) => `${d.id}: ${d.detail}`), []);
  });
});

describe('panel-page.html (v2.1: accnames, checkpoints, dead space, buried siblings, shift, locale wrap, perf, unmounted trigger, clock)', { timeout: 500000 }, () => {
  let r, inv, smoke, runJson, diag;
  const P = '/panel-page.html';
  const STORIES = { stories: [
    { id: 'S1', title: 'Layers popover', steps: [{ goto: P }, { toggle: { role: 'button', name: 'Layers' }, attr: 'aria-expanded' },
      { capture: 'layers-open', panel: { css: '#layers' } }, { toggle: { role: 'switch', name: 'Rivers' }, attr: 'aria-checked' }, { toggle: { role: 'switch', name: 'Labels' }, attr: 'aria-checked' }] },
    { id: 'S2', title: 'Spanish (sets lang)', steps: [{ goto: P }, { click: { role: 'button', name: 'Español' } }] },
    { id: 'S3', title: 'German, tagged locale', steps: [{ goto: P }, { click: { role: 'button', name: 'Deutsch' }, locale: true }] },
    { id: 'S4', title: 'German, untagged', steps: [{ goto: P }, { click: { role: 'button', name: 'Deutsch' } }] },
    { id: 'S5', title: 'Slow recalculation', steps: [{ goto: P }, { click: { role: 'button', name: 'Recalculate' } }] },
    { id: 'S6', title: 'Trigger unmounts', steps: [{ goto: P }, { open: { role: 'button', name: 'Edit station' } }, { dismiss: 'Escape' }] },
    { id: 'S7', title: 'Frozen clock', steps: [{ goto: P }, { expect: { css: '#year' }, text: 'Year 2030' }] },
    { id: 'S8', title: 'Scoped duplicate', steps: [{ goto: P }, { click: { role: 'button', name: '2 Danger', within: { role: 'navigation', name: 'Rivers' } } }] },
    { id: 'S9', title: 'Ambiguous duplicate', steps: [{ goto: P }, { click: { role: 'button', name: '2 Danger' } }] },
  ] };
  before(async () => {
    r = await audit('panel-page.html');
    const latest = path.join(r.dir, '.audit', 'artifacts', 'latest');
    inv = await readJson(path.join(latest, 'inventory.json'));
    await writeJson(path.join(r.dir, '.audit', 'stories.json'), STORIES);
    smoke = await run('smoke-spec.mjs', ['--run', '--clock', '2030-05-01T00:00:00Z'], { cwd: r.dir, timeout: 300000 });
    runJson = await readJson(path.join(latest, 'stories-run.json'));
    const s = await run('score-evidence.mjs', [], { cwd: r.dir });
    assert.equal(s.code, 0, s.stderr);
    diag = await readJson(path.join(r.dir, '.audit', 'diagnosis.json'));
  });
  const story = (id) => runJson.stories.find((s) => s.id === id);

  test('inventory names match Playwright getByRole: "2 Danger" (not "2Danger"), sr-only text kept; scoped locators resolve to exactly 1', async () => {
    const reps = inv.viewports.desktop.classes.flatMap((c) => c.representatives);
    const badges = reps.filter((m) => m.name === '2 Danger');
    assert.equal(badges.length, 2, JSON.stringify(reps.map((m) => m.name)));
    assert.ok(!reps.some((m) => /2Danger/.test(m.name)));
    assert.deepEqual(badges.map((m) => m.ambiguous), [2, 2]);
    assert.deepEqual(badges.map((m) => m.locator.within).sort((a, b) => a.role.localeCompare(b.role)),
      [{ role: 'navigation', name: 'Rivers' }, { role: 'region', name: 'Lakes' }]);
    assert.ok(reps.some((m) => m.name === 'Settings'), 'visually-hidden (sr-only) text is part of the accessible name');
    // Ground truth: every representative locator resolves to exactly one element with the skill's real Playwright.
    const { chromium } = createRequire(path.join(SKILL, 'package.json'))('playwright');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(r.url);
      for (const m of reps) {
        const L = m.locator;
        const base = L.within ? page.getByRole(L.within.role, L.within.name ? { name: L.within.name } : {}) : page;
        const loc = L.text ? base.getByText(L.text, { exact: !!L.exact }) : base.getByRole(L.role, { name: L.name, exact: !!L.exact });
        assert.equal(await loc.count(), 1, JSON.stringify(L));
      }
      assert.deepEqual(reps.find((m) => m.name === 'Gauges').locator, { text: 'Gauges', exact: true }, '<summary> has no ARIA role in Playwright: exact text');
    } finally { await browser.close(); }
  });

  test('resting page: LAY-DEADSPACE (sparse bar only, not the split bar or full-bleed header), IA-BURIED-SIBLINGS (not the <details> twin)', () => {
    const d = r.report.viewports.desktop.defects;
    const dead = d.find((x) => x.id === 'LAY-DEADSPACE');
    assert.deepEqual(dead.samples.map((s) => s.selector), ['div#deadbar'], JSON.stringify(dead));
    const buried = d.find((x) => x.id === 'IA-BURIED-SIBLINGS');
    assert.deepEqual(buried.samples.map((s) => [s.panel, s.selector]), [['aside.sheet', 'ul#readings']], JSON.stringify(buried));
    assert.deepEqual(buried.samples[0].buriedLabels, ['Legend']);
  });

  test('FOCUS-OBSCURED split: fully hidden → P0 (2.4.11 AA); half covered → P2 (2.4.12 AAA)', () => {
    const f = r.report.viewports.desktop.focusObscured;
    assert.deepEqual(f.map((o) => [o.element, o.level]), [['BUTTON:under-full', 'hidden'], ['BUTTON:under-part', 'partial']]);
    const sev = Object.fromEntries(diag.defects.filter((x) => x.id === 'FOCUS-OBSCURED').map((x) => [x.location, x.severity]));
    assert.deepEqual(sev, { 'focus:hidden': 'P0', 'focus:partial': 'P2' });
  });

  test('capture checkpoint: PNG + panel PNG written; TYP-CLIP found only in the OPEN popover', async () => {
    assert.equal(smoke.code, 0, smoke.stderr);
    const cps = path.join(r.dir, '.audit', 'artifacts', 'latest', 'checkpoints');
    assert.ok(await exists(path.join(cps, 'S1-layers-open.png')));
    assert.ok(await exists(path.join(cps, 'S1-layers-open-panel.png')));
    assert.equal((await readJson(path.join(cps, 'index.json')))[0].name, 'layers-open');
    assert.ok(!r.report.viewports.desktop.defects.some((x) => x.id === 'TYP-CLIP'), 'hidden at rest');
    const clip = story('S1').checks.find((c) => c.id === 'TYP-CLIP');
    assert.equal(clip.checkpoint, 'S1/layers-open');
    assert.equal(clip.samples[0].selector, 'span.clip');
    const d = diag.defects.find((x) => x.id === 'TYP-CLIP');
    assert.ok(d.viewports.includes('checkpoint:S1/layers-open'), JSON.stringify(d));
  });

  test('LAY-SHIFT-ON-TOGGLE: the growing switch moves the plain-<div> popover; the inert one does not', () => {
    const shifts = story('S1').checks.filter((c) => c.id === 'LAY-SHIFT-ON-TOGGLE');
    assert.deepEqual(shifts.map((c) => [c.step, c.selector]), [[4, 'div#layers']], JSON.stringify(shifts));
    assert.match(shifts[0].detail, /moved the panel 80px/);
  });

  test('LAY-LOCALE-WRAP: lang change wraps the toolbar and strands the divider; "locale": true catches an SPA that keeps lang; untagged does not', () => {
    const wrap = (id) => story(id).checks.filter((c) => c.id === 'LAY-LOCALE-WRAP');
    assert.match(wrap('S2')[0].detail, /lang "en" → "es".*wrapped from 1 row to 2 and left a divider stranded/);
    assert.equal(wrap('S3').length, 1);
    assert.equal(wrap('S4').length, 0);
  });

  test('PERF-INTERACTION: a 350ms click handler is P1 with a script culprit', () => {
    const p = story('S5').perf;
    assert.ok(p.durationMs > 300, JSON.stringify(p));
    assert.equal(p.severity, 'P1');
    assert.match(p.culprit, /recalc/);
    assert.ok(diag.defects.some((x) => x.id === 'PERF-INTERACTION' && x.location === 'story:S5' && x.severity === 'P1'));
    assert.ok(!diag.defects.some((x) => x.id === 'PERF-INTERACTION' && x.location !== 'story:S5'));
  });

  test('unmounted trigger fails fast (no 30s timeout) and names where focus went', () => {
    const s = story('S6');
    assert.equal(s.status, 'FAIL');
    assert.match(s.failure.message, /no longer in the DOM \(unmounted\); focus is on <body>/);
    assert.ok(s.ms < 10000, `${s.ms}ms`);
  });

  test('--clock parity: frozen Date in stories; mismatch with the real-time probe is warned', () => {
    assert.equal(r.report.clock, 'real');
    assert.equal(runJson.clock, '2030-05-01T00:00:00.000Z');
    assert.equal(story('S7').status, 'PASS');
    assert.ok(smoke.json.warnings.some((w) => /clock mismatch: probe-matrix ran with clock real/.test(w)));
  });

  test('duplicate labels: scoped target passes; unscoped is INCONCLUSIVE with the inventory hint (and warned at validation)', () => {
    assert.equal(story('S8').status, 'PASS');
    assert.equal(story('S9').status, 'INCONCLUSIVE');
    assert.match(story('S9').failure.message, /ambiguous target button "2 Danger" matches 2 elements; use the inventory locator/);
    assert.ok(smoke.json.warnings.some((w) => /S9 step 2: button "2 Danger" is ambiguous/.test(w)));
  });

  test('real time by default: without --clock the page sees the current year', async () => {
    const stories = path.join(r.dir, '.audit', 'stories-real.json');
    await writeJson(stories, { stories: [{ id: 'R1', steps: [{ goto: P }, { expect: { css: '#year' }, text: `Year ${new Date().getFullYear()}` }] }] });
    const real = await run('smoke-spec.mjs', ['--run', '--stories', stories], { cwd: r.dir, timeout: 120000 });
    assert.equal(real.code, 0, real.stderr);
    assert.equal(real.json.run.R1, 'PASS');
    assert.ok(!real.json.warnings.some((w) => /clock mismatch/.test(w)));
  });
});

describe('v2.2.0: CX-EMOJI-OVERUSE, TYP-WALL-OF-TEXT and IA-TOGGLE-CLOSE (Chromium)', { timeout: 300000 }, () => {
  let r, smoke, runJson, diag;
  before(async () => {
    r = await audit('v22-page.html');
    await writeJson(path.join(r.dir, '.audit', 'stories.json'), {
      stories: [
        {
          id: 'S1', title: 'Stuck Forecast trigger fails IA-TOGGLE-CLOSE even without aria-expanded', viewport: 'desktop',
          steps: [
            { goto: '/v22-page.html' },
            { open: { role: 'button', name: 'Forecast', exact: true }, dialog: { role: 'dialog', name: 'Forecast' }, toggleClose: true },
            { dismiss: { role: 'button', name: 'Close forecast' }, dialog: { role: 'dialog', name: 'Forecast' } },
          ],
        },
        {
          id: 'S2', title: 'Reversible Layers trigger passes IA-TOGGLE-CLOSE', viewport: 'desktop',
          steps: [
            { goto: '/v22-page.html' },
            { open: { role: 'button', name: 'Layers', exact: true }, dialog: { role: 'dialog', name: 'Layers' }, toggleClose: true },
            { dismiss: 'trigger', dialog: { role: 'dialog', name: 'Layers' } },
          ],
        },
        {
          id: 'S3', title: 'Warnings dialog catches CX-EMOJI-OVERUSE and TYP-WALL-OF-TEXT at checkpoint', viewport: 'desktop',
          steps: [
            { goto: '/v22-page.html' },
            { open: { role: 'button', name: '⚠️ Warnings' }, dialog: { role: 'dialog', name: 'Warnings' }, toggleClose: true },
            { capture: 'warnings-open', panel: { role: 'dialog', name: 'Warnings' } },
            { dismiss: 'trigger', dialog: { role: 'dialog', name: 'Warnings' } },
          ],
        },
      ],
    });
    smoke = await run('smoke-spec.mjs', ['--run'], { cwd: r.dir, timeout: 120000 });
    runJson = await readJson(path.join(r.dir, '.audit', 'artifacts', 'latest', 'stories-run.json'));
    await run('score-evidence.mjs', [], { cwd: r.dir });
    diag = await readJson(path.join(r.dir, '.audit', 'diagnosis.json'));
  });

  test('IA-TOGGLE-CLOSE flags stuck Forecast trigger and passes reversible Layers trigger', () => {
    assert.equal(smoke.code, 0, smoke.stderr);
    const s1 = runJson.stories.find((s) => s.id === 'S1');
    const s2 = runJson.stories.find((s) => s.id === 'S2');
    assert.ok(s1.checks.some((c) => c.id === 'IA-TOGGLE-CLOSE' && c.severity === 'P2'), JSON.stringify(s1.checks));
    assert.ok(!s2.checks.some((c) => c.id === 'IA-TOGGLE-CLOSE'), JSON.stringify(s2.checks));
    assert.equal(s2.status, 'PASS');
  });

  test('CX-EMOJI-OVERUSE and TYP-WALL-OF-TEXT fire on open warnings panel and score as P2', () => {
    const s3 = runJson.stories.find((s) => s.id === 'S3');
    assert.ok(s3.checks.some((c) => c.id === 'CX-EMOJI-OVERUSE' && c.severity === 'P2'), JSON.stringify(s3.checks));
    assert.ok(s3.checks.some((c) => c.id === 'TYP-WALL-OF-TEXT' && c.severity === 'P2'), JSON.stringify(s3.checks));
    assert.ok(diag.defects.some((d) => d.id === 'CX-EMOJI-OVERUSE' && d.severity === 'P2'));
    assert.ok(diag.defects.some((d) => d.id === 'TYP-WALL-OF-TEXT' && d.severity === 'P2'));
    assert.ok(diag.defects.some((d) => d.id === 'IA-TOGGLE-CLOSE' && d.severity === 'P2'));
  });

  test('MAP-MARKER-QUALITY flags un-anchored / low-contrast / overflowing marker and ignores good marker with aria-hidden ripple', () => {
    const mq = r.report.viewports.desktop.defects.find((d) => d.id === 'MAP-MARKER-QUALITY');
    assert.ok(mq, 'MAP-MARKER-QUALITY should fire on #bad-marker');
    assert.equal(mq.severity, 'P2');
    assert.deepEqual(mq.samples.map((s) => s.selector), ['div#bad-marker.maplibregl-marker']);
    assert.ok(diag.defects.some((d) => d.id === 'MAP-MARKER-QUALITY' && d.severity === 'P2'));
  });
});
