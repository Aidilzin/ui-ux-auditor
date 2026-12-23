#!/usr/bin/env node
/**
 * Zero-VLM Deterministic UI/UX Probe Engine (Playwright + direct CDPSession).
 *
 * Usage: node scripts/probe-matrix.mjs <url> [--out .audit/artifacts/latest] [--api-glob "**\/api/**"] [--allow-non-local] [--clock <iso>]
 *        [--mobile-engine <chromium|webkit|both>] [--android] [--cdp <url>] [--serial <device-id>]
 *
 * Clock: real time by default. `--clock <iso>` freezes Date at that instant; pass the same flag to smoke-spec.mjs
 * so story read-backs see the same "now" (probe.json records `clock`).
 *
 * Target safety: on a NON-LOCAL host (anything but loopback / *.localhost / *.test) the probe is read-only:
 * the RTL/i18n DOM mutation and the mocked empty/500 API states are SKIPPED unless --allow-non-local is
 * passed (only after the user consented). Every string in probe.json is credential-redacted.
 *
 * Writes viewport-sized screenshots (never fullPage) + probe.json to --out and prints only a
 * compact summary to stdout so the agent's context stays lean.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { PATHS, SKILL_DIR, readSession } from './lib/session.mjs';
import { classifyTarget, redactDeep, redactUrl } from './lib/target.mjs';
import { decodePng } from './lib/png.mjs';
import { DESTRUCTIVE_HREF_SRC, DESTRUCTIVE_NAME_SRC, TOGGLE_ROLES } from './lib/safety.mjs';
import { applyClock, clockLabel, parseClock } from './lib/clock.mjs';
import * as PC from './lib/page-checks.mjs';
import {
  DEFAULT_FAULT_CHECKS, FAULT_VALUE_FLAGS, MOBILE_VALUE_FLAGS, WEBKIT_SKIPPED,
  applyFaultNetwork, applyFaultRoutes, collectSecureContext, contextOptions, dynamicChromePass,
  loadFaultManifest, noCdpContrast, parseFaultFlag, parseMobileFlags, planViewports,
  readContext, resolveMobileOptions, softKeyboardPass, webkitInstallHint, webkitStatus,
} from './lib/mobile-runtime.mjs';
import { formatBridgeError, openDeviceBridge } from './lib/android-bridge.mjs';

const REST_CHECKS = PC.REST_CHECKS;
const MOBILE_CHECKS = Array.isArray(PC.MOBILE_CHECKS) ? PC.MOBILE_CHECKS : [];
const FAULT_CHECKS = Array.isArray(PC.FAULT_CHECKS) ? PC.FAULT_CHECKS : [...DEFAULT_FAULT_CHECKS];
const MOBILE_CHECK_SET = new Set(MOBILE_CHECKS);
const runPageChecks = PC.runPageChecks;

export { decodePng }; // re-exported for existing callers/tests

// Resolve deps from the skill folder (works no matter where the target project lives).
const req = createRequire(path.join(SKILL_DIR, 'package.json'));

const IS_MAIN = !!process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
const args = IS_MAIN ? process.argv.slice(2) : [];
const VALUE_FLAGS = ['--out', '--api-glob', '--clock', ...MOBILE_VALUE_FLAGS, ...FAULT_VALUE_FLAGS];
const targetUrl = args.find((a, i) => !a.startsWith('--') && !VALUE_FLAGS.includes(args[i - 1]));
if (IS_MAIN && !targetUrl) {
  console.error('Usage: node scripts/probe-matrix.mjs <url> [--out <dir>] [--api-glob <pattern>] [--allow-non-local] [--clock <iso>] [--mobile-engine chromium|webkit|both] [--android] [--cdp <url>] [--serial <device-id>] [--faults <path|offline>]');
  process.exit(1);
}
const clock = parseClock(args);
if (IS_MAIN && clock.error) {
  console.error(`[probe-matrix] ERROR: ${clock.error}`);
  process.exit(1);
}
const mobileFlags = parseMobileFlags(args);
if (IS_MAIN && mobileFlags.error) {
  console.error(`[probe-matrix] ERROR: ${mobileFlags.error}`);
  process.exit(1);
}
const faultFlag = parseFaultFlag(args);
if (IS_MAIN && faultFlag.error) {
  console.error(`[probe-matrix] ERROR: ${faultFlag.error}`);
  process.exit(1);
}
const getArg = (flag, fallback) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : fallback; };
const outDir = getArg('--out', PATHS.latest);
const apiGlob = getArg('--api-glob', '**/api/**');
const allowNonLocal = args.includes('--allow-non-local');

// ---------------------------------------------------------------------------
// Dual contrast math: WCAG 2.2 + APCA (0.98G-4g constants)
// ---------------------------------------------------------------------------
export function parseRgb(str) {
  const m = str?.match(/rgba?\((\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?)(?:,\s*([\d.]+))?\)/);
  if (!m) return null;
  return { r: +m[1], g: +m[2], b: +m[3], a: m[4] !== undefined ? +m[4] : 1 };
}
function wcagLuminance({ r, g, b }) {
  const [R, G, B] = [r, g, b].map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}
export function wcagRatio(fg, bg) {
  const l1 = wcagLuminance(fg); const l2 = wcagLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
const apcaY = ({ r, g, b }) => 0.2126729 * (r / 255) ** 2.4 + 0.7151522 * (g / 255) ** 2.4 + 0.072175 * (b / 255) ** 2.4;
export function apcaLc(fg, bg) {
  let t = apcaY(fg); let b = apcaY(bg);
  if (t < 0.022) t += (0.022 - t) ** 1.414;
  if (b < 0.022) b += (0.022 - b) ** 1.414;
  if (Math.abs(b - t) < 0.0005) return 0;
  if (b > t) { const s = (b ** 0.56 - t ** 0.57) * 1.14; return s < 0.1 ? 0 : (s - 0.027) * 100; }
  const s = (b ** 0.65 - t ** 0.62) * 1.14; return s > -0.1 ? 0 : (s + 0.027) * 100;
}
/** Composite a translucent foreground over an opaque background. */
const blend = (fg, bg) => (fg.a >= 1 ? fg : { r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });

// ---------------------------------------------------------------------------
// Pure helpers: DPR normalization, volatile badge names, map marker spacing
// ---------------------------------------------------------------------------
/**
 * Normalize DOMSnapshot physical-px bounds to CSS px for fractional DPRs (2.625, 2.75, 3.5).
 * When dpr is supplied, only scale when rootWidth/cssViewportWidth plausibly matches dpr so
 * CSS horizontal overflow on desktop/emulation is never misread as physical-pixel scaling.
 */
export function computeBoundScale(rootWidth, cssViewportWidth, dpr = undefined) {
  if (!Number.isFinite(rootWidth) || rootWidth <= 0 || !Number.isFinite(cssViewportWidth) || cssViewportWidth <= 0) return 1;
  const ratio = rootWidth / cssViewportWidth;
  if (ratio <= 1.15) return 1;
  if (Number.isFinite(dpr) && dpr > 0) {
    if (dpr <= 1.05) return 1;
    return Math.abs(ratio - dpr) / dpr <= 0.15 ? ratio : 1;
  }
  return ratio;
}

/**
 * Exempt ERG-SPACING pairs on mobile where both elements are map markers, or one is a map marker
 * and the other is fixed/sticky UI chrome. Keeps chrome-to-chrome and toolbar spacing strict.
 */
export function isMapMarkerPair(aIsMarker, aIsFixedChrome, bIsMarker, bIsFixedChrome) {
  if (aIsMarker && bIsMarker) return true;
  if (aIsMarker && bIsFixedChrome) return true;
  if (bIsMarker && aIsFixedChrome) return true;
  return false;
}

const VOLATILE_SKIP_YEAR = /^(19|20)\d{2}$/;
const VOLATILE_ORDINAL_NOUN = /\b(step|page|chapter|part|phase|tier|version|fig|slide|option|item|row|col|heading|level|section|tab|slot|column|week|day|month)\s*$/i;

/**
 * Detect live numeric badge counts in accessible names (e.g. "Alerts (10)", "Alerts 10",
 * "3 unread", "Inbox [4]", "Messages • 12") while ignoring years like "2026" or plain labels.
 * @returns {{ volatile: boolean, baseName: string, suggestion?: string }}
 */
