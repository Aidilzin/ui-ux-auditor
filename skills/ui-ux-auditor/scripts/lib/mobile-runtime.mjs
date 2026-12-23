/**
 * Shared mobile runtime for probe-matrix.mjs, smoke-spec.mjs and preflight.mjs.
 *
 * - Device profiles (Tier 1): real Playwright mobile contexts (isMobile + hasTouch + realistic DPR + mobile UA) for
 *   mobile / reflow320 / landscape, an iPhone Safari profile for WebKit (`mobile-webkit`), and desktop / tablet kept
 *   non-mobile (unchanged behaviour).
 * - CLI flags shared by the three scripts: --mobile-engine <chromium|webkit|both>, --android, --cdp <url>, --serial <id>.
 * - WebKit detection + graceful degradation (never crashes when the WebKit binary is missing).
 * - Touch gestures: tapOrClick, touchHold (long press), touchSwipe. touchHold / touchSwipe / swipePlan are
 *   SELF-CONTAINED (they only use their arguments, page APIs and each other by name) so smoke-spec.mjs can
 *   stringify them into the emitted Playwright spec: --run and the emitted spec dispatch the same gestures.
 * - Tier 2 passes: dynamic browser-chrome shrink + soft-keyboard crush (resize → checks → restore, no navigation).
 */
import fs from 'node:fs';
import { MOBILE_ENGINES } from './session.mjs';

export { MOBILE_ENGINES };

/** Engines a viewport can run on (diagnosis `engine` values). */
export const ENGINES = ['chromium', 'webkit', 'android-cdp'];

export const MOBILE_UA = {
  // Blink engine → Android Chrome UA (honest: sites that sniff UA get the engine they will actually render with).
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  // WebKit engine → iPhone Safari UA.
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
};

/**
 * Viewport/device profiles. desktop + tablet stay non-mobile (no DPR/UA override) so their behaviour is unchanged.
 * `tier2` marks the viewport that gets the dynamic-chrome + soft-keyboard passes.
 */
export const DEVICE_PROFILES = Object.freeze({
  desktop: Object.freeze({ name: 'desktop', width: 1440, height: 900, isMobile: false, hasTouch: false }),
  tablet: Object.freeze({ name: 'tablet', width: 768, height: 1024, isMobile: false, hasTouch: false }),
  mobile: Object.freeze({ name: 'mobile', width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: MOBILE_UA.android, tier2: true }),
  reflow320: Object.freeze({ name: 'reflow320', width: 320, height: 800, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: MOBILE_UA.android }), // WCAG 1.4.10 Reflow
  landscape: Object.freeze({ name: 'landscape', width: 667, height: 375, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: MOBILE_UA.android }), // short landscape
  'mobile-webkit': Object.freeze({ name: 'mobile-webkit', width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: MOBILE_UA.iphone, engine: 'webkit', tier2: true }),
});

/** The 5 probe viewports, in probe order (mobile-webkit is added by planViewports under --mobile-engine both). */
export const PROBE_VIEWPORTS = ['desktop', 'tablet', 'mobile', 'reflow320', 'landscape'];

/** Profile for a viewport on an engine: mobile profiles on WebKit get the iPhone Safari UA. */
export function profileFor(name, engine = 'chromium') {
  const p = DEVICE_PROFILES[name];
  if (!p) throw new Error(`unknown viewport profile ${JSON.stringify(name)}`);
  const out = { ...p, engine: p.engine || engine };
  if (out.isMobile && out.engine === 'webkit') out.userAgent = MOBILE_UA.iphone;
  return out;
}

/** Playwright browser.newContext() options for a profile (only the keys Playwright knows; key order is stable). */
export function contextOptions(profile) {
  const o = { viewport: { width: profile.width, height: profile.height }, isMobile: !!profile.isMobile, hasTouch: !!profile.hasTouch };
  if (profile.deviceScaleFactor) o.deviceScaleFactor = profile.deviceScaleFactor;
  if (profile.userAgent) o.userAgent = profile.userAgent;
  return o;
}

// ---------------------------------------------------------------------------
// CLI flags
// ---------------------------------------------------------------------------
/** Flags that take a value (positional-URL detection must skip their values). */
export const MOBILE_VALUE_FLAGS = ['--mobile-engine', '--cdp', '--serial'];

