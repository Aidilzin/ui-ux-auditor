/**
 * Mobile UI/UX Auditing Tiers 1, 2, and 3:
 *   - Unit tests: page-checks helpers, diagnosis schema/validation, waivers, smoke-spec touch actions,
 *     mobile-runtime profiles/flags/WebKit fallback, mocked Android adb/CDP lifecycle, diagnosis.schema.json.
 *   - Integration tests (real Playwright Chromium): true touch contexts + DPR + scale:'css', all 6 Tier 2 MOB-*
 *     checks on mobile-regressions.html, ZERO MOB-* false positives on mobile-clean.html and desktop,
 *     touch smoke-spec --run (tap, longPress, swipe) on mobile-touch.html, missing-WebKit graceful degradation,
 *     score-evidence.mjs diagnosis output.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { SCRIPTS, SKILL, minimalDiagnosis, readJson, run, serveFixtures, startSession, tmpProject, writeJson } from './helpers.mjs';

const imp = (rel) => import(pathToFileURL(path.join(SCRIPTS, rel)).href);
const checks = await imp('lib/page-checks.mjs');
const diagnosis = await imp('lib/diagnosis.mjs');
const waiversLib = await imp('lib/waivers.mjs');
const smoke = await imp('smoke-spec.mjs');
const mobileRt = await imp('lib/mobile-runtime.mjs');
const android = await imp('lib/android-bridge.mjs');
const png = await imp('lib/png.mjs');
const sessionLib = await imp('lib/session.mjs');
const probeMod = await imp('probe-matrix.mjs');
const triageMod = await imp('visual-triage.mjs');
const { diff: blazeDiff } = createRequire(path.join(SKILL, 'package.json'))('@blazediff/core');

// ---------------------------------------------------------------------------
// Unit tests: Tier 2 page-checks pure helpers
// ---------------------------------------------------------------------------
describe('page-checks mobile helpers & guards', () => {
  test('MOBILE_CHECKS / MOBILE_REST_CHECKS / MOBILE_DYNAMIC_CHECKS / FAULT_CHECKS exports', () => {
    assert.deepEqual(checks.MOBILE_CHECKS, [
      'MOB-INPUT',
      'MOB-VIEWPORT-HEIGHT',
      'MOB-KEYBOARD-OCCLUDE',
      'MOB-KEYBOARD-COLLAPSE',
      'MOB-KEYBOARD-MEDIA',
      'MOB-HOVERONLY',
      'MOB-TOUCH-ACTION',
      'MOB-VIEWPORT-ZOOM',
    ]);
    assert.ok(checks.MOBILE_REST_CHECKS.includes('MOB-INPUT'));
    assert.ok(checks.MOBILE_REST_CHECKS.includes('MOB-VIEWPORT-ZOOM'));
    assert.ok(checks.MOBILE_REST_CHECKS.includes('MOB-KEYBOARD-MEDIA'));
    assert.ok(checks.MOBILE_DYNAMIC_CHECKS.includes('MOB-VIEWPORT-HEIGHT'));
    assert.ok(checks.MOBILE_DYNAMIC_CHECKS.includes('MOB-KEYBOARD-OCCLUDE'));
    assert.ok(checks.MOBILE_DYNAMIC_CHECKS.includes('MOB-KEYBOARD-COLLAPSE'));
    assert.deepEqual(checks.FAULT_CHECKS, ['ERR-RAW-LEAK', 'ERR-STUCK-LOADING', 'ERR-NO-RECOVERY']);
  });

  test('Phase 2 helpers: collapse, keyboard media, overscroll CSS fallback, spacing exemption', () => {
    assert.equal(checks.detectOverlayCollapse(350, 120).collapsed, true);
    assert.equal(checks.detectOverlayCollapse(350, 300).collapsed, false);

    const risky = checks.analyzeKeyboardMediaRule('(max-height: 480px)', '#sheet', 'width: 120px;');
    assert.equal(risky.risky, true);
    assert.ok(risky.props.includes('width'));
    assert.equal(checks.analyzeKeyboardMediaRule('(max-height: 480px) and (min-width: 520px)', '#sheet', 'width: 320px;').risky, false);
    assert.equal(checks.analyzeKeyboardMediaRule('(max-height: 480px)', '#sheet', 'padding: 8px;').risky, false);

    assert.deepEqual(checks.parseDeclaredOverscroll('overscroll-behavior: contain'), { x: 'contain', y: 'contain' });
    assert.deepEqual(checks.parseDeclaredOverscroll('overscroll-behavior: contain none;'), { x: 'contain', y: 'none' });
    assert.deepEqual(checks.parseDeclaredOverscroll('overscroll-behavior-y: contain;'), { x: null, y: 'contain' });
    assert.deepEqual(checks.parseDeclaredOverscroll('overflow-y: auto;'), { x: null, y: null });

    assert.equal(checks.shouldExemptSpacingPair(true, false, false, true), true);
    assert.equal(checks.shouldExemptSpacingPair(false, true, false, true), false);
    assert.equal(probeMod.isMapMarkerPair(true, false, false, true), true);
    assert.equal(probeMod.isMapMarkerPair(true, false, true, false), true);
    assert.equal(probeMod.isMapMarkerPair(false, true, false, true), false);
  });

  test('fractional DPR coordinate normalization (2.625, 2.75, 3.5) and visual-triage scaling', async () => {
    for (const [cssW, cssH, dpr] of [[390, 844, 2.625], [393, 851, 2.75], [412, 915, 3.5]]) {
      const physW = Math.round(cssW * dpr);
      const physH = Math.round(cssH * dpr);
      const bs = probeMod.computeBoundScale(physW, cssW, dpr);
      assert.ok(Math.abs(bs - dpr) < 0.01, `computeBoundScale(${physW}, ${cssW}, ${dpr}) = ${bs}`);
      const { sx, sy } = triageMod.coordScale(physW, physH, { cssWidth: cssW, cssHeight: cssH });
      assert.ok(Math.abs(sx - dpr) < 0.01 && Math.abs(sy - dpr) < 0.01, `${sx}, ${sy}`);
      const scaled = triageMod.scaleBox({ x: 10, y: 20, width: 100, height: 40 }, sx, sy);
      assert.ok(Math.abs(scaled.x - Math.round(10 * dpr)) <= 1);
      assert.ok(Math.abs(scaled.width - Math.round(100 * dpr)) <= 1);
    }

    // End-to-end visual-triage with physical-pixel PNG (2.75x) vs CSS-pixel boxes.json & masks.
    const root = await tmpProject();
    const beforeDir = path.join(root, 'baseline');
    const afterDir = path.join(root, 'latest');
    await fs.mkdir(beforeDir, { recursive: true });
    await fs.mkdir(afterDir, { recursive: true });
    const W = 550, H = 550; // 200x200 CSS px at 2.75 DPR
    const makeImg = (draw) => {
      const data = new Uint8Array(W * H * 4);
      for (let i = 0; i < W * H; i++) data.set([255, 255, 255, 255], i * 4);
      if (draw) draw(data);
      return png.encodePng({ width: W, height: H, data });
    };
    const fillRect = (d, x0, y0, w, h, rgb) => {
      for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) d.set([...rgb, 255], (y * W + x) * 4);
    };
    await fs.writeFile(path.join(beforeDir, 'mobile.png'), makeImg());
    await fs.writeFile(path.join(afterDir, 'mobile.png'), makeImg((d) => {
      // Masked edit inside CSS [10..50, 10..50] -> PNG [28..138, 28..138]
      fillRect(d, 40, 40, 40, 40, [0, 0, 0]);
      // Real edit inside CSS [100..140, 100..140] -> PNG [275..385, 275..385]
      fillRect(d, 290, 290, 60, 60, [220, 38, 38]);
    }));
    await writeJson(path.join(afterDir, 'boxes.json'), {
      mobile: {
        cssWidth: 200,
        cssHeight: 200,
        deviceScaleFactor: 2.75,
        masks: [{ x: 10, y: 10, width: 40, height: 40 }],
        boxes: [{ selector: 'button#target', x: 100, y: 100, width: 40, height: 40 }],
      },
    });
    const results = await triageMod.triage({ beforeDir, afterDir, diff: blazeDiff });
    const mob = results.find((x) => x.file === 'mobile.png');
    assert.equal(mob.status, 'CHANGED');
    assert.equal(mob.regions.length, 1, 'masked CSS region scaled to PNG px must be excluded');
    assert.deepEqual(mob.regions[0].selectors, ['button#target']);
  });

  test('detectVolatileBadgeName flags live badge counts and ignores years/plain labels', () => {
    assert.equal(probeMod.detectVolatileBadgeName('Alerts (10)').volatile, true);
    assert.equal(probeMod.detectVolatileBadgeName('Alerts (10)').baseName, 'Alerts');
    assert.equal(probeMod.detectVolatileBadgeName('3 unread').volatile, true);
    assert.equal(probeMod.detectVolatileBadgeName('Inbox [4]').volatile, true);
    assert.equal(probeMod.detectVolatileBadgeName('Messages • 12').volatile, true);
    assert.equal(probeMod.detectVolatileBadgeName('Year 2026').volatile, false);
    assert.equal(probeMod.detectVolatileBadgeName('Settings').volatile, false);
  });

  test('parseViewportMeta flags user-scalable=no/0/false and maximum-scale < 2', () => {
    assert.equal(checks.parseViewportMeta('width=device-width, initial-scale=1').zoomLocked, false);
    assert.equal(checks.parseViewportMeta('width=device-width, initial-scale=1, viewport-fit=cover').zoomLocked, false);
    assert.equal(checks.parseViewportMeta('width=device-width, initial-scale=1, maximum-scale=5').zoomLocked, false);
    assert.equal(checks.parseViewportMeta('width=device-width, initial-scale=1, maximum-scale=2').zoomLocked, false);
    assert.equal(checks.parseViewportMeta('').zoomLocked, false);

    const noScale = checks.parseViewportMeta('width=device-width, initial-scale=1, user-scalable=no, maximum-scale=1');
    assert.equal(noScale.zoomLocked, true);
    assert.equal(noScale.hasUserScalableNo, true);
    assert.equal(noScale.maxScale, 1);
    assert.equal(noScale.issues.length, 2);

    assert.equal(checks.parseViewportMeta('user-scalable=0').zoomLocked, true);
    assert.equal(checks.parseViewportMeta('user-scalable=false').zoomLocked, true);
    assert.equal(checks.parseViewportMeta('maximum-scale=1.5').zoomLocked, true);
  });

  test('hasModernViewportUnit & usesFullViewportVh', () => {
    assert.equal(checks.usesFullViewportVh('height: 100vh'), true);
    assert.equal(checks.usesFullViewportVh('min-height: 100vh; display: flex'), true);
    assert.equal(checks.usesFullViewportVh('height: 50vh'), false);
    assert.equal(checks.hasModernViewportUnit('min-height: 100dvh'), true);
    assert.equal(checks.hasModernViewportUnit('min-height: 100svh'), true);
    assert.equal(checks.hasModernViewportUnit('height: -webkit-fill-available'), true);
    assert.equal(checks.hasModernViewportUnit('padding-bottom: env(safe-area-inset-bottom)'), true);
    assert.equal(checks.hasModernViewportUnit('height: 100vh'), false);
  });

  test('isTextEntryInput includes text controls and excludes non-text inputs', () => {
    for (const [tag, type] of [['INPUT', 'text'], ['INPUT', 'email'], ['INPUT', 'search'], ['INPUT', ''], ['TEXTAREA', ''], ['SELECT', '']]) {
      assert.equal(checks.isTextEntryInput(tag, type, false), true, `${tag}:${type}`);
    }
    assert.equal(checks.isTextEntryInput('DIV', '', true), true);
    for (const type of ['hidden', 'checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'image', 'file', 'color']) {
      assert.equal(checks.isTextEntryInput('INPUT', type, false), false, type);
    }
    assert.equal(checks.isTextEntryInput('BUTTON', 'button', false), false);
  });

  test('hasTouchActionGuard validates hscroll, canvas/map, and drawer', () => {
    assert.ok(checks.hasTouchActionGuard('hscroll', 'auto', 'auto', 'auto').length >= 1);
    assert.deepEqual(checks.hasTouchActionGuard('hscroll', 'pan-x', 'contain', 'auto'), []);
    assert.ok(checks.hasTouchActionGuard('canvas', 'auto').length >= 1);
    assert.deepEqual(checks.hasTouchActionGuard('canvas', 'none'), []);
    assert.deepEqual(checks.hasTouchActionGuard('map', 'manipulation'), []);
    assert.ok(checks.hasTouchActionGuard('drawer', 'auto', 'auto', 'auto').length >= 1);
    assert.deepEqual(checks.hasTouchActionGuard('drawer', 'auto', 'auto', 'contain'), []);
  });

  test('mobile helpers serialize cleanly into bare vm context', () => {
    const h = vm.runInNewContext(`(${checks.helpersSource()})`, {});
    assert.equal(h.parseViewportMeta('user-scalable=no').zoomLocked, true);
    assert.equal(h.usesFullViewportVh('height: 100vh'), true);
    assert.equal(h.hasModernViewportUnit('height: 100dvh'), true);
    assert.equal(h.isTextEntryInput('INPUT', 'text', false), true);
    assert.ok(h.hasTouchActionGuard('canvas', 'auto').length > 0);
    assert.doesNotThrow(() => new vm.Script(checks.pageScript({ mode: 'checks', checks: checks.MOBILE_CHECKS, isMobile: true, hasTouch: true })));
  });
});

// ---------------------------------------------------------------------------
// Unit tests: diagnosis.mjs & diagnosis.schema.json
// ---------------------------------------------------------------------------
describe('diagnosis validation & diagnosis.schema.json', () => {
  test('exports ENGINES, MOBILE_ENGINES, MOBILE_CHECK_IDS consistent with session.mjs', () => {
    assert.deepEqual(diagnosis.ENGINES, ['chromium', 'webkit', 'android-cdp']);
    assert.deepEqual(diagnosis.MOBILE_ENGINES, ['chromium', 'webkit', 'both']);
    assert.deepEqual(sessionLib.MOBILE_ENGINES, ['chromium', 'webkit', 'both']);
    for (const id of checks.MOBILE_CHECKS) assert.ok(diagnosis.MOBILE_CHECK_IDS.includes(id), id);
  });

  test('validateDiagnosisShape accepts legacy diagnoses without new mobile fields', () => {
    const legacy = minimalDiagnosis([
      { id: 'LAY-OVERFLOW', severity: 'P0', location: 'document', status: 'OPEN', source: 'probe' },
    ]);
    assert.deepEqual(diagnosis.validateDiagnosisShape(legacy), []);
  });

  test('validateDiagnosisShape accepts new optional mobile fields and rejects invalid values', () => {
    const good = {
      ...minimalDiagnosis([
        { id: 'MOB-INPUT', severity: 'P1', location: 'input#msg', status: 'OPEN', source: 'probe', domain: 'MOBILE', engine: 'webkit' },
      ]),
      mobileEngine: 'both',
      engines: ['chromium', 'webkit'],
      viewportContexts: {
        desktop: { engine: 'chromium', isMobile: false, hasTouch: false, deviceScaleFactor: 1, width: 1440, height: 900, userAgent: 'Mozilla/5.0' },
        'mobile-webkit': { engine: 'webkit', isMobile: true, hasTouch: true, deviceScaleFactor: 3, width: 390, height: 844, userAgent: mobileRt.MOBILE_UA.iphone },
      },
    };
    assert.deepEqual(diagnosis.validateDiagnosisShape(good), []);

    const bad = {
      ...good,
      mobileEngine: 'firefox',
      engines: ['chromium', 'safari'],
      viewportContexts: { mobile: { engine: 'edge', isMobile: 'yes', deviceScaleFactor: 0, width: 0 } },
      defects: [{ id: 'MOB-INPUT', severity: 'P1', location: 'x', status: 'OPEN', source: 'probe', engine: 'bogus' }],
    };
    const errs = diagnosis.validateDiagnosisShape(bad);
    assert.ok(errs.some((e) => /mobileEngine/.test(e)), errs.join('; '));
    assert.ok(errs.some((e) => /engines\[1\]/.test(e)), errs.join('; '));
    assert.ok(errs.some((e) => /viewportContexts\.mobile\.engine/.test(e)), errs.join('; '));
    assert.ok(errs.some((e) => /viewportContexts\.mobile\.isMobile/.test(e)), errs.join('; '));
    assert.ok(errs.some((e) => /viewportContexts\.mobile\.deviceScaleFactor/.test(e)), errs.join('; '));
    assert.ok(errs.some((e) => /viewportContexts\.mobile\.width/.test(e)), errs.join('; '));
    assert.ok(errs.some((e) => /defects\[0\]\.engine/.test(e)), errs.join('; '));
  });

  test('assets/diagnosis.schema.json is valid JSON covering all new optional fields and mobile IDs', async () => {
    const schema = await readJson(path.join(SKILL, 'assets', 'diagnosis.schema.json'));
    assert.equal(schema.type, 'object');
    for (const req of ['generatedAt', 'inputs', 'baselineScore', 'unifiedScore', 'counts', 'defects']) {
      assert.ok(schema.required.includes(req), `required field ${req}`);
    }
    assert.deepEqual(schema.properties.mobileEngine.enum, ['chromium', 'webkit', 'both', 'android-cdp']);
    assert.deepEqual(schema.properties.engines.items.enum, ['chromium', 'webkit', 'android-cdp']);
    assert.ok(schema.properties.viewportContexts.additionalProperties.properties.isMobile);
    assert.ok(schema.properties.viewportContexts.additionalProperties.properties.hasTouch);
    assert.ok(schema.properties.viewportContexts.additionalProperties.properties.deviceScaleFactor);
    assert.deepEqual(schema.properties.defects.items.properties.engine.enum, ['chromium', 'webkit', 'android-cdp']);
    for (const id of diagnosis.MOBILE_CHECK_IDS) {
      assert.ok(schema.properties.defects.items.properties.id.description.includes(id), `schema documents ${id}`);
    }
    for (const id of diagnosis.FAULT_CHECK_IDS) {
      assert.ok(schema.properties.defects.items.properties.id.description.includes(id), `schema documents ${id}`);
    }
    assert.ok(schema.properties.secureContext);
    assert.ok(schema.properties.faults);
    assert.ok(schema.properties.defects.items.properties.domain.description.includes('MOBILE'));
    assert.ok(schema.properties.defects.items.properties.domain.description.includes('STATES'));
  });

  test('validateDiagnosisShape accepts optional secureContext & faults and rejects invalid shapes', () => {
    const ok = {
      ...minimalDiagnosis([]),
      secureContext: { origin: 'http://127.0.0.1:5173', isSecureContext: true, hasGeolocation: true, hasClipboard: true, manifestHref: null, manifestOk: false },
      faults: [{ id: 'offline', label: 'Offline', network: 'offline', count: 0 }],
    };
    assert.deepEqual(diagnosis.validateDiagnosisShape(ok), []);
    const bad = { ...minimalDiagnosis([]), secureContext: { isSecureContext: 'yes', manifestOk: 1 }, faults: 'nope' };
    const errs = diagnosis.validateDiagnosisShape(bad);
    assert.ok(errs.some((e) => /secureContext\.isSecureContext/.test(e)));
    assert.ok(errs.some((e) => /secureContext\.manifestOk/.test(e)));
    assert.ok(errs.some((e) => /faults/.test(e)));
  });
});

// ---------------------------------------------------------------------------
// Unit tests: waivers.mjs for MOB-* findings
// ---------------------------------------------------------------------------
describe('waivers.mjs mobile checks', () => {
  test('waives non-P0 MOB-* findings, supports engine/viewport scoping, refuses P0', async () => {
    const dir = await tmpProject();
    await writeJson(path.join(dir, '.audit-ignore.json'), {
      waivers: [
        { id: 'MOB-TOUCH-ACTION', viewport: 'mobile', reason: 'Custom map gesture layer' },
        { id: 'MOB-HOVERONLY', engine: 'webkit', reason: 'Known WebKit-only quirk' },
        { id: 'MOB-INPUT', reason: 'Attempt to waive P0' },
      ],
    });
    const { waivers, invalid } = await waiversLib.loadWaivers(dir);
    assert.deepEqual(invalid, []);
    assert.ok(waiversLib.findWaiver(waivers, { id: 'MOB-TOUCH-ACTION', severity: 'P2', viewports: ['mobile'] }));
    assert.equal(waiversLib.findWaiver(waivers, { id: 'MOB-TOUCH-ACTION', severity: 'P2', viewports: ['desktop'] }), null);
    assert.ok(waiversLib.findWaiver(waivers, { id: 'MOB-HOVERONLY', severity: 'P2', engine: 'webkit' }));
    assert.equal(waiversLib.findWaiver(waivers, { id: 'MOB-HOVERONLY', severity: 'P2', engine: 'chromium' }), null);
    assert.equal(waiversLib.findWaiver(waivers, { id: 'MOB-INPUT', severity: 'P0', viewports: ['mobile'] }), null);
  });
});

// ---------------------------------------------------------------------------
// Unit tests: mobile-runtime.mjs & smoke-spec.mjs touch actions
// ---------------------------------------------------------------------------
describe('mobile-runtime & smoke-spec touch actions', () => {
  test('DEVICE_PROFILES keep desktop/tablet non-mobile and make mobile viewports true touch contexts', () => {
    assert.equal(mobileRt.DEVICE_PROFILES.desktop.isMobile, false);
    assert.equal(mobileRt.DEVICE_PROFILES.desktop.hasTouch, false);
    assert.equal(mobileRt.DEVICE_PROFILES.tablet.isMobile, false);
    assert.equal(mobileRt.DEVICE_PROFILES.tablet.hasTouch, false);
    for (const vp of ['mobile', 'reflow320', 'landscape', 'mobile-webkit']) {
      const p = mobileRt.DEVICE_PROFILES[vp];
      assert.equal(p.isMobile, true, vp);
      assert.equal(p.hasTouch, true, vp);
      assert.ok(p.deviceScaleFactor >= 2, vp);
      assert.ok(p.userAgent.includes('Mobile'), vp);
    }
    const opts = mobileRt.contextOptions(mobileRt.profileFor('mobile-webkit', 'webkit'));
    assert.equal(opts.isMobile, true);
    assert.equal(opts.hasTouch, true);
    assert.equal(opts.deviceScaleFactor, 3);
    assert.match(opts.userAgent, /iPhone/);
  });

  test('parseMobileFlags, resolveMobileOptions, planViewports, webkitStatus', async () => {
    const d = mobileRt.parseMobileFlags([]);
    assert.equal(d.mobileEngine, 'chromium');
    assert.equal(d.android, false);
    assert.equal(d.cdp, null);

    const bad = mobileRt.parseMobileFlags(['--mobile-engine', 'gecko']);
    assert.match(bad.error, /--mobile-engine must be one of/);
    assert.match(mobileRt.parseMobileFlags(['--cdp']).error, /--cdp needs a URL/);
    assert.match(mobileRt.parseMobileFlags(['--serial']).error, /--serial needs a device id/);

    const ser = mobileRt.parseMobileFlags(['--serial', 'emulator-5554']);
    assert.equal(ser.android, true);
    assert.equal(ser.serial, 'emulator-5554');

    const resolved = mobileRt.resolveMobileOptions(d, { mobileEngine: 'both', android: false, cdp: 'http://127.0.0.1:9222' });
    assert.equal(resolved.mobileEngine, 'both');
    assert.equal(resolved.device, true);

    const planBoth = mobileRt.planViewports({ mobileEngine: 'both', webkit: true });
    assert.equal(planBoth.at(-1).name, 'mobile-webkit');
    assert.equal(planBoth.at(-1).engine, 'webkit');

    const planMissing = mobileRt.planViewports({ mobileEngine: 'both', webkit: false });
    assert.equal(planMissing.some((p) => p.name === 'mobile-webkit'), false);

    const ws = await mobileRt.webkitStatus({ webkit: { executablePath: () => '/nonexistent/webkit' } }, { existsSync: () => false });
    assert.equal(ws.installed, false);
    const wsForced = await mobileRt.webkitStatus({ webkit: { executablePath: () => __filenameLike() } }, { env: { UI_AUDIT_FORCE_NO_WEBKIT: '1' }, existsSync: () => true });
    assert.equal(wsForced.installed, false);
  });

  test('swipePlan & mergeDefects pure helpers', () => {
    const box = { x: 10, y: 20, width: 200, height: 100 };
    const left = mobileRt.swipePlan(box, 'left');
    assert.ok(left.from.x > left.to.x);
    const down = mobileRt.swipePlan(box, 'down', 40);
    assert.equal(down.to.y - down.from.y, 40);
    assert.throws(() => mobileRt.swipePlan(box, 'diagonal'), /direction must be/);

    const merged = mobileRt.mergeDefects([
      { id: 'MOB-KEYBOARD-OCCLUDE', severity: 'P1', count: 1, samples: [{ selector: 'input#a' }], detail: 'a' },
      { id: 'MOB-KEYBOARD-OCCLUDE', severity: 'P1', count: 1, samples: [{ selector: 'input#b' }], detail: 'b' },
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].count, 2);
    assert.deepEqual(merged[0].samples.map((s) => s.selector), ['input#a', 'input#b']);
  });

  test('smoke-spec ACTIONS, validateStories, stepCode, specSource for tap/longPress/swipe', () => {
    for (const a of ['tap', 'longPress', 'swipe']) assert.ok(smoke.ACTIONS.includes(a), a);

    const ok = smoke.validateStories({
      stories: [{
        id: 'M1',
        viewport: 'mobile',
        steps: [
          { goto: '/mobile-touch.html' },
          { tap: { css: '#tapme' } },
          { longPress: { css: '#hold' }, durationMs: 500 },
          { swipe: 'left' },
          { swipe: { direction: 'right', target: { css: '#swipe' }, distance: 120, steps: 6 } },
        ],
      }],
    }, null);
    assert.deepEqual(ok.errors, []);

    const bad = smoke.validateStories({
      stories: [{
        id: 'M2',
        steps: [
          { tap: 'nope' },
          { longPress: { css: '#hold' }, durationMs: -10 },
          { swipe: 'sideways' },
          { swipe: { direction: 'up', target: 'bad', distance: 0, steps: 0 } },
        ],
      }],
    }, null);
    assert.ok(bad.errors.length >= 4, bad.errors.join('\n'));

    assert.equal(smoke.stepCode({ tap: { css: '#tapme' } }, 1, { touch: true })[0], 'await (await safe(page.locator("#tapme"))).tap();');
    assert.equal(smoke.stepCode({ tap: { css: '#tapme' } }, 1, { touch: false })[0], 'await (await safe(page.locator("#tapme"))).click();');
    assert.equal(smoke.stepCode({ longPress: { css: '#hold' }, durationMs: 550 }, 2)[0], 'await touchHold(page, await safe(page.locator("#hold")), 550);');
    assert.match(smoke.stepCode({ swipe: { direction: 'right', target: { css: '#swipe' }, distance: 120, steps: 6 } }, 3)[0], /touchSwipe\(page, \{ locator: await safe\(page\.locator\("#swipe"\)\), direction: "right", distance: 120, steps: 6 \}\)/);

    const src = smoke.specSource(
      {
        stories: [{
          id: 'M1',
          viewport: 'mobile',
          steps: [
            { tap: { css: '#tapme' } },
            { longPress: { css: '#hold' } },
            { swipe: 'left' },
          ],
        }],
      },
      { baseUrl: 'http://127.0.0.1:1/', coverage: { covered: 0, total: 0, excluded: 0 }, excluded: [] },
    );
    assert.match(src, /function touchHold/);
    assert.match(src, /function touchSwipe/);
    assert.match(src, /function swipePlan/);
    assert.match(src, /\.tap\(\);/);
  });
});

function __filenameLike() { return '/tmp/fake-webkit'; }

// ---------------------------------------------------------------------------
// Unit tests: mocked Android adb / CDP lifecycle (no physical phone needed)
// ---------------------------------------------------------------------------
describe('android-bridge mocked adb/CDP lifecycle', () => {
  function mockProc() { return Object.assign(new EventEmitter(), { exit() {} }); }
  function mockFetch(ok = true) {
    const calls = [];
    const fn = async (url) => {
      calls.push(url);
      if (!ok) throw new Error('ECONNREFUSED');
      return { ok: true, status: 200, async json() { return { Browser: 'Chrome/131.0', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/abc' }; } };
    };
    return { fn, calls };
  }
  function mockChromium() {
    const state = { connectUrls: [], browserClosed: 0, pagesCreated: 0, pagesClosed: 0, ctxClosed: 0 };
    const chromium = {
      async connectOverCDP(url) {
        state.connectUrls.push(url);
        const context = {
          async newPage() {
            state.pagesCreated++;
            const p = new EventEmitter();
            p.close = async () => { state.pagesClosed++; p.emit('close'); };
            return p;
          },
          async close() { state.ctxClosed++; },
        };
        return {
          contexts: () => [context],
          async newContext() { return context; },
          async close() { state.browserClosed++; },
        };
      },
    };
    return { chromium, state };
  }

  test('parseAdbDevices & pickDevice: single, --serial, zero, multiple, unauthorized', () => {
    const one = android.parseAdbDevices('List of devices attached\nemulator-5554\tdevice product:sdk model:Pixel_7 transport_id:1\n');
    assert.equal(one.length, 1);
    assert.equal(android.pickDevice(one).serial, 'emulator-5554');

    const two = android.parseAdbDevices('List of devices attached\nAAA\tdevice\nBBB\tdevice\n');
    assert.throws(() => android.pickDevice(two), (e) => e.code === 'multiple-devices');
    assert.equal(android.pickDevice(two, 'BBB').serial, 'BBB');
    assert.throws(() => android.pickDevice(two, 'ZZZ'), (e) => e.code === 'device-not-found');
    assert.throws(() => android.pickDevice([]), (e) => e.code === 'no-device' && e.guidance.length >= 3);
    assert.throws(() => android.pickDevice([{ serial: 'U1', state: 'unauthorized' }]), (e) => e.code === 'device-unauthorized');
  });

  test('reversePlan enables adb reverse only for loopback URLs', () => {
    assert.deepEqual(android.reversePlan('http://localhost:5173/app').port, 5173);
    assert.equal(android.reversePlan('http://127.0.0.1:8080/').needed, true);
    assert.equal(android.reversePlan('http://localhost/').port, 80);
    assert.equal(android.reversePlan('https://localhost/').port, 443);
    assert.equal(android.reversePlan('https://example.com/').needed, false);
    assert.equal(android.reversePlan('file:///C:/a/index.html').needed, false);
  });

  test('full adb lifecycle for localhost URL: reverse + forward + connectOverCDP + idempotent cleanup', async () => {
    const calls = [];
    const exec = (_bin, args) => {
      calls.push(args.join(' '));
      if (args[0] === 'version') return 'Android Debug Bridge version 1.0.41';
      if (args[0] === 'devices') return 'List of devices attached\nDEV1\tdevice model:Pixel_7\n';
      return '';
    };
    const { fn: fetchImpl, calls: fetchCalls } = mockFetch(true);
    const { chromium, state } = mockChromium();
    const bridge = await android.openDeviceBridge({
      url: 'http://localhost:5173/',
      android: true,
      chromium,
      exec,
      fetchImpl,
      proc: mockProc(),
      verify: { retries: 1, delayMs: 0 },
    });
    assert.equal(bridge.engine, 'android-cdp');
    assert.equal(bridge.mode, 'adb');
    assert.equal(bridge.serial, 'DEV1');
    assert.deepEqual(bridge.reverse, { port: 5173 });
    assert.deepEqual(state.connectUrls, ['http://127.0.0.1:9222']);
    assert.deepEqual(fetchCalls, ['http://127.0.0.1:9222/json/version']);
    assert.ok(calls.includes('-s DEV1 reverse tcp:5173 tcp:5173'), calls.join('\n'));
    assert.ok(calls.includes('-s DEV1 forward tcp:9222 localabstract:chrome_devtools_remote'), calls.join('\n'));

    const p = await bridge.newPage();
    assert.ok(p);
    await bridge.close();
    await bridge.close(); // idempotent
    assert.equal(state.pagesClosed, 1);
    assert.equal(state.browserClosed, 1);
    assert.equal(state.ctxClosed, 0, 'never closes pre-existing device browser context');
    assert.equal(calls.filter((c) => c === '-s DEV1 forward --remove tcp:9222').length, 1);
    assert.equal(calls.filter((c) => c === '-s DEV1 reverse --remove tcp:5173').length, 1);
  });

  test('non-local URL skips adb reverse and still cleans up adb forward on error', async () => {
    const calls = [];
    const exec = (_bin, args) => {
      calls.push(args.join(' '));
      if (args[0] === 'version') return 'adb 1.0.41';
      if (args[0] === 'devices') return 'List of devices attached\nDEV2\tdevice\n';
      return '';
    };
    const { fn: fetchImpl } = mockFetch(true);
    const chromium = { async connectOverCDP() { throw new Error('boom'); } };
    await assert.rejects(
      () => android.openDeviceBridge({
        url: 'https://staging.example.com/',
        android: true,
        chromium,
        exec,
        fetchImpl,
        proc: mockProc(),
        verify: { retries: 1, delayMs: 0 },
      }),
      (err) => err instanceof android.AndroidBridgeError && err.code === 'cdp-connect-failed',
    );
    assert.ok(!calls.some((c) => c.includes(' reverse ')), calls.join('\n'));
    assert.ok(calls.includes('-s DEV2 forward tcp:9222 localabstract:chrome_devtools_remote'));
    assert.ok(calls.includes('-s DEV2 forward --remove tcp:9222'));
  });

  test('missing adb throws actionable AndroidBridgeError', async () => {
    const exec = () => { const e = new Error('spawn adb ENOENT'); e.code = 'ENOENT'; throw e; };
    await assert.rejects(
      () => android.openDeviceBridge({ url: 'http://localhost:5173/', android: true, chromium: mockChromium().chromium, exec, proc: mockProc() }),
      (err) => err instanceof android.AndroidBridgeError && err.code === 'adb-missing' && /platform-tools/i.test(android.formatBridgeError(err)),
    );
  });

  test('standalone --cdp skips adb completely', async () => {
    let adbCalled = false;
    const exec = () => { adbCalled = true; throw new Error('should not call adb'); };
    const { fn: fetchImpl } = mockFetch(true);
    const { chromium, state } = mockChromium();
    const bridge = await android.openDeviceBridge({
      url: 'http://localhost:5173/',
      cdp: 'http://127.0.0.1:9333',
      chromium,
      exec,
      fetchImpl,
      proc: mockProc(),
      verify: { retries: 1, delayMs: 0 },
    });
    assert.equal(adbCalled, false);
    assert.equal(bridge.mode, 'cdp');
    assert.equal(bridge.cdpUrl, 'http://127.0.0.1:9333');
    assert.deepEqual(state.connectUrls, ['http://127.0.0.1:9333']);
    await bridge.close();
    assert.equal(adbCalled, false);
  });
});

// ---------------------------------------------------------------------------
// Integration tests: real Playwright Chromium
// ---------------------------------------------------------------------------
const { chromium: pwChromium } = createRequire(path.join(SKILL, 'package.json'))('playwright');
const hasChromium = await fs.access(pwChromium.executablePath()).then(() => true, () => false);

describe('mobile tiers integration (real Chromium)', { skip: !hasChromium && 'Chromium not installed', timeout: 400000 }, () => {
  let srv;
  before(async () => { srv = await serveFixtures(); });
  after(() => srv.server.close());

  async function runAudit(page, { preArgs = [], probeArgs = [], env = {} } = {}) {
    const dir = await tmpProject();
    const url = `${srv.base}/${page}`;
    const pre = await run('preflight.mjs', [url, ...preArgs], { cwd: dir, env });
    assert.equal(pre.code, 0, pre.stderr);
    const probe = await run('probe-matrix.mjs', [url, ...probeArgs], { cwd: dir, env, timeout: 300000 });
    assert.equal(probe.code, 0, probe.stderr);
    const score = await run('score-evidence.mjs', [], { cwd: dir, env });
    assert.equal(score.code, 0, score.stderr);
    return {
      dir,
      url,
      pre,
      probe,
      score,
      report: await readJson(path.join(dir, '.audit', 'artifacts', 'latest', 'probe.json')),
      diag: await readJson(path.join(dir, '.audit', 'diagnosis.json')),
    };
  }

  test('mobile-regressions.html: true touch contexts, scale:css, all 6 Tier 2 MOB-* checks, zero desktop MOB-*, valid diagnosis', async () => {
    const r = await runAudit('mobile-regressions.html', {
      preArgs: ['--mobile-engine', 'both'],
      env: { UI_AUDIT_FORCE_NO_WEBKIT: '1' },
    });

    // preflight persisted mobileEngine & degraded gracefully on missing WebKit without crashing
    const sess = await readJson(path.join(r.dir, '.audit', 'session.json'));
    assert.equal(sess.mobileEngine, 'both');
    assert.equal(r.report.mobileEngine, 'both');
    assert.deepEqual(r.report.engines, ['chromium']);
    assert.match(r.report.toolStatus['mobile-webkit'], /^SKIPPED \(WebKit not installed/);

    // Context metadata: mobile viewports are true touch with DPR > 1 and mobile UA; desktop/tablet stay non-mobile
    for (const vp of ['mobile', 'reflow320', 'landscape']) {
      const ctx = r.report.viewports[vp].context;
      assert.equal(ctx.isMobile, true, vp);
      assert.equal(ctx.hasTouch, true, vp);
      assert.ok(ctx.deviceScaleFactor > 1, vp);
      assert.match(ctx.userAgent, /Mobile/, vp);
    }
    assert.equal(r.report.viewports.desktop.context.isMobile, false);
    assert.equal(r.report.viewports.desktop.context.hasTouch, false);
    assert.equal(r.report.viewports.tablet.context.isMobile, false);

    // Screenshot PNG pixel dimensions match CSS viewport (scale: 'css')
    const mobPng = png.decodePng(await fs.readFile(path.join(r.dir, '.audit', 'artifacts', 'latest', 'mobile.png')));
    assert.equal(mobPng.width, 390);
    assert.equal(mobPng.height, 844);

    // All 6 Tier 2 MOB-* checks applicable to mobile-regressions.html fire on mobile; resting + dynamic MOB-VIEWPORT-HEIGHT both present
    const mobDefs = r.report.viewports.mobile.defects;
    const mobIds = new Set(mobDefs.map((d) => d.id));
    for (const id of ['MOB-INPUT', 'MOB-VIEWPORT-HEIGHT', 'MOB-KEYBOARD-OCCLUDE', 'MOB-HOVERONLY', 'MOB-TOUCH-ACTION', 'MOB-VIEWPORT-ZOOM']) {
      assert.ok(mobIds.has(id), `expected ${id}; got ${[...mobIds].join(', ')}`);
    }
    assert.ok(mobDefs.some((d) => d.id === 'MOB-VIEWPORT-HEIGHT' && d.severity === 'P2' && !d.pass));
    assert.ok(mobDefs.some((d) => d.id === 'MOB-VIEWPORT-HEIGHT' && d.severity === 'P1' && d.pass === 'dynamic-chrome'));
    assert.ok(mobDefs.some((d) => d.id === 'MOB-KEYBOARD-OCCLUDE' && d.severity === 'P1' && d.pass === 'soft-keyboard'));

    // Zero duplicates of MOB-INPUT / MOB-HOVERONLY / MOB-TOUCH-ACTION / MOB-VIEWPORT-ZOOM / MOB-KEYBOARD-OCCLUDE
    for (const id of ['MOB-INPUT', 'MOB-HOVERONLY', 'MOB-TOUCH-ACTION', 'MOB-VIEWPORT-ZOOM', 'MOB-KEYBOARD-OCCLUDE']) {
      assert.equal(mobDefs.filter((d) => d.id === id).length, 1, `duplicate ${id}`);
    }

    // Zero MOB-* defects on desktop
    assert.deepEqual(r.report.viewports.desktop.defects.filter((d) => d.id.startsWith('MOB-')), []);

    // score-evidence output passes validateDiagnosisShape and carries mobile metadata + MOBILE domain
    assert.deepEqual(diagnosis.validateDiagnosisShape(r.diag), []);
    assert.equal(r.diag.mobileEngine, 'both');
    assert.deepEqual(r.diag.engines, ['chromium']);
    assert.ok(r.diag.viewportContexts?.mobile?.hasTouch);
    assert.ok(r.diag.domainScores?.MOBILE !== undefined);
    for (const d of r.diag.defects.filter((x) => x.id.startsWith('MOB-'))) {
      assert.equal(d.domain, 'MOBILE', d.id);
    }
  });

  test('mobile-clean.html: ZERO MOB-* false positives across ALL viewports and passes', async () => {
    const r = await runAudit('mobile-clean.html');
    for (const [vpName, vpData] of Object.entries(r.report.viewports)) {
      const mobHits = (vpData.defects || []).filter((d) => d.id.startsWith('MOB-'));
      assert.deepEqual(mobHits, [], `${vpName} unexpected MOB-*: ${JSON.stringify(mobHits)}`);
    }
    assert.deepEqual(r.diag.defects.filter((d) => d.id.startsWith('MOB-')), []);
  });

  test('smoke-spec.mjs --run executes tap, longPress, and swipe cleanly on mobile-touch.html', async () => {
    const dir = await tmpProject();
    const url = `${srv.base}/mobile-touch.html`;
    const pre = await run('preflight.mjs', [url, '--skip-deps'], { cwd: dir });
    assert.equal(pre.code, 0, pre.stderr);
    await writeJson(path.join(dir, '.audit', 'stories.json'), {
      stories: [{
        id: 'T1',
        title: 'Touch gestures on mobile',
        viewport: 'mobile',
        steps: [
          { goto: '/mobile-touch.html' },
          { expect: { css: '#media' }, text: 'none' },
          { tap: { css: '#tapme' } },
          { expect: { css: '#out' }, text: 'tapped:1' },
          { longPress: { css: '#hold' }, durationMs: 550 },
          { expect: { css: '#out' }, text: 'longpress' },
          { swipe: { direction: 'left', target: { css: '#swipe' }, distance: 120, steps: 6 } },
          { expect: { css: '#out' }, text: 'swipe:left' },
        ],
      }],
    });
    const res = await run('smoke-spec.mjs', ['--run'], { cwd: dir, timeout: 120000 });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.json.run.T1, 'PASS', JSON.stringify(res.json));
  });

  test('preflight rejects invalid --mobile-engine', async () => {
    const dir = await tmpProject();
    const r = await run('preflight.mjs', [`${srv.base}/mobile-clean.html`, '--skip-deps', '--mobile-engine', 'opera'], { cwd: dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--mobile-engine must be one of/);
  });

  test('Phase 2: MOB-KEYBOARD-MEDIA, MOB-KEYBOARD-COLLAPSE, marker spacing exemption, volatile badge, mouseHold, WebKit overscroll, secureContext', async () => {
    const r = await runAudit('mobile-modal-collapse.html');
    const mobDefs = r.report.viewports.mobile.defects;

    // MOB-KEYBOARD-MEDIA flags unguarded max-height rule, ignores guarded min-width twin
    const km = mobDefs.find((d) => d.id === 'MOB-KEYBOARD-MEDIA');
    assert.ok(km && km.severity === 'P2', JSON.stringify(mobDefs));
    assert.equal(km.count, 1, JSON.stringify(km.samples));

    // ERG-SPACING exempts .maplibregl-marker vs top chrome, flags #hud-a <-> #hud-b
    const sp = mobDefs.find((d) => d.id === 'ERG-SPACING');
    assert.ok(sp, 'expected chrome-to-chrome ERG-SPACING');
    assert.ok(sp.samples.some((s) => s.selector.includes('#hud-a') && s.selector.includes('#hud-b')), JSON.stringify(sp.samples));
    assert.ok(!sp.samples.some((s) => s.selector.includes('#pin-1')), JSON.stringify(sp.samples));

    // Volatile badge count annotated in inventory.json
    const inv = await readJson(path.join(r.dir, '.audit', 'artifacts', 'latest', 'inventory.json'));
    const reps = inv.viewports.mobile.classes.flatMap((c) => c.representatives);
    const alerts = reps.find((m) => /Alerts \(10\)/.test(m.name));
    assert.ok(alerts?.volatileName?.baseName === 'Alerts', JSON.stringify(reps));

    // smoke-spec validateStories warns on exact: true with volatile badge name
    const v = smoke.validateStories({
      stories: [{ id: 'V1', steps: [{ click: { role: 'button', name: 'Alerts (10)', exact: true } }] }],
    }, null);
    assert.ok(v.warnings.some((w) => /volatile|badge|Alerts/i.test(w)), v.warnings.join('\n'));

    // smoke-spec --run: capture keyboard:true catches MOB-KEYBOARD-COLLAPSE (>30% width collapse) + desktop mouseHold negative check passes
    await writeJson(path.join(r.dir, '.audit', 'stories.json'), {
      stories: [
        {
          id: 'K1',
          title: 'Sheet collapses under soft keyboard',
          viewport: 'mobile',
          steps: [
            { goto: '/mobile-modal-collapse.html' },
            { click: { css: '#open-sheet' } },
            { capture: 'sheet-open', keyboard: true },
          ],
        },
        {
          id: 'D1',
          title: 'Desktop mouseHold does not open touch-only menu',
          viewport: 'desktop',
          steps: [
            { goto: '/mobile-modal-collapse.html' },
            { mouseHold: { css: '#hold-target' }, durationMs: 450, expectAbsent: { css: '#touch-menu' } },
          ],
        },
      ],
    });
    const sm = await run('smoke-spec.mjs', ['--run'], { cwd: r.dir, timeout: 120000 });
    assert.equal(sm.code, 0, sm.stderr);
    const sr = await readJson(path.join(r.dir, '.audit', 'artifacts', 'latest', 'stories-run.json'));
    const k1 = sr.stories.find((s) => s.id === 'K1');
    assert.ok(k1.checks.some((c) => c.id === 'MOB-KEYBOARD-COLLAPSE' && c.severity === 'P1'), JSON.stringify(k1.checks));
    assert.equal(sr.stories.find((s) => s.id === 'D1').status, 'PASS', JSON.stringify(sr.stories.find((s) => s.id === 'D1')));

    // WebKit overscroll-behavior declared-CSS fallback + collectSecureContext
    const browser = await pwChromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
      await page.setContent(`<!doctype html><html><head><style>
        #drawer { position: fixed; inset: 0; overflow-y: auto; overscroll-behavior: contain; }
        .tall { height: 1200px; }
      </style></head><body><div id="drawer" role="dialog" aria-modal="true"><div class="tall">Items</div></div></body></html>`);
      // Simulate WebKit reporting computed overscrollBehaviorY='auto' while CSS declares contain
      await page.evaluate(() => {
        const orig = window.getComputedStyle.bind(window);
        window.getComputedStyle = (el, p) => {
          const cs = orig(el, p);
          if (el?.id === 'drawer') {
            return new Proxy(cs, {
              get(t, k) {
                if (k === 'overscrollBehaviorX' || k === 'overscrollBehaviorY') return 'auto';
                const v = t[k];
                return typeof v === 'function' ? v.bind(t) : v;
              },
            });
          }
          return cs;
        };
      });
      const wkRes = await checks.runPageChecks(page, { checks: ['MOB-TOUCH-ACTION'], isMobile: true, hasTouch: true, engine: 'webkit' });
      assert.deepEqual(wkRes.defects.filter((d) => d.id === 'MOB-TOUCH-ACTION'), []);

      const sc = await mobileRt.collectSecureContext(page);
      assert.equal(typeof sc.isSecureContext, 'boolean');
      assert.equal(typeof sc.hasGeolocation, 'boolean');
      assert.equal(typeof sc.hasClipboard, 'boolean');
      assert.equal(sc.manifestHref, null);
      assert.equal(sc.manifestOk, false);
    } finally {
      await browser.close();
    }
  });
});