export function detectVolatileBadgeName(name) {
  const raw = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return { volatile: false, baseName: '' };
  const make = (baseName) => {
    const clean = baseName.replace(/\s+/g, ' ').trim();
    return {
      volatile: true,
      baseName: clean,
      suggestion: `Use within + baseName ${JSON.stringify(clean)} without exact: true`,
    };
  };

  // 1) Trailing parenthesized/bracketed count: "Alerts (10)", "Inbox [4]", "Messages (99+)"
  let m = raw.match(/^(.+?)\s*[(\[]\s*(\d{1,5})\s*\+?[)\]]\s*$/);
  if (m && /[A-Za-z]{2,}/.test(m[1]) && !VOLATILE_SKIP_YEAR.test(m[2])) return make(m[1]);

  // 2) Trailing bullet/dash/pipe/colon + count: "Messages • 12", "Inbox · 3", "Alerts - 5"
  m = raw.match(/^(.+?)\s*[•·\-–—|:]\s*(\d{1,4})\+?\s*$/);
  if (m && /[A-Za-z]{2,}/.test(m[1]) && !VOLATILE_SKIP_YEAR.test(m[2])) return make(m[1]);

  // 3) Leading count + label: "3 unread", "2 Danger", "12 alerts"
  m = raw.match(/^(\d{1,4})\+?\s+([A-Za-z][A-Za-z0-9 '&/\-]*)$/);
  if (m && !VOLATILE_SKIP_YEAR.test(m[1]) && /[A-Za-z]{2,}/.test(m[2])) return make(m[2]);

  // 4) Trailing count after label: "Alerts 10", "Warnings 3", "Inbox 42"
  m = raw.match(/^([A-Za-z][A-Za-z0-9 '&/\-]*?)\s+(\d{1,4})\+?\s*$/);
  if (m && !VOLATILE_SKIP_YEAR.test(m[2]) && /[A-Za-z]{2,}/.test(m[1]) && !VOLATILE_ORDINAL_NOUN.test(m[1])) return make(m[1]);

  return { volatile: false, baseName: raw };
}

// ---------------------------------------------------------------------------
// In-page layout invariants (+ LAY-ALIGN)
// ---------------------------------------------------------------------------
async function runLayoutInvariants(page, vp) {
  return page.evaluate(({ isMobile }) => {
    const exemptPair = (aM, aC, bM, bC) => (aM && bM) || (aM && bC) || (bM && aC);
    const defects = [];
    const census = { fontFamilies: new Set(), fontSizes: new Set(), nonGrayColors: new Set(), h1Count: 0 };
    const visible = (el) => el.offsetParent !== null || getComputedStyle(el).position === 'fixed';
    const sel = (el) => el.tagName.toLowerCase() + (el.id ? `#${el.id}` : '') + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '');

    // Layout viewport width (clientWidth): innerWidth grows when mobile emulation zooms out to fit overflow.
    const layoutWidth = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth > layoutWidth + 1) {
      defects.push({ id: 'LAY-OVERFLOW', severity: 'P0', selector: 'document', detail: `Horizontal overflow: scrollWidth=${document.documentElement.scrollWidth} > viewport=${layoutWidth}` });
    }

    // Heading outline monotonicity + proximity binding
    const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].filter(visible);
    let prevLevel = 0;
    for (const h of headings) {
      const level = Number(h.tagName[1]);
      if (level === 1) census.h1Count++;
      if (prevLevel && level > prevLevel + 1) {
        defects.push({ id: 'IA-02', severity: 'P1', selector: `${h.tagName.toLowerCase()}:skip`, detail: `Skipped heading level h${prevLevel} -> h${level} ("${h.textContent.trim().slice(0, 40)}")` });
      }
      prevLevel = level;
      const prev = h.previousElementSibling; const next = h.nextElementSibling;
      if (prev && next) {
        const r = h.getBoundingClientRect();
        const above = r.top - prev.getBoundingClientRect().bottom;
        const below = next.getBoundingClientRect().top - r.bottom;
        if (above >= 0 && below >= 0 && above < below) {
          defects.push({ id: 'VH-03', severity: 'P2', selector: sel(h), detail: `Heading closer to prior block (${Math.round(above)}px) than its own content (${Math.round(below)}px)` });
        }
      }
    }
    if (census.h1Count !== 1) defects.push({ id: 'IA-02', severity: 'P1', selector: 'h1:count', detail: `Expected exactly 1 visible <h1>, found ${census.h1Count}` });

    // Prose measure, mobile inputs, hit targets, census
    const minTarget = isMobile ? 44 : 24;
    const MAX_SAMPLES = 10;
    // Actionable sample: a short CSS-ish selector (tag#id.class.class, utility classes with : or [ dropped), visible text, size.
    const sampleOf = (el, rect) => {
      const cls = String(el.className?.baseVal ?? el.className ?? '').trim().split(/\s+/).filter((c) => c && !/[:[\]/]/.test(c)).slice(0, 2);
      const name = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || el.value || '';
      return { selector: `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${cls.map((c) => '.' + c).join('')}`,
        text: name.trim().replace(/\s+/g, ' ').slice(0, 40), width: Math.round(rect.width), height: Math.round(rect.height),
        x: Math.round(rect.left), y: Math.round(rect.top) };
    };
    const undersized = [], undersizedEls = [], smallInputs = [], wideProse = [];
    for (const el of document.querySelectorAll('p, a, button, input, select, textarea, [role="button"]')) {
      if (!visible(el)) continue;
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const fs = parseFloat(cs.fontSize);
      census.fontFamilies.add(cs.fontFamily.split(',')[0].trim());
      census.fontSizes.add(Math.round(fs));
      if (cs.color && !/^rgba?\((\d+),\s*\1,\s*\1\b/.test(cs.color)) census.nonGrayColors.add(cs.color);
      if (el.tagName === 'P' && el.textContent.trim().length > 120 && rect.width / (fs * 0.52) > 85) wideProse.push(sampleOf(el, rect));
      if (isMobile && ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName) && fs < 16) smallInputs.push(sampleOf(el, rect));
      const inlineTextLink = el.tagName === 'A' && cs.display === 'inline' && el.closest('p, li');
      if ((['A', 'BUTTON', 'INPUT'].includes(el.tagName) || el.getAttribute('role') === 'button') && !inlineTextLink &&
          rect.width > 0 && rect.height > 0 && (rect.width < minTarget || rect.height < minTarget)) { undersized.push(sampleOf(el, rect)); undersizedEls.push(el); }
    }
    const samplesOf = (arr) => arr.slice(0, MAX_SAMPLES);
    const brief = (arr) => arr.slice(0, 3).map((s) => `${s.selector}${s.text ? ` "${s.text.slice(0, 20)}"` : ''} ${s.width}x${s.height}`).join('; ');
    if (smallInputs.length) defects.push({ id: 'MOB-INPUT', severity: 'P1', selector: 'input', count: smallInputs.length, samples: samplesOf(smallInputs), detail: `Mobile form inputs < 16px (iOS auto-zoom): ${brief(smallInputs)}` });
    if (undersized.length) defects.push({ id: 'ERG-TARGET', severity: 'P1', selector: 'interactive', count: undersized.length, samples: samplesOf(undersized), detail: `Interactive targets below ${minTarget}x${minTarget}px: ${brief(undersized)}` });
    if (wideProse.length) defects.push({ id: 'TYP-MEASURE', severity: 'P2', selector: 'p', count: wideProse.length, samples: samplesOf(wideProse), detail: `Prose blocks wider than ~85ch: ${brief(wideProse)}` });

    // Content-to-chrome ratio
    let chromeArea = 0;
    for (const el of document.querySelectorAll('header, nav, aside, [role="banner"], [role="navigation"]')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.top < window.innerHeight && r.bottom > 0) chromeArea += Math.min(r.width, window.innerWidth) * Math.min(r.height, window.innerHeight);
    }
    const contentRatio = Math.max(0, 1 - chromeArea / (window.innerWidth * window.innerHeight));
    if (isMobile && contentRatio < 0.6) defects.push({ id: 'SNR-01', severity: 'P1', selector: 'chrome', detail: `Mobile content-to-chrome ratio ${(contentRatio * 100).toFixed(1)}% (target > 60%)` });

    // LAY-ALIGN: 1–6px cross-axis drift. Only for start/stretch-aligned containers:
    //   row flex / grid → compare tops; column flex → compare lefts.
    // start | flex-start | self-start | flow-start (newer Chromium serialization) | stretch | normal
    const ALIGN_OK = { has: (v) => /(^|-)start$|^stretch$|^normal$/.test(v) };
    const SELF_OK = { has: (v) => v === 'auto' || ALIGN_OK.has(v) };
    const samples = [];
    let alignCount = 0;
    let scanned = 0;
    for (const c of document.querySelectorAll('body *')) {
      if (scanned > 600) break;
      const cs = getComputedStyle(c);
      const isFlex = cs.display === 'flex' || cs.display === 'inline-flex';
      const isGrid = cs.display === 'grid' || cs.display === 'inline-grid';
      if (!isFlex && !isGrid) continue;
      if (!ALIGN_OK.has(cs.alignItems)) continue;
      const kids = [...c.children].filter((k) => {
        const ks = getComputedStyle(k);
        if (ks.position === 'absolute' || ks.position === 'fixed' || ks.display === 'none') return false;
        if (!SELF_OK.has(ks.alignSelf)) return false;
        const r = k.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (kids.length < 2) continue;
      scanned++;
      const vertical = isFlex && cs.flexDirection.startsWith('column');
      const edges = kids.map((k) => { const r = k.getBoundingClientRect(); return vertical ? r.left : r.top; });
      let drift = 0;
      for (let i = 0; i < edges.length; i++) for (let j = i + 1; j < edges.length; j++) {
        const d = Math.abs(edges[i] - edges[j]);
        if (d >= 1 && d <= 6) drift = Math.max(drift, d);
      }
      if (drift) {
        alignCount++;
        if (samples.length < 5) samples.push(`${sel(c)} (${vertical ? 'left' : 'top'} drift ${drift.toFixed(1)}px)`);
      }
    }
    if (alignCount) defects.push({ id: 'LAY-ALIGN', severity: 'P2', selector: 'flex/grid', count: alignCount, samples, detail: `1–6px sibling misalignment in ${alignCount} start/stretch-aligned container(s): ${samples.slice(0, 2).join('; ')}` });

    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const shown = (el) => { const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && parseFloat(s.opacity) > 0.05; };
    const fullBleed = (el, r) => el.tagName === 'CANVAS' || r.width * r.height > 0.5 * vw * vh;

    // ERG-SPACING (mobile) and the WCAG 2.5.8 spacing exception (desktop/tablet ERG-TARGET above is size-only;
    // undersized targets whose 24px circle is clear of every other target are removed from it here).
    const targets = [...document.querySelectorAll('a, button, input, [role="button"]')].filter((el) => {
      if (!visible(el)) return false;
      const cs = getComputedStyle(el);
      if (el.tagName === 'A' && cs.display === 'inline' && el.closest('p, li')) return false;
      if (el.tagName === 'INPUT' && el.type === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }).slice(0, 150).map((el) => ({ el, r: el.getBoundingClientRect() }));
    const related = (a, b) => a.el.contains(b.el) || b.el.contains(a.el);
    const ergIdx = defects.findIndex((d) => d.id === 'ERG-TARGET');
    if (!isMobile && ergIdx !== -1) {
      const small = targets.filter((t) => t.r.width < 24 || t.r.height < 24);
      const center = (t) => ({ x: t.r.left + t.r.width / 2, y: t.r.top + t.r.height / 2 });
      const distToRect = (p, r) => Math.hypot(Math.max(r.left - p.x, 0, p.x - r.right), Math.max(r.top - p.y, 0, p.y - r.bottom));
      const failing = small.filter((u) => {
        const c = center(u);
        return targets.some((t) => t !== u && !related(t, u) && (
          distToRect(c, t.r) < 12 || (small.includes(t) && Math.hypot(c.x - center(t).x, c.y - center(t).y) < 24)));
      });
      const judged = new Set(small.map((t) => t.el));
      const failEls = new Set(failing.map((t) => t.el));
      // Targets past the 150-element cap were not judged: keep them (conservative).
      const keep = undersized.filter((s, i) => failEls.has(undersizedEls[i]) || !judged.has(undersizedEls[i]));
      if (!keep.length) defects.splice(ergIdx, 1);
      else Object.assign(defects[ergIdx], { count: keep.length, samples: samplesOf(keep),
        detail: `Targets below 24x24px without the WCAG 2.5.8 spacing exception (24px circle overlaps a neighbour): ${brief(keep)}` });
    }
    if (isMobile) {
      const MARKER_SEL = '.maplibregl-marker, .leaflet-marker-icon, [data-marker]';
      const isMarker = (el) => !!el.closest?.(MARKER_SEL);
      const isFixedChrome = (el) => {
        for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
          const pos = getComputedStyle(n).position;
          if (pos === 'fixed' || pos === 'sticky') return true;
        }
        return false;
      };
      const meta = targets.map((t) => {
        const marker = isMarker(t.el);
        return { marker, chrome: !marker && isFixedChrome(t.el) };
      });
      const tight = [];
      for (let i = 0; i < targets.length; i++) for (let j = i + 1; j < targets.length; j++) {
        const a = targets[i], b = targets[j];
        if (related(a, b)) continue;
        if (exemptPair(meta[i].marker, meta[i].chrome, meta[j].marker, meta[j].chrome)) continue;
        const dx = Math.max(0, a.r.left - b.r.right, b.r.left - a.r.right);
        const dy = Math.max(0, a.r.top - b.r.bottom, b.r.top - a.r.bottom);
        const gap = Math.hypot(dx, dy);
        if (gap > 0 && gap < 8) {
          const sa = sampleOf(a.el, a.r), sb = sampleOf(b.el, b.r);
          tight.push({ selector: `${sa.selector} ↔ ${sb.selector}`, text: `${sa.text} ↔ ${sb.text}`.slice(0, 40), width: Math.round(gap * 10) / 10, height: 0, gapPx: Math.round(gap * 10) / 10 });
        }
      }
      if (tight.length) defects.push({ id: 'ERG-SPACING', severity: 'P2', selector: 'interactive:spacing', count: tight.length, samples: samplesOf(tight),
        detail: `Touch targets closer than 8px edge-to-edge: ${tight.slice(0, 3).map((t) => `${t.selector} ${t.gapPx}px`).join('; ')}` });
    }

    // LAY-COLLIDE and TYP-CLIP live in lib/page-checks.mjs (shared with smoke-spec checkpoints).

    // TYP-CAPS: all-caps text below 11px (text-transform or literal capitals).
    const caps = [];
    for (const el of document.querySelectorAll('body *')) {
      if (caps.length >= 50) break;
      const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
      const letters = own.replace(/[^A-Za-z]/g, '');
      if (letters.length < 4 || !shown(el)) continue; // 4+: skip bare acronyms (API, USD)
      const cs = getComputedStyle(el);
      const upper = cs.textTransform === 'uppercase' || letters === letters.toUpperCase();
      if (!upper || parseFloat(cs.fontSize) >= 11) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.bottom <= 0 || r.top >= vh) continue;
      caps.push({ ...sampleOf(el, r), fontSizePx: parseFloat(cs.fontSize) });
    }
    if (caps.length) defects.push({ id: 'TYP-CAPS', severity: 'P2', selector: 'text:caps', count: caps.length, samples: samplesOf(caps),
      detail: `All-caps text below 11px: ${caps.slice(0, 3).map((c) => `${c.selector} "${c.text.slice(0, 20)}" ${c.fontSizePx}px`).join('; ')}` });

    // VH-07: page surface vs color-scheme. A dark page without color-scheme: dark renders white native scrollbars,
    // selects and autofill; a light page declaring only dark does the reverse.
    const bgOf = (el) => { const cs = getComputedStyle(el); return cs.backgroundImage !== 'none' ? 'image' : cs.backgroundColor; };
    let surface = bgOf(document.body);
    if (/rgba\(0, 0, 0, 0\)|transparent/.test(surface)) surface = bgOf(document.documentElement);
    const m = surface.match(/rgba?\((\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?)(?:,\s*([\d.]+))?/);
    if (m && (m[4] === undefined || +m[4] > 0.5)) {
      const lin = (v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
      const lum = 0.2126 * lin(+m[1]) + 0.7152 * lin(+m[2]) + 0.0722 * lin(+m[3]);
      const scheme = `${getComputedStyle(document.documentElement).colorScheme} ${document.querySelector('meta[name="color-scheme"]')?.content || ''}`.toLowerCase();
      const declaresDark = /\bdark\b/.test(scheme);
      const declaresLight = /\blight\b/.test(scheme);
      if (lum < 0.2 && !declaresDark) defects.push({ id: 'VH-07', severity: 'P2', selector: ':root', detail: `Dark page surface (luminance ${lum.toFixed(3)}) without color-scheme: dark; native scrollbars, selects and autofill render light` });
      else if (lum > 0.7 && declaresDark && !declaresLight) defects.push({ id: 'VH-07', severity: 'P2', selector: ':root', detail: `Light page surface (luminance ${lum.toFixed(3)}) declares only color-scheme: dark` });
    }

    // Mobile CSS guardrails, read from stylesheet rule text (getComputedStyle resolves env() to 0px in emulation).
    if (isMobile) {
      const rules = [];
      let unreadable = 0;
      const walk = (list) => {
        for (const rule of list) {
          if (rule.media && rule.conditionText !== undefined && !window.matchMedia(rule.media.mediaText).matches) continue;
          if (rule.selectorText !== undefined) rules.push(rule);
          if (rule.cssRules?.length && rule.selectorText === undefined) walk(rule.cssRules);
        }
      };
      for (const sheet of document.styleSheets) { try { walk(sheet.cssRules); } catch { unreadable++; } }
      const cssFor = (el) => {
        const out = [el.getAttribute('style') || ''];
        for (const rule of rules) { try { if (el.matches(rule.selectorText)) out.push(rule.style.cssText); } catch { /* unsupported selector */ } }
        return out.join(';');
      };

      // MOB-SAFEAREA: only meaningful with viewport-fit=cover (otherwise env(safe-area-inset-*) is always 0).
      const cover = /viewport-fit\s*=\s*cover/i.test(document.querySelector('meta[name="viewport"]')?.content || '');
      if (cover) {
        // Custom properties that carry an inset: --safe-b: env(safe-area-inset-bottom) → var(--safe-b) counts too.
        const insetVars = { top: new Set(), bottom: new Set() };
        for (const rule of rules) for (const prop of rule.style) {
          if (!prop.startsWith('--')) continue;
          const v = rule.style.getPropertyValue(prop);
          for (const edge of ['top', 'bottom']) if (v.includes(`safe-area-inset-${edge}`)) insetVars[edge].add(prop);
        }
        const handles = (css, edge) => css.includes(`safe-area-inset-${edge}`) || [...insetVars[edge]].some((v) => css.includes(`var(${v}`));
        const gaps = [];
        for (const el of document.querySelectorAll('body *')) {
          const cs = getComputedStyle(el);
          if (cs.position !== 'fixed' || !shown(el)) continue;
          const r = el.getBoundingClientRect();
          if (r.width * r.height < 100 || fullBleed(el, r) || r.height >= vh * 0.6) continue;
          const edges = [r.top <= 24 && 'top', vh - r.bottom <= 24 && 'bottom'].filter(Boolean);
          if (!edges.length) continue;
          const css = [el, ...[...el.querySelectorAll('*')].slice(0, 30)].map(cssFor).join(';');
          for (const edge of edges) if (!handles(css, edge)) gaps.push({ ...sampleOf(el, r), edge });
        }
        if (gaps.length) defects.push({ id: 'MOB-SAFEAREA', severity: 'P2', selector: 'fixed:edge', count: gaps.length, samples: samplesOf(gaps),
          detail: `Fixed edge bars without env(safe-area-inset-*) under viewport-fit=cover: ${gaps.slice(0, 3).map((g) => `${g.selector} (${g.edge})`).join('; ')}` });
      }

      // MOB-OVERSCROLL: open dialogs/sheets whose content overflows with no scroller, or whose scroller
      // lets scroll chain to the page (no overscroll-behavior: contain|none).
      const traps = [];
      for (const dlg of document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [data-drawer], [data-sheet]')) {
        if (!shown(dlg) || dlg.getBoundingClientRect().height === 0) continue;
        const scrollers = [dlg, ...dlg.querySelectorAll('*')].filter((n) => /auto|scroll/.test(getComputedStyle(n).overflowY) && n.scrollHeight > n.clientHeight + 2);
        const r = dlg.getBoundingClientRect();
        const issues = [];
        if (!scrollers.length && (dlg.scrollHeight > dlg.clientHeight + 2 || r.bottom > vh + 2)) issues.push('content overflows with no scroll container');
        for (const s of scrollers) {
          const ob = getComputedStyle(s).overscrollBehaviorY;
          if (ob !== 'contain' && ob !== 'none') { issues.push(`scroller ${sampleOf(s, s.getBoundingClientRect()).selector} has overscroll-behavior: ${ob}`); break; }
        }
        if (issues.length) traps.push({ ...sampleOf(dlg, r), issues });
      }
      if (traps.length) defects.push({ id: 'MOB-OVERSCROLL', severity: 'P2', selector: 'dialog:scroll', count: traps.length, samples: samplesOf(traps),
        detail: `Open dialog/sheet scroll trap: ${traps.slice(0, 2).map((t) => `${t.selector}: ${t.issues.join(', ')}`).join('; ')}` });

      // MOB-HOVERONLY: :hover rules that reveal UI with no focus/active/expanded/open twin (unreachable by touch).
      const twinBase = new Set();
      const ALT_SRC = ':(focus-within|focus-visible|focus|active)\\b|\\[aria-expanded[^\\]]*\\]|\\[open\\]|\\.(open|active|show|is-open|expanded)\\b';
      const ALT_TEST = new RegExp(ALT_SRC, 'i');
      const ALT_ALL = new RegExp(ALT_SRC, 'gi');
      const parts = (rule) => rule.selectorText.split(',').map((s) => s.trim());
      for (const rule of rules) for (const s of parts(rule)) if (ALT_TEST.test(s)) twinBase.add(s.replace(ALT_ALL, '').replace(/\s+/g, ' ').trim());
      const REVEAL = /\b(display\s*:\s*(block|flex|grid|inline-block|inline-flex|inline)\b|visibility\s*:\s*visible|opacity\s*:\s*(1|0?\.[5-9]\d*)\b|pointer-events\s*:\s*auto|max-height\s*:\s*[1-9])/i;
      const hoverOnly = [];
      for (const rule of rules) {
        const css = rule.style.cssText;
        if (!REVEAL.test(css)) continue;
        for (const s of parts(rule)) {
          if (!/:hover\b/.test(s) || /:(focus|active)/.test(s)) continue;
          const base = s.replace(/:hover\b/g, '').replace(/\s+/g, ' ').trim();
          if (twinBase.has(base)) continue;
          let present = false;
          try { present = !!document.querySelector(base); } catch { /* complex selector */ }
          if (present && hoverOnly.length < 50) hoverOnly.push({ selector: s.slice(0, 80), text: css.slice(0, 40), width: 0, height: 0 });
        }
      }
      if (hoverOnly.length) defects.push({ id: 'MOB-HOVERONLY', severity: 'P2', selector: 'css:hover', count: hoverOnly.length, samples: samplesOf(hoverOnly),
        detail: `UI revealed only on :hover (no focus/tap path): ${hoverOnly.slice(0, 3).map((h) => h.selector).join('; ')}${unreadable ? ` (${unreadable} cross-origin stylesheet(s) unreadable)` : ''}` });
    }

    // Boxes (viewport coordinates = screenshot pixels) so visual-triage.mjs can label changed regions,
    // and explicit [data-audit-mask] areas it must ignore (dynamic content the page author opted out).
    const boxes = [];
    const BOX_SEL = 'header, nav, main, aside, footer, form, section, [role="dialog"], [role="alert"], [role="status"], h1, h2, h3, a[href], button, input, select, textarea, [role="button"], [role="tab"], img, svg, canvas';
    for (const el of document.querySelectorAll(BOX_SEL)) {
      if (boxes.length >= 400) break;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw || !shown(el)) continue;
      const smp = sampleOf(el, r);
      boxes.push({ selector: smp.selector, text: smp.text.slice(0, 24), x: smp.x, y: smp.y, width: smp.width, height: smp.height });
    }
    const masks = [...document.querySelectorAll('[data-audit-mask]')].map((el) => el.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0).map((r) => ({ x: Math.floor(r.left), y: Math.floor(r.top), width: Math.ceil(r.width), height: Math.ceil(r.height) }));

    return { defects, boxes, masks, census: { fontFamilies: [...census.fontFamilies], fontSizeCount: census.fontSizes.size, nonGrayColorCount: census.nonGrayColors.size, contentRatio: Number(contentRatio.toFixed(2)) } };
  }, { isMobile: vp.isMobile });
}

// ---------------------------------------------------------------------------
// Interactive inventory → equivalence classes (one representative per data state). Read-only.
// ---------------------------------------------------------------------------
export async function collectInventory(page) {
  const res = await page.evaluate(({ nameSrc, hrefSrc, toggleRoles }) => {
    const NAME_RE = new RegExp(nameSrc, 'i');
    const HREF_RE = new RegExp(hrefSrc, 'i');
    const SEL = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="switch"], ' +
      '[role="checkbox"], [role="radio"], [role="menuitem"], [role="option"], [role="combobox"], [role="slider"], [tabindex]:not([tabindex="-1"]), [aria-haspopup], [aria-expanded]';
    const STATE_CLASS = /^(is-|has-)|^(active|selected|current|open|opened|expanded|disabled|danger|warning|warn|critical|error|success|ok|normal|info|muted)$/i;
    const SEVERITY = /^(danger|warning|warn|critical|error|success|info)$/i;
    const norm = (s) => String(s || '').replace(/[​­]/g, '').replace(/\s+/g, ' ').trim();
    const implicitRole = (el) => {
      const t = el.tagName;
      if (t === 'A') return 'link';
      if (t === 'BUTTON') return 'button';
      // <summary> has NO implicit ARIA role in Playwright's mapping (getByRole('button') never finds it): 'generic'.
      if (t === 'SELECT') return el.multiple ? 'listbox' : 'combobox';
      if (t === 'TEXTAREA') return 'textbox';
      if (t === 'INPUT') {
        const ty = (el.type || 'text').toLowerCase();
        return { checkbox: 'checkbox', radio: 'radio', range: 'slider', submit: 'button', button: 'button', reset: 'button', image: 'button', search: 'searchbox' }[ty] || 'textbox';
      }
      return 'generic';
    };

    // Accessible name, matching Playwright's getByRole({ name }) computation closely enough that a name copied from
    // inventory.json resolves: every non-inline child (block, inline-block, inline-flex, flex…) and <br> is padded with
    // spaces, so <span class="count">2</span><span class="label">Danger</span> as badges reads "2 Danger", never "2Danger".
    // Visually-hidden (sr-only / clipped) text IS part of the name; only display:none, visibility:hidden, [hidden],
    // aria-hidden="true" and non-rendered tags are skipped.
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT']);
    const hiddenForName = (el) => {
      if (SKIP_TAGS.has(el.tagName) || el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
      const cs = getComputedStyle(el);
      return cs.display === 'none' || cs.visibility === 'hidden';
    };
    const cssContent = (el, which) => {
      const c = getComputedStyle(el, which).content;
      const m = c && c.match(/^"([\s\S]*)"$/);
      return m ? m[1] : '';
    };
    const textAlt = (node, depth, allowHidden) => {
      if (depth > 40) return '';
      if (node.nodeType === 3) return node.data;
      if (node.nodeType !== 1) return '';
      const el = node;
      if (!allowHidden && hiddenForName(el)) return '';
      let out;
      const aria = el.getAttribute('aria-label');
      if (aria && aria.trim()) out = aria;
      else if (el.tagName === 'IMG' || (el.tagName === 'INPUT' && el.type === 'image') || el.tagName === 'AREA') out = el.getAttribute('alt') || '';
      else if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') out = el.value || '';
      else if (el.tagName === 'SELECT') out = [...el.selectedOptions].map((o) => o.textContent).join(' ');
      else out = cssContent(el, '::before') + [...el.childNodes].map((c) => textAlt(c, depth + 1, false)).join('') + cssContent(el, '::after');
      const display = getComputedStyle(el).display;
      return display !== 'inline' || el.tagName === 'BR' ? ` ${out} ` : out;
    };
    const fromContent = (el) => norm(cssContent(el, '::before') + [...el.childNodes].map((c) => textAlt(c, 1, false)).join('') + cssContent(el, '::after'));
    const byIds = (ids) => norm(ids.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map((n) => textAlt(n, 1, true)).join(' '));
    const nameOf = (el) => {
      const by = el.getAttribute('aria-labelledby');
      if (by) { const t = byIds(by); if (t) return t; }
      const aria = norm(el.getAttribute('aria-label'));
      if (aria) return aria;
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) {
        if (['submit', 'button', 'reset'].includes(el.type)) return norm(el.value) || (el.type === 'submit' ? 'Submit' : el.type === 'reset' ? 'Reset' : '');
        if (el.type === 'image') return norm(el.getAttribute('alt')) || 'Submit';
        const labels = el.labels ? [...el.labels] : [];
        if (labels.length) {
          const t = norm(labels.map((l) => [...l.childNodes].map((c) => (c === el ? '' : textAlt(c, 1, false))).join('')).join(' '));
          if (t) return t;
        }
        return norm(el.getAttribute('title')) || norm(el.getAttribute('placeholder'));
      }
      if (el.tagName === 'IMG') return norm(el.getAttribute('alt')) || norm(el.getAttribute('title'));
      return fromContent(el) || norm(el.getAttribute('title'));
    };

    // Landmark-ish scopes a story can use as `within`: role + accessible name (or a unique unnamed main/banner/contentinfo).
    const SCOPE_SEL = 'nav, aside, main, header, footer, form, section, dialog, [role]';
    const SCOPE_ROLES = new Set(['navigation', 'complementary', 'main', 'banner', 'contentinfo', 'form', 'region', 'search', 'dialog', 'alertdialog', 'toolbar', 'group', 'tablist', 'menu', 'menubar', 'listbox', 'radiogroup', 'tabpanel']);
    const sectioning = (el) => !!el.parentElement?.closest('article, aside, main, nav, section');
    const scopeRole = (el) => {
      const r = el.getAttribute('role');
      if (r) return r.split(/\s+/)[0];
      const t = el.tagName;
      if (t === 'NAV') return 'navigation';
      if (t === 'ASIDE') return 'complementary';
      if (t === 'MAIN') return 'main';
      if (t === 'DIALOG') return 'dialog';
      if (t === 'HEADER') return sectioning(el) ? null : 'banner';
      if (t === 'FOOTER') return sectioning(el) ? null : 'contentinfo';
      if (t === 'FORM') return 'form';
      if (t === 'SECTION') return 'region';
      return null;
    };
    const scopeName = (el) => {
      const by = el.getAttribute('aria-labelledby');
      if (by) { const t = byIds(by); if (t) return t; }
      return norm(el.getAttribute('aria-label'));
    };
    const scopeCache = new Map();
    const scopeOf = (el) => {
      if (scopeCache.has(el)) return scopeCache.get(el);
      const role = scopeRole(el);
      let res = null;
      if (role && SCOPE_ROLES.has(role)) {
        const name = scopeName(el);
        if (name || ['main', 'banner', 'contentinfo'].includes(role)) res = { el, role, name };
      }
      scopeCache.set(el, res);
      return res;
    };
    const allScopes = () => [...document.querySelectorAll(SCOPE_SEL)].map(scopeOf).filter(Boolean);

    const tokens = (el) => String(el.className?.baseVal ?? el.className ?? '').split(/\s+/).filter((c) => c && !/[:[\]/]/.test(c));
    const pattern = (el) => tokens(el).filter((c) => !STATE_CLASS.test(c)).map((c) => c.replace(/\d+/g, '#')).slice(0, 3).join('.');
    const selectorOf = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + tokens(el).slice(0, 2).map((c) => '.' + c).join('');
    const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };

    const all = [];
    let total = 0;
    for (const el of document.querySelectorAll(SEL)) {
      if (total >= 600) break;
      if (!visible(el)) continue;
      total++;
      all.push({ el, role: el.getAttribute('role') || implicitRole(el), name: nameOf(el).slice(0, 80) });
    }

    // Playwright semantics: name matches case-insensitive substring by default, exact (case-sensitive) with exact: true.
    const lc = (s) => s.toLowerCase();
    const matches = (o, role, name, exact) => o.role === role && (exact ? o.name === name : lc(o.name).includes(lc(name)));
    const countIn = (role, name, exact, scopeEl) => all.reduce((n, o) => n + (matches(o, role, name, exact) && (!scopeEl || scopeEl.contains(o.el)) ? 1 : 0), 0);
    let scopes = null;
    const scopeUnique = (s) => (scopes ||= allScopes()).filter((x) => x.role === s.role && (s.name ? lc(x.name).includes(lc(s.name)) : true)).length === 1;
    const locatorFor = (o) => {
      // No ARIA role Playwright can query (<summary>, [tabindex] divs): fall back to exact visible text.
      if (o.role === 'generic') return { locator: o.name ? { text: o.name, exact: true } : { role: 'generic', unresolved: true }, ambiguous: 0 };
      const base = { role: o.role, name: o.name };
      const loose = countIn(o.role, o.name, false);
      if (loose <= 1) return { locator: base, ambiguous: 0 };
      if (countIn(o.role, o.name, true) === 1) return { locator: { ...base, exact: true }, ambiguous: loose };
      for (let n = o.el.parentElement; n && n !== document.documentElement; n = n.parentElement) {
        const s = scopeOf(n);
        if (!s || !scopeUnique(s)) continue;
        const within = { role: s.role, ...(s.name ? { name: s.name } : {}) };
        if (countIn(o.role, o.name, false, n) === 1) return { locator: { ...base, within }, ambiguous: loose };
        if (countIn(o.role, o.name, true, n) === 1) return { locator: { ...base, exact: true, within }, ambiguous: loose };
      }
      return { locator: { ...base, unresolved: true }, ambiguous: loose };
    };

    const classes = new Map();
    for (const o of all) {
      const { el, role, name } = o;
      const pressed = el.getAttribute('aria-pressed');
      const href = el.getAttribute('href') || '';
      let excluded = null;
      if (!(toggleRoles.includes(role) || (pressed !== null && pressed !== ''))) {
        const n = name.match(NAME_RE); const h = href.match(HREF_RE);
        excluded = n ? `action "${n[0].toLowerCase()}"` : h ? `href "${h[0].toLowerCase()}"` : null;
      }
      const st = [];
      if (pressed === 'true') st.push('pressed');
      if (el.getAttribute('aria-selected') === 'true') st.push('selected');
      if (el.getAttribute('aria-expanded') === 'true') st.push('expanded');
      if (el.getAttribute('aria-checked') === 'true' || el.checked === true) st.push('checked');
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') st.push('disabled');
      if (el.getAttribute('aria-invalid') === 'true') st.push('invalid');
      if (el.hasAttribute('aria-current') && el.getAttribute('aria-current') !== 'false') st.push('current');
      for (const a of ['data-state', 'data-status', 'data-severity', 'data-level']) if (el.getAttribute(a)) st.push(el.getAttribute(a).toLowerCase());
      for (const c of tokens(el)) if (SEVERITY.test(c)) st.push(c.toLowerCase());
      const state = [...new Set(st)].sort().join('+') || 'normal';
      const landmarkEl = el.closest('header, nav, main, aside, footer, form, [role="dialog"], [role="region"], [role="toolbar"], [role="tablist"], [role="menu"]');
      const landmark = landmarkEl ? (landmarkEl.getAttribute('role') || landmarkEl.tagName.toLowerCase()) : 'body';
      const parent = el.parentElement;
      const parentSig = parent ? parent.tagName.toLowerCase() + (pattern(parent) ? '.' + pattern(parent) : '') : '';
      const key = [landmark, parentSig, role, pattern(el), excluded ? 'EXCLUDED' : ''].join('|');
      const r = el.getBoundingClientRect();
      const { locator, ambiguous } = locatorFor(o);
      const amb = ambiguous > 1 ? { ambiguous } : {};
      const member = { name, state, selector: selectorOf(el), box: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } };
      if (!classes.has(key)) classes.set(key, { role, landmark, signature: `${landmark} > ${parentSig} > ${role}${pattern(el) ? '.' + pattern(el) : ''}`, count: 0, states: {}, representatives: [], members: [], ...(excluded ? { excluded } : {}) });
      const c = classes.get(key);
      c.count++;
      c.states[state] = (c.states[state] || 0) + 1;
      if (!c.representatives.some((m) => m.state === state)) c.representatives.push({ ...member, ...amb, locator });
      if (c.members.length < 50) c.members.push({ name, state, ...amb, ...(ambiguous > 1 ? { locator } : {}) });
    }
    const list = [...classes.values()].slice(0, 200).map((c, i) => ({ id: `C${i + 1}`, ...c }));
    const ambiguousNames = all.filter((o) => countIn(o.role, o.name, false) > 1).length;
    return { controls: total, ambiguousControls: ambiguousNames, classes: list };
  }, { nameSrc: DESTRUCTIVE_NAME_SRC, hrefSrc: DESTRUCTIVE_HREF_SRC, toggleRoles: TOGGLE_ROLES });
  let volatileControls = 0;
  for (const cls of res.classes || []) {
    for (const rep of cls.representatives || []) {
      const v = detectVolatileBadgeName(rep.name);
      if (v.volatile) rep.volatileName = { baseName: v.baseName, suggestion: v.suggestion };
    }
    for (const m of cls.members || []) {
      const v = detectVolatileBadgeName(m.name);
      if (v.volatile) {
        m.volatileName = { baseName: v.baseName, suggestion: v.suggestion };
        volatileControls++;
      }
    }
  }
  return { ...res, volatileControls };
}

// ---------------------------------------------------------------------------
// CDP composited contrast audit
// ---------------------------------------------------------------------------
/**
 * Empty-state payload that keeps the API's shape: every array (at any depth) becomes [], objects keep
 * their keys, scalars are kept. `{ type: "FeatureCollection", features: [...] }` → `{ type: "FeatureCollection", features: [] }`.
 * A root array becomes []. A bare `[]` for every endpoint crashes apps on shape, not on emptiness.
 */
export function emptyShape(value) {
  if (Array.isArray(value)) return [];
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, emptyShape(v)]));
  return value;
}