/**
 * Parse --mobile-engine / --android / --cdp / --serial.
 * @returns {{ mobileEngine: string, android: boolean, cdp: string|null, serial: string|null,
 *   explicit: { mobileEngine: boolean, device: boolean }, error?: string }}
 */
export function parseMobileFlags(argv = []) {
  const out = { mobileEngine: 'chromium', android: argv.includes('--android'), cdp: null, serial: null, explicit: { mobileEngine: false, device: false } };
  const val = (flag) => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    return v === undefined || v.startsWith('--') ? null : v;
  };
  const me = val('--mobile-engine');
  if (me !== undefined) {
    if (!MOBILE_ENGINES.includes(me)) return { ...out, error: `--mobile-engine must be one of ${MOBILE_ENGINES.join(', ')} (got ${JSON.stringify(me ?? '')})` };
    out.mobileEngine = me;
    out.explicit.mobileEngine = true;
  }
  const cdp = val('--cdp');
  if (cdp === null) return { ...out, error: '--cdp needs a URL, e.g. --cdp http://127.0.0.1:9222' };
  if (cdp !== undefined) out.cdp = cdp;
  const serial = val('--serial');
  if (serial === null) return { ...out, error: '--serial needs a device id from `adb devices`' };
  if (serial !== undefined) {
    out.serial = serial;
    out.android = true; // --serial implies the adb bridge
  }
  out.explicit.device = out.android || !!out.cdp;
  return out;
}

/**
 * Effective mobile options: explicit flags win, else the values preflight.mjs persisted in .audit/session.json.
 * @param {ReturnType<typeof parseMobileFlags>} flags
 * @param {object|null} session session.json data
 */
export function resolveMobileOptions(flags, session) {
  const s = session || {};
  const mobileEngine = flags.explicit.mobileEngine ? flags.mobileEngine : (MOBILE_ENGINES.includes(s.mobileEngine) ? s.mobileEngine : 'chromium');
  const dev = flags.explicit.device ? { android: flags.android, cdp: flags.cdp, serial: flags.serial }
    : { android: s.android === true, cdp: typeof s.cdp === 'string' ? s.cdp : null, serial: typeof s.serial === 'string' ? s.serial : null };
  return { mobileEngine, ...dev, device: !!(dev.android || dev.cdp) };
}

// ---------------------------------------------------------------------------
// WebKit detection
// ---------------------------------------------------------------------------
export const WEBKIT_SKIPPED = 'SKIPPED (WebKit not installed; run npx playwright install webkit)';
export const webkitInstallHint = (skillDir) => `cd "${skillDir}" && npx playwright install webkit`;
/** Contrast placeholder for engines without CDP (fresh object each call). */
export const noCdpContrast = (engine = 'webkit') => ({ skipped: `${engine}: no CDP`, wcagFail: 0, apcaFail: 0, checked: 0, pixelCleared: 0, unverified: 0, samples: [] });

/**
 * Is Playwright's WebKit installed? Never throws.
 * UI_AUDIT_FORCE_NO_WEBKIT=1 (test/CI switch) can only make it stricter.
 * @param {object} playwright the `playwright` module (needs .webkit)
 * @returns {Promise<{ installed: boolean, executablePath: string|null, reason?: string }>}
 */
export async function webkitStatus(playwright, { env = process.env, existsSync = fs.existsSync } = {}) {
  if (env.UI_AUDIT_FORCE_NO_WEBKIT === '1') return { installed: false, executablePath: null, reason: 'UI_AUDIT_FORCE_NO_WEBKIT=1' };
  try {
    const exe = playwright?.webkit?.executablePath?.();
    if (!exe) return { installed: false, executablePath: null, reason: 'playwright.webkit unavailable' };
    return existsSync(exe) ? { installed: true, executablePath: exe } : { installed: false, executablePath: exe, reason: `missing ${exe}` };
  } catch (err) {
    return { installed: false, executablePath: null, reason: err.message.split('\n')[0] };
  }
}

/**
 * Which viewports run on which engine.
 * - chromium: the 5 viewports on Chromium.
 * - webkit (+ WebKit installed): desktop/tablet on Chromium, mobile/reflow320/landscape on WebKit (iPhone UA).
 * - both (+ WebKit installed): the 5 on Chromium + `mobile-webkit`.
 * - WebKit missing: same as chromium (caller records toolStatus['mobile-webkit'] = WEBKIT_SKIPPED).
 * - device bridge (--android / --cdp): `mobile` runs on the connected Android Chrome ('android-cdp').
 */