const JSON_CT_RE = /application\/([\w.+-]+\+)?json/i;

/** Fulfil a routed request with its shape-preserving empty variant. Returns how it was stubbed. */
async function fulfillEmpty(route) {
  let resp;
  try { resp = await route.fetch({ timeout: 10000 }); } catch { resp = null; }
  if (resp && resp.ok() && JSON_CT_RE.test(resp.headers()['content-type'] || '')) {
    try {
      const body = await resp.json();
      await route.fulfill({ response: resp, json: emptyShape(body) });
      return Array.isArray(body) ? 'array' : 'shaped';
    } catch { /* unparsable JSON: fall through */ }
  } else if (resp && resp.ok()) {
    await route.fulfill({ response: resp }); // not JSON (asset, HTML, stream): pass through untouched
    return 'passthrough';
  }
  await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  return 'fallback';
}

/** Minimal PNG decoder (8-bit RGB/RGBA, non-interlaced — what Chromium screenshots emit). Zero deps. */

/** Dominant rendered background under a text box: most frequent pixel colour that is not ink-like. */
export function dominantBackground(img, fg) {
  const counts = new Map();
  for (let i = 0; i < img.px.length; i += img.bpp) {
    const key = (img.px[i] << 16) | (img.px[i + 1] << 8) | img.px[i + 2];
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const sorted = [...counts.entries()].sort((x, y) => y[1] - x[1]);
  for (const [key] of sorted) {
    const c = { r: (key >> 16) & 255, g: (key >> 8) & 255, b: key & 255, a: 1 };
    if (Math.abs(c.r - fg.r) + Math.abs(c.g - fg.g) + Math.abs(c.b - fg.b) > 48) return c;
  }
  return null;
}

/**
 * Composited contrast audit. DOMSnapshot blends only ANCESTOR backgrounds, so text painted over a
 * sibling layer (segmented-control thumbs, absolutely positioned pills, images) reads as a false
 * failure. Every failing sample is therefore re-checked against the rendered pixels under its text box.
 */
async function runCdpContrastAudit(cdp, fallbackBg, maxPixelChecks = 60, dpr = undefined) {
  const [snap, metrics] = await Promise.all([
    cdp.send('DOMSnapshot.captureSnapshot', {
      computedStyles: ['color', 'background-color', 'font-size', 'font-weight', 'opacity'],
      includeBlendedBackgroundColors: true,
      includeTextColorOpacities: true,
    }),
    cdp.send('Page.getLayoutMetrics').catch(() => null),
  ]);
  const cssW = metrics?.cssLayoutViewport?.clientWidth || metrics?.layoutViewport?.clientWidth || 0;
  const strings = snap.strings;
  const out = { wcagFail: 0, apcaFail: 0, checked: 0, pixelCleared: 0, unverified: 0, samples: [] };
  const judge = (fg, bg, isLarge) => {
    const ratio = wcagRatio(fg, bg);
    const lc = Math.abs(apcaLc(fg, bg));
    return { ratio, lc, wcagOk: ratio >= (isLarge ? 3.0 : 4.5), apcaOk: lc >= (isLarge ? 45 : 75) };
  };
  let pixelChecks = 0;
  for (const doc of snap.documents) {
    const layout = doc.layout;
    // Real Android Chrome returns DOMSnapshot layout.bounds in physical device pixels, while
    // Page.captureScreenshot clip expects CSS pixels; normalize via computeBoundScale.
    const rootW = layout.bounds?.[0]?.[2] || 0;
    const boundScale = computeBoundScale(rootW, cssW, dpr);
    const blended = layout.blendedBackgroundColors || [];
    const opacities = layout.textColorOpacities || [];
    for (let i = 0; i < layout.nodeIndex.length; i++) {
      const textIdx = layout.text[i];
      if (textIdx === -1 || textIdx === undefined || !strings[textIdx]?.trim()) continue;
      const st = layout.styles[i];
      let fg = parseRgb(strings[st[0]]);
      const rawBg = parseRgb(blended[i] !== undefined && blended[i] !== -1 ? strings[blended[i]] : strings[st[1]]);
      let bg = rawBg && rawBg.a > 0 ? blend(rawBg, fallbackBg) : fallbackBg;
      if (!fg || !bg) continue;
      if (opacities[i] !== undefined && opacities[i] < 1) fg = { ...fg, a: fg.a * opacities[i] };
      const fgRaw = fg;
      fg = blend(fgRaw, bg);
      out.checked++;
      const fontSize = parseFloat(strings[st[2]]) || 16;
      const fontWeight = parseInt(strings[st[3]], 10) || 400;
      const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
      let res = judge(fg, bg, isLarge);
      if (res.wcagOk && res.apcaOk) continue;

      // Pixel verification of the failure.
      let bgSource = 'snapshot';
      const [rx, ry, rw, rh] = layout.bounds?.[i] || [];
      const x = rx / boundScale, y = ry / boundScale, w = rw / boundScale, h = rh / boundScale;
      if (pixelChecks < maxPixelChecks && w >= 4 && h >= 4) {
        pixelChecks++;
        try {
          const shot = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x, y, width: w, height: h, scale: 1 }, captureBeyondViewport: true });
          const img = decodePng(Buffer.from(shot.data, 'base64'));
          const pxBg = img && dominantBackground(img, blend(fgRaw, { r: 255, g: 255, b: 255, a: 1 }));
          if (pxBg) {
            bg = pxBg;
            fg = blend(fgRaw, bg);
            res = judge(fg, bg, isLarge);
            bgSource = 'pixels';
          }
        } catch { /* keep snapshot verdict */ }
      } else {
        out.unverified++;
      }
      if (res.wcagOk && res.apcaOk) { out.pixelCleared++; continue; }
      if (!res.wcagOk) out.wcagFail++;
      if (!res.apcaOk) out.apcaFail++;
      if (out.samples.length < 8) out.samples.push({ text: strings[textIdx].trim().slice(0, 32), wcag: +res.ratio.toFixed(2), apcaLc: +res.lc.toFixed(1), fontSize, bgSource });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Focus obscuration (WCAG 2.4.11 AA hidden / 2.4.12 AAA partial) — 7x7 hit-test grid per Tab stop
// ---------------------------------------------------------------------------
async function runFocusObscurationProbe(page, maxTabs = 40) {
  const obscured = [];
  const seen = new Set();
  for (let step = 0; step < maxTabs; step++) {
    await page.keyboard.press('Tab');
    const result = await page.evaluate(async (nextId) => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      if (!el.dataset.auditUid) el.dataset.auditUid = String(nextId);
      // Let finite enter animations (fade/slide-in, focus scroll) settle so the hit-test sees final geometry.
      const finite = document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.getComputedTiming?.().iterations !== Infinity);
      await Promise.race([Promise.all(finite.map((a) => a.finished.catch(() => {}))), new Promise((r) => setTimeout(r, 1000))]);
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return { uid: el.dataset.auditUid, skip: true };
      // Full-bleed focus targets (map/chart <canvas>, viewport-sized app regions) always sit under floating chrome;
      // WCAG 2.4.11 fails only when the focused component is entirely hidden, which a flat % threshold cannot judge here.
      const visW = Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0));
      const visH = Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
      if (el.tagName === 'CANVAS' || visW * visH > 0.5 * innerWidth * innerHeight) return { uid: el.dataset.auditUid, skip: true };
      let occluded = 0;
      const occluders = new Map();
      const describe = (n) => {
        const host = n.closest('[role="dialog"],[role="region"],[role="menu"],[role="listbox"],[data-popover],header,nav,aside,footer') || n;
        const cls = String(host.className?.baseVal ?? host.className ?? '').trim().split(/\s+/).filter((c) => c && !/[:\[]/.test(c)).slice(0, 3).join('.');
        const role = host.getAttribute?.('role');
        return `${host.tagName.toLowerCase()}${role ? `[role=${role}]` : ''}${cls ? '.' + cls : ''} "${(host.getAttribute?.('aria-label') || n.textContent || '').trim().slice(0, 40)}"`;
      };
      for (let gx = 0; gx < 7; gx++) for (let gy = 0; gy < 7; gy++) {
        const x = rect.left + ((gx + 0.5) / 7) * rect.width;
        const y = rect.top + ((gy + 0.5) / 7) * rect.height;
        if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) { occluded++; continue; }
        const top = document.elementFromPoint(x, y);
        if (top && !el.contains(top) && !top.contains(el)) {
          occluded++;
          const k = describe(top);
          occluders.set(k, (occluders.get(k) || 0) + 1);
        }
      }
      const coveredBy = [...occluders.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'viewport edge';
      return { uid: el.dataset.auditUid, label: `${el.tagName}:${el.id || el.textContent?.trim().slice(0, 24)}`, frac: occluded / 49, coveredBy };
    }, step + 1);
    if (!result || seen.has(result.uid)) break; // wrapped around
    seen.add(result.uid);
    // level 'hidden' (every one of the 49 hit-test points covered) fails WCAG 2.4.11 AA (P0);
    // 'partial' (some covered) fails only 2.4.12 AAA (P2). score-evidence.mjs maps the levels.
    if (!result.skip && result.frac > 0) obscured.push({ element: result.label, occludedPct: Math.round(result.frac * 100), level: result.frac >= 1 ? 'hidden' : 'partial', coveredBy: result.coveredBy });
  }
  return obscured;
}