export function planViewports({ mobileEngine = 'chromium', webkit = false, device = false } = {}) {
  const wk = webkit && mobileEngine !== 'chromium';
  const plan = PROBE_VIEWPORTS.map((name) => {
    const mobile = DEVICE_PROFILES[name].isMobile;
    if (device && name === 'mobile') return { ...profileFor(name, 'android-cdp'), userAgent: undefined, deviceScaleFactor: undefined };
    return profileFor(name, wk && mobileEngine === 'webkit' && mobile ? 'webkit' : 'chromium');
  });
  if (wk && mobileEngine === 'both') plan.push(profileFor('mobile-webkit', 'webkit'));
  return plan;
}

// ---------------------------------------------------------------------------
// Context metadata
// ---------------------------------------------------------------------------
/** Live device context (genuine devicePixelRatio, UA, media features) of a page. */
export async function readContext(page, vp) {
  const m = await page.evaluate(() => ({
    dpr: window.devicePixelRatio, ua: navigator.userAgent, w: window.innerWidth, h: window.innerHeight, touchPoints: navigator.maxTouchPoints || 0,
    hoverNone: matchMedia('(hover: none)').matches, pointerCoarse: matchMedia('(pointer: coarse)').matches,
  })).catch(() => null);
  const device = vp.engine === 'android-cdp';
  const context = {
    engine: vp.engine || 'chromium',
    isMobile: device ? true : !!vp.isMobile,
    hasTouch: device ? (m ? m.touchPoints > 0 : true) : !!vp.hasTouch,
    deviceScaleFactor: m?.dpr || vp.deviceScaleFactor || 1,
    width: Math.round(device && m ? m.w : vp.width),
    height: Math.round(device && m ? m.h : vp.height),
    userAgent: m?.ua || vp.userAgent || '',
  };
  return { context, media: m ? { hoverNone: m.hoverNone, pointerCoarse: m.pointerCoarse } : null };
}

// ---------------------------------------------------------------------------
// Touch gestures
// ---------------------------------------------------------------------------
const TAP_UNSUPPORTED = /does not support tap|hasTouch|touch.*(not|un)supported/i;

/** Tap on touch contexts (falls back to click when the context cannot tap, e.g. a CDP default context); click otherwise. */
export async function tapOrClick(locator, options, touch) {
  if (!touch) return locator.click(options);
  try {
    return await locator.tap(options);
  } catch (err) {
    if (!TAP_UNSUPPORTED.test(String(err?.message))) throw err;
    return locator.click(options);
  }
}

/**
 * Pure: start/end points of a swipe across a box. `direction` is where the finger travels.
 * Distance defaults to 60% of the box along the axis and is clamped to stay 2px inside the box.
 */
export function swipePlan(box, direction, distance) {
  const horizontal = direction === 'left' || direction === 'right';
  if (!['left', 'right', 'up', 'down'].includes(direction)) throw new Error(`swipe direction must be left|right|up|down (got ${JSON.stringify(direction)})`);
  const span = horizontal ? box.width : box.height;
  const want = Number.isFinite(distance) && distance > 0 ? distance : span * 0.6;
  const half = Math.max(1, Math.min(want / 2, span / 2 - 2));
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  const sign = direction === 'left' || direction === 'up' ? -1 : 1;
  return horizontal
    ? { from: { x: cx - sign * half, y: cy }, to: { x: cx + sign * half, y: cy } }
    : { from: { x: cx, y: cy - sign * half }, to: { x: cx, y: cy + sign * half } };
}

/**
 * Long press: trusted touch hold via CDP on touch-enabled Chromium (incl. Android over CDP), else a pointer
 * (mouse) hold. Self-contained (stringified into emitted specs). Returns 'touch' | 'pointer'.
 */
export async function touchHold(page, locator, durationMs = 600) {
  await locator.scrollIntoViewIfNeeded({ timeout: 5000 });
  const box = await locator.boundingBox({ timeout: 5000 });
  if (!box) throw new Error('longPress target has no bounding box (hidden or detached)');
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  const chromiumLike = page.context().browser()?.browserType().name() === 'chromium';
  const touch = await page.evaluate(() => navigator.maxTouchPoints > 0).catch(() => false);
  if (chromiumLike && touch) {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await page.waitForTimeout(durationMs);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await cdp.detach().catch(() => {});
    }
    return 'touch';
  }
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.waitForTimeout(durationMs);
  await page.mouse.up();
  return 'pointer';
}

/**
 * Swipe across a target's box (or the viewport centre): trusted touch drag via CDP on touch-enabled Chromium,
 * else a pointer drag. Uses swipePlan by name (emitted alongside it). Returns 'touch' | 'pointer'.
 * @param {{ locator?: object|null, direction: string, distance?: number, steps?: number }} opts
 */
export async function touchSwipe(page, { locator = null, direction, distance, steps = 8 } = {}) {
  let box;
  if (locator) {
    await locator.scrollIntoViewIfNeeded({ timeout: 5000 });
    box = await locator.boundingBox({ timeout: 5000 });
    if (!box) throw new Error('swipe target has no bounding box (hidden or detached)');
  } else {
    const vp = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    box = { x: 0, y: 0, width: vp.width, height: vp.height };
  }
  const { from, to } = swipePlan(box, direction, distance);
  const n = Math.max(1, Math.round(steps) || 8);
  const chromiumLike = page.context().browser()?.browserType().name() === 'chromium';
  const touch = await page.evaluate(() => navigator.maxTouchPoints > 0).catch(() => false);
  if (chromiumLike && touch) {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from.x, y: from.y }] });
      for (let i = 1; i <= n; i++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x + ((to.x - from.x) * i) / n, y: from.y + ((to.y - from.y) * i) / n }] });
        await page.waitForTimeout(16);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await cdp.detach().catch(() => {});
    }
    return 'touch';
  }
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: n });
  await page.mouse.up();
  return 'pointer';
}

// ---------------------------------------------------------------------------
// Tier 2: dynamic browser-chrome + soft-keyboard passes
// ---------------------------------------------------------------------------
/** Simulated browser URL/toolbar chrome height (dynamic viewport shrink). */
export const DYNAMIC_CHROME_PX = 110;
export const dynamicChromeHeight = (h) => Math.max(360, h - DYNAMIC_CHROME_PX);
export const keyboardHeight = (h) => Math.max(300, Math.round(h * 0.48));
export const OVERLAY_SELECTOR = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [data-drawer], [data-sheet], [popover]';

const settle = (page, ms = 120) => page.evaluate((maxMs) => new Promise((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const finite = document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.getComputedTiming?.().iterations !== Infinity);
    Promise.race([Promise.all(finite.map((a) => a.finished.catch(() => {}))), new Promise((r) => setTimeout(r, maxMs))]).then(resolve);
  }));
}), ms).catch(() => {});

/**
 * Resize the viewport height for a pass. Playwright contexts: page.setViewportSize (keeps isMobile/DPR).
 * A real Android device over CDP: Emulation.setDeviceMetricsOverride, cleared afterwards (never leaves an override).
 */
async function resizeTo(page, width, height, cdp) {
  if (cdp) await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: true });
  else await page.setViewportSize({ width, height });
}
async function restoreSize(page, width, height, cdp) {
  if (cdp) await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
  else await page.setViewportSize({ width, height }).catch(() => {});
}

/** Merge defects with the same id (two keyboard focuses → one finding, samples concatenated). */
export function mergeDefects(defects) {
  const byId = new Map();
  for (const d of defects) {
    const cur = byId.get(d.id);
    if (!cur) { byId.set(d.id, { ...d, ...(d.samples ? { samples: [...d.samples] } : {}) }); continue; }
    if (Array.isArray(d.samples)) cur.samples = [...(cur.samples || []), ...d.samples].slice(0, 10);
    if (d.count || cur.count) cur.count = (cur.count || 1) + (d.count || 1);
    const rank = { P0: 0, P1: 1, P2: 2, P3: 3 };
    if ((rank[d.severity] ?? 9) < (rank[cur.severity] ?? 9)) { cur.severity = d.severity; cur.detail = d.detail; }
  }
  return [...byId.values()];
}

/**
 * Dynamic browser-chrome shrink pass: height → max(360, h - 110), settle, MOB-VIEWPORT-HEIGHT (dynamic), restore.
 * @param {Function} runChecks page-checks runPageChecks
 * @returns {Promise<{ height: number, ms: number, defects: object[], error?: string }>}
 */