// ---------------------------------------------------------------------------
// Forced pseudo-state probe (CDP CSS.forcePseudoState) — runs AFTER screenshots.
// ---------------------------------------------------------------------------
const STATE_PROPS = ['outline-style', 'outline-width', 'outline-color', 'outline-offset', 'box-shadow', 'background-color',
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color', 'border-top-width',
  'color', 'text-decoration-line', 'filter', 'transform', 'opacity'];

function visualSignature(styleArr) {
  const s = Object.fromEntries(styleArr.filter((p) => STATE_PROPS.includes(p.name)).map((p) => [p.name, p.value]));
  if (s['outline-style'] === 'none' || parseFloat(s['outline-width']) === 0) {
    delete s['outline-color']; delete s['outline-offset']; delete s['outline-width'];
  }
  return JSON.stringify(s);
}

async function runPseudoStateProbe(page, cdp, limit = 20) {
  await page.evaluate(() => { document.activeElement?.blur?.(); });
  await page.mouse.move(0, 0);
  // Computed style returns the transition START value right after a forced state change, so a
  // `transition: background .15s` hover/focus rule would read as "no visible change". Freeze
  // transitions for this probe (screenshots were already taken, so captures are unaffected).
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; transition-duration: 0s !important; }' });
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await cdp.send('DOM.querySelectorAll', {
    nodeId: root.nodeId,
    selector: 'a[href], button:not([disabled]), input:not([type="hidden"]):not([disabled]), select, textarea, [role="button"], [tabindex]:not([tabindex="-1"])',
  });
  const noFocus = [];
  const noHover = [];
  let checked = 0;
  for (const nodeId of nodeIds) {
    if (checked >= limit) break;
    try { await cdp.send('DOM.getBoxModel', { nodeId }); } catch { continue; } // not rendered
    const { node } = await cdp.send('DOM.describeNode', { nodeId });
    const attrs = Object.fromEntries((node.attributes || []).reduce((acc, v, i, a) => (i % 2 ? acc : [...acc, [v, a[i + 1]]]), []));
    const cls = (attrs.class || '').trim().split(/\s+/).filter((c) => c && !c.includes(':') && !c.includes('[')).slice(0, 2);
    const label = `${node.localName}${attrs.id ? '#' + attrs.id : ''}${cls.map((c) => '.' + c).join('')}${attrs['aria-label'] ? `[aria-label="${attrs['aria-label'].slice(0, 24)}"]` : ''}`;
    checked++;
    const base = visualSignature((await cdp.send('CSS.getComputedStyleForNode', { nodeId })).computedStyle);
    for (const pseudo of ['focus-visible', 'hover']) {
      if (pseudo === 'hover' && !['a', 'button'].includes(node.localName) && attrs.role !== 'button') continue;
      try {
        await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [pseudo] });
        const forced = visualSignature((await cdp.send('CSS.getComputedStyleForNode', { nodeId })).computedStyle);
        if (forced === base) (pseudo === 'hover' ? noHover : noFocus).push(label);
      } finally {
        await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] }).catch(() => {});
      }
    }
  }
  const defects = [];
  if (noFocus.length) defects.push({ id: 'STATE-FOCUS', severity: 'P0', selector: 'interactive:focus-visible', count: noFocus.length, samples: noFocus.slice(0, 5),
    detail: `${noFocus.length}/${checked} interactive element(s) show no visible change under forced :focus-visible (verify rings drawn by ::after or a :focus-within parent): ${noFocus.slice(0, 3).join(', ')}` });
  if (noHover.length) defects.push({ id: 'STATE-HOVER', severity: 'P3', selector: 'interactive:hover', count: noHover.length, samples: noHover.slice(0, 5),
    detail: `${noHover.length} link/button(s) show no visible :hover change (info only)` });
  return { checked, defects };
}

// ---------------------------------------------------------------------------
async function gotoSettled(page, url) {
  await page.goto(url, { waitUntil: 'load', timeout: 45000 });
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  await page.evaluate(() => document.fonts?.ready);
}

async function main() {
  const pw = req('playwright');
  const { chromium } = pw;
  const axeMod = req('@axe-core/playwright');
  const AxeBuilder = axeMod.default ?? axeMod.AxeBuilder ?? axeMod;
  await fs.mkdir(outDir, { recursive: true });
  const session = await readSession();
  const mobileOpts = resolveMobileOptions(mobileFlags, session.data);
  const report = {
    url: targetUrl,
    timestamp: new Date().toISOString(),
    clock: clockLabel(clock.iso),
    mobileEngine: mobileOpts.device ? 'android-cdp' : mobileOpts.mobileEngine,
    engines: [],
    safety: null,
    toolStatus: {},
    viewports: {},
    states: {},
  };
  const status = (key, value, reason) => { report.toolStatus[key] = reason ? `${value} (${reason})` : value; };

  let webkitInstalled = false;
  if (!mobileOpts.device && (mobileOpts.mobileEngine === 'webkit' || mobileOpts.mobileEngine === 'both')) {
    const wk = await webkitStatus(pw);
    webkitInstalled = wk.installed;
    if (!wk.installed) {
      console.error(`[probe-matrix] WARN: WebKit is not installed (${wk.reason || 'binary missing'}); degrading gracefully to Chromium. Install with:\n  ${webkitInstallHint(SKILL_DIR)}`);
      status('mobile-webkit', WEBKIT_SKIPPED);
    }
  }

  const viewports = planViewports({ mobileEngine: mobileOpts.mobileEngine, webkit: webkitInstalled, device: mobileOpts.device });
  const needsChromium = viewports.some((v) => v.engine === 'chromium');
  const needsWebkit = viewports.some((v) => v.engine === 'webkit');
  const target = classifyTarget(targetUrl);
  const mutationsAllowed = target.kind === 'LOCAL' || allowNonLocal;
  const safety = { target: target.kind, host: target.host, mutations: mutationsAllowed ? (target.kind === 'LOCAL' ? 'enabled (LOCAL)' : 'enabled (--allow-non-local)') : 'SKIPPED (NON-LOCAL, read-only probe)' };
  report.safety = safety;
  if (!mutationsAllowed) {
    console.error(`[probe-matrix] WARN: ${redactUrl(targetUrl)} is NON-LOCAL (${target.reason}). Running read-only probes only; ` +
      'RTL/i18n mutation and mocked empty/500 states are SKIPPED. Re-run with --allow-non-local only if the user explicitly consented.');
  }

  let bridge = null;
  let browser = null;
  let webkitBrowser = null;
  const enginesUsed = new Set();
  const layoutBoxes = {}; // → boxes.json (kept out of probe.json so agents can read probe.json cheaply)
  const inventory = {};   // → inventory.json (equivalence classes for smoke-spec.mjs)

  try {
    if (mobileOpts.device) {
      try {
        bridge = await openDeviceBridge({
          url: targetUrl,
          android: mobileOpts.android,
          cdp: mobileOpts.cdp,
          serial: mobileOpts.serial,
          chromium,
          log: (m) => console.error(`[probe-matrix] ${m}`),
        });
        status('android-cdp', 'CONNECTED', bridge.serial || redactUrl(bridge.cdpUrl));
      } catch (err) {
        console.error(`[probe-matrix] ERROR: ${formatBridgeError(err)}`);
        process.exitCode = 1;
        return;
      }
    }
    if (needsChromium || mutationsAllowed) browser = await chromium.launch();
    if (needsWebkit) webkitBrowser = await pw.webkit.launch();

    for (const vp of viewports) {
      const isAndroid = vp.engine === 'android-cdp';
      const isWebkit = vp.engine === 'webkit';
      enginesUsed.add(vp.engine);
      let context = null;
      let page = null;
      try {
        if (isAndroid) {
          page = await bridge.newPage();
          await applyClock(page, clock.iso);
        } else {
          const engBrowser = isWebkit ? webkitBrowser : browser;
          context = await engBrowser.newContext({ ...contextOptions(vp), serviceWorkers: 'block' });
          page = await context.newPage();
          await applyClock(context, clock.iso);
        }
        const consoleErrors = []; const pageErrors = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));
        page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

        await gotoSettled(page, targetUrl);
        await page.evaluate(async () => {
          window.scrollTo(0, document.body.scrollHeight);
          await new Promise((r) => setTimeout(r, 150));
          window.scrollTo(0, 0);
        });

        const { context: vpContext } = await readContext(page, vp);
        const secureContext = isAndroid ? await collectSecureContext(page) : null;
        if (secureContext) report.secureContext = secureContext;
        const shotOpts = { path: path.join(outDir, `${vp.name}.png`), animations: 'disabled', caret: 'hide' };
        if (vpContext.deviceScaleFactor > 1) shotOpts.scale = 'css';

        // 1) Screenshots first (viewport-sized, never fullPage) — before any forced state / mutation.
        await page.screenshot(shotOpts);

        // 2) Read-only checks.
        const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
        const invariants = await runLayoutInvariants(page, vp);
        if (vp.isMobile && MOBILE_CHECK_SET.size) {
          invariants.defects = invariants.defects.filter((d) => !MOBILE_CHECK_SET.has(d.id));
        }
        const checksToRun = [...REST_CHECKS, ...(vp.isMobile ? MOBILE_CHECKS : [])];
        invariants.defects.push(...(await runPageChecks(page, {
          checks: checksToRun,
          isMobile: vp.isMobile,
          hasTouch: vp.hasTouch,
          engine: vp.engine,
        })).defects);
        if (vp.name === 'desktop' || vp.name === 'mobile') inventory[vp.name] = await collectInventory(page);
        const docBg = parseRgb(await page.evaluate(() => {
          const b = getComputedStyle(document.body).backgroundColor;
          return /rgba\(0, 0, 0, 0\)|transparent/.test(b) ? getComputedStyle(document.documentElement).backgroundColor : b;
        }));
        const fallbackBg = docBg && docBg.a > 0 ? { ...docBg, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };

        let cdp = null;
        let contrast;
        if (isWebkit) {
          contrast = noCdpContrast('webkit');
        } else {
          const cdpCtx = isAndroid ? bridge.context : context;
          cdp = await cdpCtx.newCDPSession(page).catch(() => null);
          contrast = cdp ? await runCdpContrastAudit(cdp, fallbackBg, 60, vpContext.deviceScaleFactor) : noCdpContrast(vp.engine);
        }

        // 3) Interaction probes (focus moves, forced pseudo states) after screenshots.
        const focusObscured = ['desktop', 'mobile', 'landscape', 'mobile-webkit'].includes(vp.name) ? await runFocusObscurationProbe(page) : [];
        let pseudo = null;
        if (vp.name === 'desktop' && cdp) {
          pseudo = await runPseudoStateProbe(page, cdp);
          invariants.defects.push(...pseudo.defects);
        }

        // 4) Tier 2 dynamic browser-chrome shrink + soft-keyboard crush passes (mobile only, no extra navigation).
        let tier2 = null;
        if (vp.tier2) {
          const passCdp = isAndroid ? cdp : null;
          const dyn = await dynamicChromePass(page, vpContext, runPageChecks, { cdp: passCdp, engine: vp.engine });
          invariants.defects.push(...dyn.defects);
          const kbd = await softKeyboardPass(page, vpContext, runPageChecks, { cdp: passCdp, engine: vp.engine });
          invariants.defects.push(...kbd.defects);
          tier2 = {
            dynamicChrome: { height: dyn.height, ms: dyn.ms, defects: dyn.defects.length, ...(dyn.error ? { error: dyn.error } : {}) },
            softKeyboard: kbd.ran
              ? { ran: true, height: kbd.height, inputs: kbd.inputs, ms: kbd.ms, defects: kbd.defects.length, ...(kbd.error ? { error: kbd.error } : {}) }
              : { ran: false, ms: kbd.ms, defects: 0 },
          };
        }

        // 5) Destructive stress check last: RTL + ~35% pseudo-i18n string expansion (mobile only).
        if (vp.name === 'mobile' && !mutationsAllowed) status('rtlStress', 'SKIPPED', 'NON-LOCAL target');
        if (vp.name === 'mobile' && mutationsAllowed) {
          status('rtlStress', 'PASS');
          const rtlOverflow = await page.evaluate(() => {
            const overflows = () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
            if (overflows()) return false; // already reported as LAY-OVERFLOW
            document.documentElement.dir = 'rtl';
            for (const el of document.querySelectorAll('button, a, label, th, h1, h2, h3, h4, [role="tab"], [role="button"]')) {
              if (el.childElementCount === 0 && el.textContent?.trim()) {
                const t = el.textContent.trim();
                el.textContent = `${t} ${'ẍ'.repeat(Math.max(2, Math.ceil(t.length * 0.35)))}`;
              }
            }
            return overflows();
          });
          if (rtlOverflow) status('rtlStress', 'FAIL', 'MC-06');
          if (rtlOverflow) invariants.defects.push({ id: 'MC-06', severity: 'P2', selector: 'i18n', detail: 'Horizontal overflow under RTL + ~35% string expansion' });
        }

        if (cdp) await cdp.detach().catch(() => {});
        report.viewports[vp.name] = {
          screenshot: shotOpts.path,
          context: vpContext,
          ...(secureContext ? { secureContext } : {}),
          consoleErrors: consoleErrors.slice(0, 5),
          pageErrors: pageErrors.slice(0, 5),
          axeIncomplete: axe.incomplete.length,
          axeViolations: axe.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length })),
          contrast,
          focusObscured,
          ...(pseudo ? { pseudoStateChecked: pseudo.checked } : {}),
          ...(tier2 ? { tier2 } : {}),
          ...invariants,
        };
        layoutBoxes[vp.name] = {
          cssWidth: vpContext.width,
          cssHeight: vpContext.height,
          deviceScaleFactor: vpContext.deviceScaleFactor,
          boxes: invariants.boxes,
          masks: invariants.masks,
        };
        delete report.viewports[vp.name].boxes;
        delete report.viewports[vp.name].masks;
        if (isWebkit && vp.name === 'mobile-webkit') status('mobile-webkit', 'PASS', 'WebKit iPhone Safari');
      } finally {
        if (isAndroid && page) await bridge.closePage(page);
        else if (context) await context.close();
      }
    }

    // Synthetic non-happy-path states (desktop). Only judged when the API mock was actually hit.
    for (const mode of ['empty', 'error']) {
      if (!mutationsAllowed) {
        report.states[mode] = { skipped: 'NON-LOCAL target: mocked API states need --allow-non-local', routeHits: 0, defects: [] };
        status(`state-${mode}`, 'SKIPPED', 'NON-LOCAL target');
        continue;
      }
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
      await applyClock(context, clock.iso);
      const page = await context.newPage();
      const pageErrors = [];
      let routeHits = 0;
      const stubKinds = {};
      page.on('pageerror', (e) => pageErrors.push(e.message));
      await page.route(apiGlob, async (route) => {
        routeHits++;
        if (mode === 'empty') {
          const kind = await fulfillEmpty(route);
          stubKinds[kind] = (stubKinds[kind] || 0) + 1;
          return;
        }
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Simulated 500"}' });
      });
      await gotoSettled(page, targetUrl);
      const shotPath = path.join(outDir, `state-${mode}.png`);
      await page.screenshot({ path: shotPath, animations: 'disabled', caret: 'hide' });
      const liveRegionCount = await page.locator('[aria-live], [role="alert"], [role="status"]').count();
      const defects = [];
      if (routeHits > 0) {
        if (pageErrors.length) defects.push({ id: 'STATE-CRASH', severity: 'P1', selector: `state:${mode}`, detail: `Uncaught exception when API returns ${mode === 'empty' ? `empty data (shape-preserving stub: ${JSON.stringify(stubKinds)})` : 'HTTP 500'}: ${pageErrors[0]}`.slice(0, 200) });
        if (mode === 'error' && liveRegionCount === 0) defects.push({ id: 'STATE-ERROR-ANNOUNCE', severity: 'P2', selector: 'state:error', detail: 'API failure renders no aria-live / role="alert" region' });
      }
      status(`state-${mode}`, routeHits === 0 ? 'INCONCLUSIVE' : defects.length ? 'FAIL' : 'PASS',
        routeHits === 0 ? `no request matched --api-glob ${apiGlob}` : defects.map((d) => d.id).join(', '));
      report.states[mode] = { screenshot: shotPath, routeHits, ...(mode === 'empty' ? { stubKinds } : {}), uncaughtErrors: pageErrors.length, liveRegionCount, defects };
      await context.close();
    }

    // Fault-injection scenarios (--faults <path|offline>).
    if (faultFlag.faults) {
      report.faults = {};
      if (!mutationsAllowed) {
        console.error('[probe-matrix] WARN: --faults SKIPPED on NON-LOCAL target without --allow-non-local.');
        status('faults', 'SKIPPED', 'NON-LOCAL target: --faults needs --allow-non-local');
      } else {
        const scenarios = await loadFaultManifest(faultFlag.faults);
        for (const sc of scenarios) {
          const vpName = sc.viewport && ['desktop', 'tablet', 'mobile', 'reflow320', 'landscape'].includes(sc.viewport) ? sc.viewport : 'desktop';
          const vpProfile = viewports.find((v) => v.name === vpName && v.engine === 'chromium') || { width: vpName === 'mobile' ? 390 : 1440, height: vpName === 'mobile' ? 844 : 900, isMobile: vpName === 'mobile', hasTouch: vpName === 'mobile', engine: 'chromium' };
          const safeId = sc.id.replace(/[^A-Za-z0-9_-]/g, '_');
          const context = await browser.newContext({ ...contextOptions(vpProfile), serviceWorkers: 'block' });
          await applyClock(context, clock.iso);
          const page = await context.newPage();
          const pageErrors = [], consoleErrors = [];
          page.on('pageerror', (e) => pageErrors.push(e.message));
          page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
          let routeHandle = null, netHandle = null;
          try {
            routeHandle = await applyFaultRoutes(page, sc.routes);
            if (sc.network === 'slow-3g') netHandle = await applyFaultNetwork(page, context, sc.network);
            const urlToVisit = sc.url ? new URL(sc.url, targetUrl).href : targetUrl;
            await gotoSettled(page, urlToVisit).catch((e) => pageErrors.push(`goto: ${e.message}`));
            if (sc.network === 'offline') netHandle = await applyFaultNetwork(page, context, sc.network);
            if (sc.settleMs > 0) await page.waitForTimeout(sc.settleMs);
            const shotPath = path.join(outDir, `fault-${safeId}.png`);
            await page.screenshot({ path: shotPath, animations: 'disabled', caret: 'hide', ...(vpProfile.deviceScaleFactor > 1 ? { scale: 'css' } : {}) });
            const checksToRun = [...FAULT_CHECKS, ...REST_CHECKS, ...(vpProfile.isMobile ? MOBILE_CHECKS : [])];
            const res = await runPageChecks(page, {
              checks: checksToRun,
              isMobile: !!vpProfile.isMobile,
              hasTouch: !!vpProfile.hasTouch,
              engine: vpProfile.engine || 'chromium',
            });
            const defects = (res?.defects || []).map((d) => ({ ...d, domain: d.domain || (FAULT_CHECKS.includes(d.id) ? 'STATES' : undefined) }));
            report.faults[sc.id] = {
              label: sc.label,
              network: sc.network,
              viewport: vpName,
              routeHits: routeHandle.totalHits,
              screenshot: shotPath,
              pageErrors: pageErrors.slice(0, 5),
              consoleErrors: consoleErrors.slice(0, 5),
              defects,
            };
            status(`fault-${sc.id}`, defects.length ? 'FAIL' : 'PASS', defects.length ? [...new Set(defects.map((d) => d.id))].join(', ') : undefined);
          } finally {
            if (netHandle) await netHandle.cleanup();
            if (routeHandle) await routeHandle.cleanup();
            await context.close().catch(() => {});
          }
        }
      }
    }
  } finally {
    if (bridge) await bridge.close();
    if (webkitBrowser) await webkitBrowser.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }

  report.engines = [...enginesUsed];
  const vps = Object.values(report.viewports);
  const axeFails = vps.reduce((n, v) => n + v.axeViolations.length, 0);
  status('axe', axeFails ? 'FAIL' : 'PASS', axeFails ? `${axeFails} violation(s)` : undefined);
  const pixel = vps.reduce((n, v) => n + (v.contrast.unverified || 0), 0);
  status('contrast', vps.some((v) => v.contrast.wcagFail || v.contrast.apcaFail) ? 'FAIL' : pixel ? 'INCONCLUSIVE' : 'PASS', pixel ? `${pixel} sample(s) unverifiable` : undefined);
  const focusLevels = [...new Set(vps.flatMap((v) => v.focusObscured.map((o) => o.level)))].sort();
  status('focusObscured', focusLevels.length ? 'FAIL' : 'PASS', focusLevels.length ? focusLevels.map((l) => (l === 'hidden' ? 'hidden: WCAG 2.4.11 AA' : 'partial: WCAG 2.4.12 AAA')).join(', ') : undefined);

  const fullPath = path.join(outDir, 'probe.json');
  await fs.writeFile(fullPath, JSON.stringify(redactDeep(report), null, 2));
  await fs.writeFile(path.join(outDir, 'boxes.json'), JSON.stringify(redactDeep(layoutBoxes)));
  await fs.writeFile(path.join(outDir, 'inventory.json'), JSON.stringify(redactDeep({ url: targetUrl, viewports: inventory }), null, 2));
  const compact = Object.fromEntries(Object.entries(report.viewports).map(([k, v]) => [k, {
    engine: v.context?.engine, defects: v.defects.map((d) => d.id), axe: v.axeViolations.length, wcagFail: v.contrast.wcagFail, apcaFail: v.contrast.apcaFail,
    focusObscured: v.focusObscured.length, pageErrors: v.pageErrors.length,
  }]));
  const states = Object.fromEntries(Object.entries(report.states).map(([k, s]) => [k, { routeHits: s.routeHits, defects: s.defects.map((d) => d.id) }]));
  const inv = Object.fromEntries(Object.entries(inventory).map(([k, v]) => [k, { controls: v.controls, classes: v.classes.length, excluded: v.classes.filter((c) => c.excluded).length, ambiguous: v.ambiguousControls, volatile: v.volatileControls || 0 }]));
  const faultsSummary = report.faults ? Object.fromEntries(Object.entries(report.faults).map(([k, f]) => [k, { network: f.network, routeHits: f.routeHits, defects: f.defects.map((d) => d.id) }])) : undefined;
  console.log(JSON.stringify(redactDeep({ probeFile: fullPath, screenshotsDir: outDir, clock: report.clock, mobileEngine: report.mobileEngine, engines: report.engines, ...(report.secureContext ? { secureContext: report.secureContext } : {}), safety, toolStatus: report.toolStatus, inventory: inv, viewports: compact, states, ...(faultsSummary ? { faults: faultsSummary } : {}) }), null, 2));
}

if (IS_MAIN) main().catch((err) => { console.error(err); process.exit(1); });