export async function dynamicChromePass(page, ctx, runChecks, { cdp = null, engine = 'chromium' } = {}) {
  const t0 = Date.now();
  const height = dynamicChromeHeight(ctx.height);
  try {
    await resizeTo(page, ctx.width, height, cdp);
    await settle(page);
    const res = await runChecks(page, { checks: ['MOB-VIEWPORT-HEIGHT'], isMobile: true, hasTouch: true, dynamicChrome: true, originalHeight: ctx.height, engine });
    return { height, ms: Date.now() - t0, defects: (res?.defects || []).map((d) => ({ ...d, pass: 'dynamic-chrome' })) };
  } catch (err) {
    return { height, ms: Date.now() - t0, defects: [], error: String(err.message).split('\n')[0].slice(0, 160) };
  } finally {
    await restoreSize(page, ctx.width, ctx.height, cdp);
  }
}

/**
 * Soft-keyboard crush pass:
 * - Before resizing, captures baseline widths/heights of visible open overlays/modals/sheets/drawers
 *   (OVERLAY_SELECTOR plus any visible fixed element >= 200x120), tagging them data-audit-overlay="<idx>".
 * - Resizes height → max(300, round(h * 0.48)); focuses ≤ maxInputs visible text inputs (prioritizing the
 *   currently focused input if it is one), settles, runs MOB-KEYBOARD-OCCLUDE + MOB-KEYBOARD-COLLAPSE.
 * - When checkOverlayCollapse is true, runs the overlay collapse check even if no text input was focused.
 * - Cleans up data-audit-kbd and data-audit-overlay, blurs, restores viewport, scrolls to top.
 * @returns {Promise<{ ran: boolean, height?: number, inputs?: number, overlays?: number, ms: number, defects: object[], error?: string }>}
 */
export async function softKeyboardPass(page, ctx, runChecks, { cdp = null, engine = 'chromium', maxInputs = 2, checkOverlayCollapse = false } = {}) {
  const t0 = Date.now();
  const prep = await page.evaluate(({ max, overlaySel }) => {
    for (const old of document.querySelectorAll('[data-audit-kbd]')) old.removeAttribute('data-audit-kbd');
    for (const old of document.querySelectorAll('[data-audit-overlay]')) old.removeAttribute('data-audit-overlay');
    const NON_TEXT = /^(hidden|checkbox|radio|range|button|submit|reset|image|file|color)$/i;
    const shown = (el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity) > 0.05;
    };
    const isTextInput = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const isEditable = el.matches('input, textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]');
      return isEditable && !(el.tagName === 'INPUT' && NON_TEXT.test(el.type || 'text')) && !el.disabled && !el.readOnly && shown(el);
    };
    const candidates = [...document.querySelectorAll('input, textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]')]
      .filter(isTextInput);
    const active = document.activeElement;
    if (active && isTextInput(active)) {
      const idx = candidates.indexOf(active);
      if (idx > 0) { candidates.splice(idx, 1); candidates.unshift(active); }
    }
    const picks = candidates.slice(0, max);
    picks.forEach((el, i) => el.setAttribute('data-audit-kbd', String(i)));

    const selectorOf = (el) => {
      const cls = String(el.className?.baseVal ?? el.className ?? '').trim().split(/\s+/).filter((c) => c && !/[:[\]/]/.test(c)).slice(0, 2);
      return `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${cls.map((c) => '.' + c).join('')}`;
    };
    const seen = new Set();
    const baselineOverlays = [];
    const addOverlay = (el) => {
      if (seen.has(el) || !shown(el)) return;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      seen.add(el);
      const idx = baselineOverlays.length;
      el.setAttribute('data-audit-overlay', String(idx));
      baselineOverlays.push({ idx, selector: selectorOf(el), width: Math.round(r.width), height: Math.round(r.height) });
    };
    for (const el of document.querySelectorAll(overlaySel)) addOverlay(el);
    for (const el of document.querySelectorAll('body *')) {
      if (seen.has(el)) continue;
      if (getComputedStyle(el).position !== 'fixed') continue;
      const r = el.getBoundingClientRect();
      if (r.width >= 200 && r.height >= 120) addOverlay(el);
    }
    return { count: picks.length, baselineOverlays };
  }, { max: maxInputs, overlaySel: OVERLAY_SELECTOR }).catch(() => ({ count: 0, baselineOverlays: [] }));

  const { count, baselineOverlays } = prep;
  const shouldRunForOverlays = checkOverlayCollapse && baselineOverlays.length > 0;
  if (!count && !shouldRunForOverlays) return { ran: false, ms: Date.now() - t0, defects: [] };

  const height = keyboardHeight(ctx.height);
  const found = [];
  let ranAnyCheck = false;
  try {
    await resizeTo(page, ctx.width, height, cdp);
    for (let i = 0; i < count; i++) {
      const focused = await page.evaluate((idx) => {
        const el = document.querySelector(`[data-audit-kbd="${idx}"]`);
        if (!el) return false;
        el.focus();
        return document.activeElement === el;
      }, i).catch(() => false);
      if (!focused) continue;
      await settle(page);
      ranAnyCheck = true;
      const res = await runChecks(page, {
        checks: ['MOB-KEYBOARD-OCCLUDE', 'MOB-KEYBOARD-COLLAPSE'],
        isMobile: true,
        hasTouch: true,
        keyboardHeight: height,
        originalHeight: ctx.height,
        engine,
        baselineOverlays,
      });
      found.push(...(res?.defects || []));
    }
    if (!ranAnyCheck && shouldRunForOverlays) {
      await settle(page);
      const res = await runChecks(page, {
        checks: ['MOB-KEYBOARD-OCCLUDE', 'MOB-KEYBOARD-COLLAPSE'],
        isMobile: true,
        hasTouch: true,
        keyboardHeight: height,
        originalHeight: ctx.height,
        engine,
        baselineOverlays,
      });
      found.push(...(res?.defects || []));
    }
    return {
      ran: true,
      height,
      inputs: count,
      ...(baselineOverlays.length ? { overlays: baselineOverlays.length } : {}),
      ms: Date.now() - t0,
      defects: mergeDefects(found).map((d) => ({ ...d, pass: 'soft-keyboard' })),
    };
  } catch (err) {
    return {
      ran: true,
      height,
      inputs: count,
      ...(baselineOverlays.length ? { overlays: baselineOverlays.length } : {}),
      ms: Date.now() - t0,
      defects: mergeDefects(found).map((d) => ({ ...d, pass: 'soft-keyboard' })),
      error: String(err.message).split('\n')[0].slice(0, 160),
    };
  } finally {
    await page.evaluate(() => {
      document.activeElement?.blur?.();
      for (const el of document.querySelectorAll('[data-audit-kbd]')) el.removeAttribute('data-audit-kbd');
      for (const el of document.querySelectorAll('[data-audit-overlay]')) el.removeAttribute('data-audit-overlay');
    }).catch(() => {});
    await restoreSize(page, ctx.width, ctx.height, cdp);
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Tier 3: Android secure-context & PWA telemetry
// ---------------------------------------------------------------------------
/** Evaluate secure-context + PWA capability telemetry on the current page. */
export async function collectSecureContext(page) {
  return page.evaluate(async () => {
    const manifestHref = document.querySelector('link[rel="manifest"]')?.getAttribute('href') || null;
    let manifestOk = false;
    if (manifestHref) {
      try {
        const manifestUrl = new URL(manifestHref, location.href).href;
        manifestOk = await fetch(manifestUrl).then((r) => r.ok).catch(() => false);
      } catch {
        manifestOk = false;
      }
    }
    return {
      origin: location.origin,
      isSecureContext: !!window.isSecureContext,
      hasGeolocation: 'geolocation' in navigator,
      hasClipboard: !!navigator.clipboard,
      manifestHref,
      manifestOk,
    };
  }).catch(() => null);
}

// ---------------------------------------------------------------------------
// Fault-injection manifest loader & network/route helpers
// ---------------------------------------------------------------------------
export const FAULT_VALUE_FLAGS = ['--faults'];
export const DEFAULT_FAULT_CHECKS = Object.freeze(['ERR-RAW-LEAK', 'ERR-STUCK-LOADING', 'ERR-NO-RECOVERY']);
export const OFFLINE_FAULT_SCENARIO = Object.freeze({
  id: 'offline',
  label: 'Offline network',
  network: 'offline',
  settleMs: 1200,
  routes: [],
});

/** Parse `--faults <path|offline>` from CLI argv. */
export function parseFaultFlag(argv = []) {
  const i = argv.indexOf('--faults');
  if (i === -1) return { faults: null };
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--')) {
    return { faults: null, error: '--faults needs a manifest JSON path or "offline"' };
  }
  return { faults: v };
}

/** Normalize a single fault scenario object. */
export function normalizeFaultScenario(raw) {
  if (!raw || typeof raw !== 'object' || !raw.id) {
    throw new Error('each fault scenario must be an object with a non-empty "id"');
  }
  const network = ['online', 'offline', 'slow-3g'].includes(raw.network) ? raw.network : 'online';
  return {
    id: String(raw.id),
    label: raw.label ? String(raw.label) : String(raw.id),
    viewport: raw.viewport ? String(raw.viewport) : null,
    url: raw.url ? String(raw.url) : null,
    settleMs: Number.isFinite(raw.settleMs) && raw.settleMs >= 0 ? raw.settleMs : 1500,
    network,
    routes: Array.isArray(raw.routes) ? raw.routes : [],
    ...(raw.formSubmit && typeof raw.formSubmit === 'object' ? { formSubmit: raw.formSubmit } : {}),
  };
}

/** Load fault scenarios from built-in preset ("offline") or a JSON manifest file. */
export async function loadFaultManifest(spec) {
  if (!spec) return [];
  if (spec === 'offline') return [{ ...OFFLINE_FAULT_SCENARIO, routes: [] }];
  const raw = await fs.promises.readFile(spec, 'utf8');
  const doc = JSON.parse(raw);
  const list = Array.isArray(doc) ? doc : Array.isArray(doc?.faults) ? doc.faults : null;
  if (!list) throw new Error(`fault manifest ${spec} must be an array or { "faults": [ ... ] }`);
  return list.map(normalizeFaultScenario);
}

/**
 * Install Playwright route rules for a fault scenario.
 * Returns { hits: () => number, hitsByRule: Record<string, number>, cleanup: () => Promise<void> }.
 */
export async function applyFaultRoutes(page, routes = []) {
  const registered = [];
  const hitsByRule = {};
  let totalHits = 0;
  for (const rule of routes) {
    if (!rule || !rule.glob) continue;
    const glob = String(rule.glob);
    const wantMethod = rule.method ? String(rule.method).toUpperCase() : null;
    const handler = async (route) => {
      if (wantMethod && route.request().method().toUpperCase() !== wantMethod) {
        await route.continue().catch(() => {});
        return;
      }
      totalHits++;
      hitsByRule[glob] = (hitsByRule[glob] || 0) + 1;
      if (Number.isFinite(rule.delayMs) && rule.delayMs > 0) {
        await new Promise((r) => setTimeout(r, rule.delayMs));
      }
      if (rule.abort) {
        await route.abort(typeof rule.abort === 'string' ? rule.abort : 'failed').catch(() => {});
        return;
      }
      const status = Number.isFinite(rule.status) ? rule.status : 500;
      const contentType = rule.contentType || 'application/json';
      const body = typeof rule.body === 'string'
        ? rule.body
        : JSON.stringify(rule.body !== undefined ? rule.body : { error: `Simulated ${status}` });
      await route.fulfill({ status, contentType, body }).catch(() => {});
    };
    await page.route(glob, handler);
    registered.push([glob, handler]);
  }
  return {
    get totalHits() { return totalHits; },
    hitsByRule,
    async cleanup() {
      for (const [glob, handler] of registered.reverse()) {
        await page.unroute(glob, handler).catch(() => {});
      }
    },
  };
}

/**
 * Apply network fault condition ('online' | 'offline' | 'slow-3g') via CDP, falling back to
 * context.setOffline(true) for offline when CDP is unavailable.
 */
export async function applyFaultNetwork(page, context, network = 'online') {
  if (!network || network === 'online') {
    return { mode: 'online', applied: 'none', async cleanup() {} };
  }
  const params = network === 'offline'
    ? { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }
    : { offline: false, latency: 400, downloadThroughput: (500 * 1024) / 8, uploadThroughput: (500 * 1024) / 8 };
  let cdp = null;
  try {
    cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', params);
    return {
      mode: network,
      applied: 'cdp',
      async cleanup() {
        await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }).catch(() => {});
        await cdp.detach().catch(() => {});
      },
    };
  } catch {
    if (cdp) await cdp.detach().catch(() => {});
    if (network === 'offline') {
      try {
        await context.setOffline(true);
        return {
          mode: 'offline',
          applied: 'playwright-offline',
          async cleanup() {
            await context.setOffline(false).catch(() => {});
          },
        };
      } catch { /* fall through */ }
    }
    return { mode: network, applied: 'unavailable', async cleanup() {} };
  }
}
