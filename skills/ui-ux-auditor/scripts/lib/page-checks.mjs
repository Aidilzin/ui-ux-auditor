/**
 * In-page layout checks shared by probe-matrix.mjs (resting page) and smoke-spec.mjs (post-click states).
 *
 * Scoping rule: everything that runs in the browser is either
 *   - a PURE HELPER below (exported, unit-tested in Node, no references to module scope or to each other), or
 *   - the self-contained `inPage(opts, h)` function, which may only use its arguments and browser globals.
 * `pageScript()` stringifies both into one expression `(inPage)(opts, { helper: function … })`, so nothing
 * depends on closures that would not survive page.evaluate serialization.
 *
 * Checks (opts.mode = 'checks', opts.checks = [...ids]):
 *   TYP-CLIP, LAY-COLLIDE      (moved verbatim from probe-matrix runLayoutInvariants)
 *   LAY-DEADSPACE              floating chrome bars mostly empty on one side
 *   IA-BURIED-SIBLINGS         one child floods a scrollable panel, siblings buried below the fold
 *   CX-EMOJI-OVERUSE           system/colored emojis used as primary UI iconography
 *   TYP-WALL-OF-TEXT           raw unstructured or ALL-CAPS text walls inside panels/alerts
 *   MAP-MARKER-QUALITY         DOM map marker badge contrast, overflow, and teardrop anchoring
 *   MOB-* (mobile/touch only)  MOB-INPUT, MOB-VIEWPORT-HEIGHT, MOB-KEYBOARD-OCCLUDE,
 *                              MOB-HOVERONLY, MOB-TOUCH-ACTION, MOB-VIEWPORT-ZOOM
 * Measurement modes used by smoke-spec --run: 'bars', 'panel-tag', 'panel-measure', 'settle', 'active'.
 */

// ---------------------------------------------------------------------------
// Pure helpers (Node-testable; stringified into the page)
// ---------------------------------------------------------------------------

/**
 * Union coverage of [start, end] intervals clipped to [from, to].
 * @returns {{ covered:number, fraction:number, leftGap:number, rightGap:number, largestGap:number }}
 */
export function intervalCoverage(intervals, from, to) {
  const width = to - from;
  if (!(width > 0)) return { covered: 0, fraction: 0, leftGap: 0, rightGap: 0, largestGap: 0 };
  const list = intervals
    .map(([a, b]) => [Math.max(from, Math.min(a, b)), Math.min(to, Math.max(a, b))])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  if (!list.length) return { covered: 0, fraction: 0, leftGap: width, rightGap: width, largestGap: width };
  let covered = 0, curA = list[0][0], curB = list[0][1], largestGap = list[0][0] - from;
  for (let i = 1; i < list.length; i++) {
    const [a, b] = list[i];
    if (a <= curB) { curB = Math.max(curB, b); continue; }
    covered += curB - curA;
    largestGap = Math.max(largestGap, a - curB);
    curA = a; curB = b;
  }
  covered += curB - curA;
  const leftGap = list[0][0] - from;
  const rightGap = to - Math.max(...list.map((x) => x[1]));
  largestGap = Math.max(largestGap, rightGap);
  return { covered, fraction: covered / width, leftGap, rightGap, largestGap };
}

/**
 * Group boxes into visual rows: a box joins a row when it vertically overlaps the row band by more than half
 * of the smaller height. Returns rows (arrays of input indices), top to bottom, each sorted left to right.
 */
export function groupRows(rects) {
  const order = rects.map((r, i) => i).sort((a, b) => rects[a].top - rects[b].top || rects[a].left - rects[b].left);
  const rows = [];
  for (const i of order) {
    const r = rects[i];
    const h = Math.max(1, r.bottom - r.top);
    const row = rows.find((w) => {
      const overlap = Math.min(w.bottom, r.bottom) - Math.max(w.top, r.top);
      return overlap > 0.5 * Math.min(h, Math.max(1, w.bottom - w.top));
    });
    if (row) { row.items.push(i); row.top = Math.min(row.top, r.top); row.bottom = Math.max(row.bottom, r.bottom); }
    else rows.push({ top: r.top, bottom: r.bottom, items: [i] });
  }
  return rows.sort((a, b) => a.top - b.top).map((w) => w.items.sort((a, b) => rects[a].left - rects[b].left));
}

/** Separator indices that sit first or last in their row (a divider stranded by wrapping). */
export function strandedSeparators(rows, isSep) {
  const out = [];
  for (const row of rows) {
    if (!row.length) continue;
    const first = row[0], last = row[row.length - 1];
    if (isSep[first]) out.push(first);
    if (last !== first && isSep[last]) out.push(last);
  }
  return out;
}

/** PERF-INTERACTION severity for the worst UI-triggered long animation frame. */
export function perfSeverity(ms) {
  if (!(ms >= 150)) return null;
  return ms > 300 ? 'P1' : 'P2';
}

/** How far a panel jumped between two boxes ({ top, left }). */
export function panelShift(before, after) {
  if (!before || !after) return 0;
  return Math.max(Math.abs(after.top - before.top), Math.abs(after.left - before.left));
}

/** Overlap of two boxes ({ left, top, right, bottom }), or null below minPx in either axis. */
export function boxOverlap(a, b, minPx) {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w >= minPx && h >= minPx ? { width: w, height: h } : null;
}

/** Extract system/colored emoji glyphs from UI text (excludes benign legal symbols ©/®/™). */
export function extractEmojis(text) {
  const matches = String(text || '').match(/\p{Extended_Pictographic}/gu) || [];
  return matches.filter((ch) => !/^[©®™]$/.test(ch));
}

/** Detect raw unstructured or ALL-CAPS text walls inside dialogs, alerts, or drawers. */
export function analyzeTextWall({ text, lineCount = 0, hasStructure = false }) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return { wall: false, reason: null, words: 0, capsRatio: 0 };
  const words = clean.split(/\s+/).filter(Boolean).length;
  const letters = clean.replace(/[^A-Za-z]/g, '');
  const upper = letters.replace(/[^A-Z]/g, '').length;
  const capsRatio = letters.length ? upper / letters.length : 0;
  if ((words >= 15 || letters.length >= 80) && capsRatio > 0.7) {
    return { wall: true, reason: `ALL-CAPS text block (${words} words, ${Math.round(capsRatio * 100)}% uppercase)`, words, capsRatio };
  }
  if (!hasStructure && (words > 100 || (lineCount > 5 && words >= 45))) {
    return { wall: true, reason: `unstructured text block (${words} words, ~${Math.round(lineCount)} lines, no headings/lists/badges)`, words, capsRatio };
  }
  return { wall: false, reason: null, words, capsRatio };
}

/** Validate map marker badge contrast, rim overflow, and teardrop bottom-tip anchoring. */
export function checkMarkerBadge({ contrastRatio = null, overflowPx = 0, isTeardrop = false, hasBottomAnchor = true }) {
  const issues = [];
  if (typeof contrastRatio === 'number' && contrastRatio < 4.5) issues.push(`badge contrast ${contrastRatio.toFixed(2)}:1 < 4.5:1`);
  if (overflowPx > 4) issues.push(`floating badge overflows marker by ${Math.round(overflowPx)}px`);
  if (isTeardrop && !hasBottomAnchor) issues.push('teardrop pin is not bottom-anchored');
  return { ok: issues.length === 0, issues };
}

/**
 * Parse a `<meta name="viewport">` content attribute and detect pinch-zoom locks.
 * Flags `user-scalable=no|0|false` or numeric `maximum-scale < 2`.
 * @returns {{ hasUserScalableNo:boolean, maxScale:number|null, zoomLocked:boolean, issues:string[], directives:Record<string,string> }}
 */
export function parseViewportMeta(content) {
  const raw = String(content || '').trim();
  const directives = {};
  const issues = [];
  let hasUserScalableNo = false;
  let maxScale = null;
  if (raw) {
    for (const part of raw.split(/[,;]+/)) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim().toLowerCase();
      const val = part.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '').toLowerCase();
      if (!key) continue;
      directives[key] = val;
      if (key === 'user-scalable' && (val === 'no' || val === '0' || val === 'false')) {
        hasUserScalableNo = true;
        issues.push(`user-scalable=${val}`);
      } else if (key === 'maximum-scale') {
        const num = Number(val);
        if (Number.isFinite(num)) {
          maxScale = num;
          if (num < 2) issues.push(`maximum-scale=${val} (< 2)`);
        }
      }
    }
  }
  return { hasUserScalableNo, maxScale, zoomLocked: hasUserScalableNo || (maxScale !== null && maxScale < 2), issues, directives };
}

/** True when CSS declaration text includes a dynamic/small/large viewport unit, -webkit-fill-available, or safe-area inset. */
export function hasModernViewportUnit(cssText) {
  return /\b\d+(?:\.\d+)?(?:dvh|svh|lvh|dvb|svb|lvb)\b|-webkit-fill-available|safe-area-inset-/i.test(String(cssText || ''));
}

/** True when CSS declaration text sizes height/min-height/max-height using static `100vh`. */
export function usesFullViewportVh(cssText) {
  return /(?:^|;|\s)(?:min-|max-)?height\s*:\s*[^;]*\b100vh\b/i.test(String(cssText || ''));
}

/** True when an element is a text-entry control susceptible to iOS auto-zoom or soft-keyboard occlusion. */
export function isTextEntryInput(tagName, type = 'text', isContentEditable = false) {
  if (isContentEditable) return true;
  const tag = String(tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  const t = String(type || 'text').trim().toLowerCase();
  return !['hidden', 'checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'image', 'file', 'color'].includes(t);
}

/** Check touch-action and overscroll-behavior guards for horizontal scrollers, interactive canvases/maps, and drawers. */
export function hasTouchActionGuard(kind, touchAction = 'auto', overscrollX = 'auto', overscrollY = 'auto') {
  const issues = [];
  const ta = String(touchAction || 'auto').trim().toLowerCase();
  const ox = String(overscrollX || 'auto').trim().toLowerCase();
  const oy = String(overscrollY || 'auto').trim().toLowerCase();
  const hasTa = ta !== '' && ta !== 'auto';
  const hasOx = ox === 'contain' || ox === 'none';
  const hasOy = oy === 'contain' || oy === 'none';
  if (kind === 'hscroll') {
    if (!hasTa || !/\b(pan-x|pan-y|none|manipulation)\b/.test(ta)) issues.push(`touch-action: ${ta || 'auto'}`);
    if (!hasOx && !hasOy) issues.push(`overscroll-behavior: ${ox || 'auto'}`);
  } else if (kind === 'canvas' || kind === 'map') {
    if (!hasTa || !/\b(pan-x|pan-y|none|manipulation)\b/.test(ta)) issues.push(`touch-action: ${ta || 'auto'}`);
  } else if (kind === 'drawer') {
    if (!hasOy) issues.push(`overscroll-behavior-y: ${oy || 'auto'}`);
  }
  return issues;
}

/**
 * Detect whether an overlay/modal/sheet collapsed significantly in width under soft-keyboard shrink.
 * Only flags overlays whose baseline width is >= 180px and shrunk width < baseline * (1 - threshold).
 * @returns {{ collapsed:boolean, shrinkPct:number, ratio:number }}
 */
export function detectOverlayCollapse(baselineWidth, shrunkWidth, threshold = 0.3) {
  if (typeof baselineWidth !== 'number' || !Number.isFinite(baselineWidth) || baselineWidth < 180) {
    return { collapsed: false, shrinkPct: 0, ratio: 1 };
  }
  if (typeof shrunkWidth !== 'number' || !Number.isFinite(shrunkWidth)) {
    return { collapsed: false, shrinkPct: 0, ratio: 1 };
  }
  const safeShrunk = Math.max(0, shrunkWidth);
  const ratio = safeShrunk / baselineWidth;
  const shrinkPct = Math.max(0, Math.round((1 - ratio) * 100));
  return { collapsed: safeShrunk < baselineWidth * (1 - threshold), shrinkPct, ratio };
}

/**
 * Analyze a @media rule for unguarded height/landscape conditions that alter structural layout geometry
 * on overlay/modal/sheet/drawer/dialog/fixed selectors (soft-keyboard collapse risk).
 * @returns {{ risky:boolean, reason?:string, props?:string[] }}
 */
export function analyzeKeyboardMediaRule(mediaText, selectorText, cssText) {
  const media = String(mediaText || '').trim();
  const sel = String(selectorText || '').trim();
  const css = String(cssText || '').trim();
  if (!media || !sel || !css) return { risky: false };
  const OVERLAY_SEL = /\b(?:dialog|modal|sheet|drawer|overlay|popover|panel|backdrop|fixed)\b|role\s*=\s*["']?(?:alert)?dialog["']?|aria-modal|data-(?:sheet|drawer|modal|dialog|panel|overlay)/i;
  if (!OVERLAY_SEL.test(sel)) return { risky: false };
  const toPx = (numStr, unit) => {
    const n = Number(numStr);
    if (!Number.isFinite(n)) return 0;
    const u = String(unit || 'px').toLowerCase();
    return u === 'em' || u === 'rem' ? n * 16 : n;
  };
  let unguardedBranch = null;
  for (const rawBranch of media.split(',')) {
    const branch = rawBranch.trim();
    if (!branch) continue;
    const hasHeightOrLandscape = /\bmax-height\s*:/i.test(branch) || /\borientation\s*:\s*landscape\b/i.test(branch);
    if (!hasHeightOrLandscape) continue;
    let guarded = false;
    const minWidthRe = /\bmin-width\s*:\s*([\d.]+)\s*(px|em|rem)?\b/gi;
    let m;
    while ((m = minWidthRe.exec(branch))) {
      if (toPx(m[1], m[2]) >= 500) { guarded = true; break; }
    }
    if (!guarded) {
      const rangeGtRe = /\bwidth\s*>=?\s*([\d.]+)\s*(px|em|rem)?\b/gi;
      while ((m = rangeGtRe.exec(branch))) {
        if (toPx(m[1], m[2]) >= 500) { guarded = true; break; }
      }
    }
    if (!guarded) {
      const rangeLtRe = /\b([\d.]+)\s*(px|em|rem)?\s*<=?\s*width\b/gi;
      while ((m = rangeLtRe.exec(branch))) {
        if (toPx(m[1], m[2]) >= 500) { guarded = true; break; }
      }
    }
    if (!guarded) { unguardedBranch = branch; break; }
  }
  if (!unguardedBranch) return { risky: false };
  const STRUCT_PROPS = new Set([
    'width', 'max-width', 'min-width', 'left', 'right',
    'flex-direction', 'grid-template', 'grid-template-columns', 'grid-template-rows', 'grid-template-areas',
  ]);
  const props = [];
  for (const decl of css.split(';')) {
    const colon = decl.indexOf(':');
    if (colon === -1) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();
    if (val && STRUCT_PROPS.has(prop) && !props.includes(prop)) props.push(prop);
  }
  if (!props.length) return { risky: false };
  return {
    risky: true,
    reason: `unguarded @media (${unguardedBranch}) alters ${props.join(', ')} on ${sel}`,
    props,
  };
}

/**
 * Parse declared overscroll-behavior / overscroll-behavior-x / overscroll-behavior-y from CSS declaration text.
 * Supports shorthand (1-value or 2-value) and longhands. Returns normalized values or null.
 * @returns {{ x:string|null, y:string|null }}
 */
export function parseDeclaredOverscroll(cssText) {
  let x = null;
  let y = null;
  const VALID = /^(auto|contain|none)$/;
  for (const decl of String(cssText || '').split(';')) {
    const colon = decl.indexOf(':');
    if (colon === -1) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const rawVal = decl.slice(colon + 1).replace(/!important/gi, '').trim().toLowerCase();
    if (!rawVal) continue;
    if (prop === 'overscroll-behavior') {
      const parts = rawVal.split(/\s+/).filter(Boolean);
      const v1 = parts[0] && VALID.test(parts[0]) ? parts[0] : null;
      const v2 = parts[1] && VALID.test(parts[1]) ? parts[1] : v1;
      if (v1) { x = v1; y = v2; }
    } else if (prop === 'overscroll-behavior-x') {
      if (VALID.test(rawVal)) x = rawVal;
    } else if (prop === 'overscroll-behavior-y') {
      if (VALID.test(rawVal)) y = rawVal;
    }
  }
  return { x, y };
}

/** True when an element is (or sits inside) a DOM map marker pin. */
export function isMapMarkerEl(el) {
  if (!el) return false;
  const SEL = '.maplibregl-marker, .leaflet-marker-icon, [data-marker], [data-pin-shape="teardrop"]';
  if (typeof el.closest === 'function') {
    try { return !!el.closest(SEL); } catch { /* fall through */ }
  }
  if (typeof el.matches === 'function') {
    try { return !!el.matches(SEL); } catch { /* fall through */ }
  }
  const cls = String(el.className?.baseVal ?? el.className ?? '');
  if (/\b(maplibregl-marker|leaflet-marker-icon)\b/.test(cls)) return true;
  if (el.dataset && (el.dataset.marker !== undefined || el.dataset.pinShape === 'teardrop')) return true;
  return false;
}

/** True when an ERG-SPACING pair should be exempt (a map marker adjacent to fixed chrome). */
export function shouldExemptSpacingPair(aIsMarker, aIsFixedChrome, bIsMarker, bIsFixedChrome) {
  return Boolean((aIsMarker && bIsFixedChrome) || (bIsMarker && aIsFixedChrome));
}

/**
 * Detect visible leaks of raw runtime values: standalone NaN, undefined, [object Object],
 * JS stack traces / Error types, or unformatted JSON payloads.
 * @returns {{ leaked:boolean, kinds:string[], matches:string[] }}
 */
export function detectRawLeaks(text) {
  const s = String(text || '');
  if (!s.trim()) return { leaked: false, kinds: [], matches: [] };
  const rules = [
    ['NaN', /\bNaN\b/],
    ['undefined', /\bundefined\b/],
    ['object-string', /\[object (?:Object|Array|Promise|Error|Undefined|Null)\]/],
    ['stack-trace', /\bat\s+\S+\s+\([^)]+:\d+:\d+\)/],
    ['js-error', /\b(?:TypeError|ReferenceError|SyntaxError|RangeError):/],
    ['raw-json', /^\s*[\{\[]\s*"[A-Za-z0-9_-]+"\s*:/m],
  ];
  const kinds = [];
  const matches = [];
  for (const [kind, re] of rules) {
    const m = re.exec(s);
    if (m) {
      kinds.push(kind);
      matches.push(m[0].trim().slice(0, 60));
    }
  }
  return { leaked: kinds.length > 0, kinds, matches };
}

export const HELPERS = {
  intervalCoverage, groupRows, strandedSeparators, perfSeverity, panelShift, boxOverlap,
  extractEmojis, analyzeTextWall, checkMarkerBadge,
  parseViewportMeta, hasModernViewportUnit, usesFullViewportVh, isTextEntryInput, hasTouchActionGuard,
  detectOverlayCollapse, analyzeKeyboardMediaRule, parseDeclaredOverscroll, isMapMarkerEl, shouldExemptSpacingPair, detectRawLeaks,
};

/** The helper object as a JS source expression (each helper is self-contained). */
export function helpersSource() {
  return `{ ${Object.entries(HELPERS).map(([k, fn]) => `${k}: ${fn.toString()}`).join(', ')} }`;
}

// ---------------------------------------------------------------------------
// Browser-side engine (self-contained)
// ---------------------------------------------------------------------------
/* eslint-env browser */
async function inPage(opts, h) {
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const MAX_SAMPLES = 10;
  const DIALOGISH = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"], [popover], [role="tooltip"], [role="menu"], [role="listbox"]';
  const PANEL = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [popover], [role="menu"], [role="listbox"], [data-panel], [data-popover], [data-sheet], [data-drawer], aside';
  const shown = (el) => { const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && parseFloat(s.opacity) > 0.05; };
  const fullBleed = (el, r) => el.tagName === 'CANVAS' || r.width * r.height > 0.5 * vw * vh;
  const sampleOf = (el, rect) => {
    const cls = String(el.className?.baseVal ?? el.className ?? '').trim().split(/\s+/).filter((c) => c && !/[:[\]/]/.test(c)).slice(0, 2);
    const name = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || el.value || '';
    return { selector: `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${cls.map((c) => '.' + c).join('')}`,
      text: name.trim().replace(/\s+/g, ' ').slice(0, 40), width: Math.round(rect.width), height: Math.round(rect.height),
      x: Math.round(rect.left), y: Math.round(rect.top) };
  };
  const samplesOf = (arr) => arr.slice(0, MAX_SAMPLES);
  const brief = (arr) => arr.slice(0, 3).map((s) => `${s.selector}${s.text ? ` "${s.text.slice(0, 20)}"` : ''} ${s.width}x${s.height}`).join('; ');
  const related = (a, b) => a.contains(b) || b.contains(a);
  const boxOf = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
  const inViewport = (r) => r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
  const floatingChrome = (exclude) => {
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
      if (el.closest(DIALOGISH) || (exclude && related(el, exclude)) || !shown(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width * r.height < 100 || !inViewport(r) || fullBleed(el, r)) continue;
      out.push({ el, r });
    }
    return out;
  };

  if (opts.mode === 'settle') {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const finite = document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.getComputedTiming?.().iterations !== Infinity);
    await Promise.race([Promise.all(finite.map((a) => a.finished.catch(() => {}))), new Promise((r) => setTimeout(r, opts.maxMs ?? 500))]);
    return true;
  }

  if (opts.mode === 'active') {
    const el = document.activeElement;
    if (!el || el === document.body) return '<body> (focus was lost)';
    const s = sampleOf(el, el.getBoundingClientRect());
    return `${s.selector}${s.text ? ` "${s.text}"` : ''}`;
  }

  if (opts.mode === 'panel-tag') {
    // The toggle was marked with [data-audit-target] by the runner. Find its open container: a known panel/popover
    // pattern first, else (plain <div> popovers) the nearest fixed/absolute ancestor smaller than 90% of the viewport.
    const target = document.querySelector('[data-audit-target]');
    if (!target) return null;
    target.removeAttribute('data-audit-target');
    let panel = target.parentElement?.closest(PANEL) || null;
    if (panel && !shown(panel)) panel = null;
    if (!panel) {
      for (let n = target.parentElement; n && n !== document.body; n = n.parentElement) {
        const cs = getComputedStyle(n);
        if (cs.position !== 'fixed' && cs.position !== 'absolute') continue;
        const r = n.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.width < 0.9 * vw && r.height < 0.9 * vh) { panel = n; break; }
      }
    }
    if (!panel) return null;
    for (const old of document.querySelectorAll('[data-audit-panel]')) old.removeAttribute('data-audit-panel');
    panel.setAttribute('data-audit-panel', '1');
    return sampleOf(panel, panel.getBoundingClientRect()).selector;
  }

  if (opts.mode === 'panel-measure') {
    const panel = document.querySelector('[data-audit-panel]');
    if (!panel || !panel.isConnected || !shown(panel)) return null;
    const r = panel.getBoundingClientRect();
    const collisions = [];
    for (const f of floatingChrome(panel)) {
      if (h.boxOverlap(boxOf(r), boxOf(f.r), 4)) collisions.push(sampleOf(f.el, f.r).selector);
    }
    return { box: boxOf(r), collisions };
  }

  if (opts.mode === 'bars') {
    const isSepEl = (el, r) => el.getAttribute('role') === 'separator' || el.tagName === 'HR' ||
      /(^|[-_\s])(divider|separator)([-_\s]|$)/i.test(String(el.className?.baseVal ?? el.className ?? '')) ||
      (!el.textContent.trim() && !el.querySelector('img, svg, input, button') && r.width <= 3 && r.height >= 8);
    const candidates = new Set(document.querySelectorAll('[role="toolbar"], [role="tablist"], [role="menubar"], nav, [data-audit-bar]'));
    let scanned = 0;
    for (const el of document.querySelectorAll('body *')) {
      if (scanned++ > 3000) break;
      const cs = getComputedStyle(el);
      if ((cs.position === 'fixed' || cs.position === 'sticky') && /flex/.test(cs.display) && !cs.flexDirection.startsWith('column')) candidates.add(el);
    }
    const bars = [];
    let next = document.querySelectorAll('[data-audit-bar]').length;
    for (const bar of candidates) {
      if (!shown(bar) || bar.closest(DIALOGISH)) continue;
      const br = bar.getBoundingClientRect();
      if (br.width < 40 || br.height === 0 || !inViewport(br)) continue;
      const kidsOf = (n) => [...n.children].filter((k) => { const r = k.getBoundingClientRect(); return shown(k) && r.width > 0 && r.height > 0; });
      let host = bar, kids = kidsOf(bar);
      for (let d = 0; d < 3 && kids.length === 1; d++) { host = kids[0]; kids = kidsOf(host); }
      if (kids.length < 2) continue;
      const rects = kids.map((k) => k.getBoundingClientRect());
      const rows = h.groupRows(rects.map(boxOf));
      const sep = kids.map((k, i) => isSepEl(k, rects[i]));
      if (!bar.hasAttribute('data-audit-bar')) bar.setAttribute('data-audit-bar', String(next++));
      bars.push({ key: bar.getAttribute('data-audit-bar'), selector: sampleOf(bar, br).selector, items: kids.length, rows: rows.length,
        stranded: h.strandedSeparators(rows, sep).length, box: { x: Math.round(br.left), y: Math.round(br.top), width: Math.round(br.width), height: Math.round(br.height) } });
      if (bars.length >= 40) break;
    }
    return { lang: document.documentElement.lang || '', bars };
  }

  // ---- mode 'checks' -------------------------------------------------------
  const want = new Set(opts.checks || []);
  const defects = [];

  // LAY-COLLIDE: fixed/sticky chrome overlapping other fixed/sticky chrome. Dialog/popover overlays,
  // ancestor/descendant pairs and full-bleed canvases are intended stacking and are ignored.
  if (want.has('LAY-COLLIDE')) {
    const floating = floatingChrome(null);
    const collisions = [];
    for (let i = 0; i < floating.length; i++) for (let j = i + 1; j < floating.length; j++) {
      const a = floating[i], b = floating[j];
      if (related(a.el, b.el)) continue;
      const ow = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const oh = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (ow >= 4 && oh >= 4) {
        const sa = sampleOf(a.el, a.r), sb = sampleOf(b.el, b.r);
        collisions.push({ selector: `${sa.selector} × ${sb.selector}`, text: `${sa.text} × ${sb.text}`.slice(0, 40), width: Math.round(ow), height: Math.round(oh) });
      }
    }
    if (collisions.length) defects.push({ id: 'LAY-COLLIDE', severity: 'P1', selector: 'fixed/sticky', count: collisions.length, samples: samplesOf(collisions),
      detail: `Floating chrome overlaps other floating chrome: ${brief(collisions)}` });
  }

  // TYP-CLIP: text silently cut off (overflow hidden/clip, no ellipsis). Skips visually-hidden (sr-only) text,
  // form fields, and marquee/ticker strips.
  if (want.has('TYP-CLIP')) {
    const clipped = [];
    for (const el of document.querySelectorAll('body *')) {
      if (clipped.length >= 50) break;
      if (el.children.length > 2 || ['INPUT', 'TEXTAREA', 'SELECT', 'svg', 'CANVAS'].includes(el.tagName)) continue;
      if (!el.textContent.trim()) continue;
      const cs = getComputedStyle(el);
      if (cs.overflowX !== 'hidden' && cs.overflowX !== 'clip') continue;
      if (cs.textOverflow === 'ellipsis' || el.clientWidth < 4 || cs.clip !== 'auto' || cs.clipPath !== 'none') continue;
      if (el.scrollWidth <= el.clientWidth + 2 || !shown(el) || el.closest('[data-marquee], [data-ticker], .marquee, .ticker')) continue;
      const r = el.getBoundingClientRect();
      if (r.bottom <= 0 || r.top >= vh) continue;
      clipped.push({ ...sampleOf(el, r), clippedPx: el.scrollWidth - el.clientWidth });
    }
    if (clipped.length) defects.push({ id: 'TYP-CLIP', severity: 'P1', selector: 'text:clipped', count: clipped.length, samples: samplesOf(clipped),
      detail: `Text cut off without an ellipsis or full-text path: ${clipped.slice(0, 3).map((c) => `${c.selector} "${c.text.slice(0, 20)}" (-${c.clippedPx}px)`).join('; ')}` });
  }

  // LAY-DEADSPACE: floating fixed/absolute chrome BARS (≥320px wide, not full-bleed, bar-shaped, painted surface)
  // whose visible content covers < 55% of the inner width AND leaves one contiguous empty edge ≥ 35% of it.
  // A justify-content: space-between bar with content near both edges is a deliberate split, not dead space.
  if (want.has('LAY-DEADSPACE')) {
    const cands = [];
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'absolute') continue;
      if (el.closest(DIALOGISH) || !shown(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 320 || r.width >= 0.98 * vw || r.height <= 0 || r.height > 120 || r.width / r.height < 3 || !inViewport(r)) continue;
      const painted = !/rgba\(0, 0, 0, 0\)|transparent/.test(cs.backgroundColor) || cs.backgroundImage !== 'none' || cs.boxShadow !== 'none' ||
        parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth) + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth) > 0 ||
        (cs.backdropFilter && cs.backdropFilter !== 'none');
      if (!painted) continue;
      cands.push({ el, r, cs });
    }
    const sparse = [];
    for (const c of cands) {
      if (cands.some((o) => o !== c && o.el.contains(c.el))) continue; // judge the outermost bar only
      const left = c.r.left + parseFloat(c.cs.borderLeftWidth) + parseFloat(c.cs.paddingLeft);
      const right = c.r.right - parseFloat(c.cs.borderRightWidth) - parseFloat(c.cs.paddingRight);
      const width = right - left;
      if (width < 100) continue;
      const intervals = [];
      let n = 0;
      for (const d of c.el.querySelectorAll('*')) {
        if (n++ > 300) break;
        const interactive = d.matches('a[href], button, input, select, textarea, [role="button"], [role="switch"], [role="tab"], [tabindex]:not([tabindex="-1"])');
        const media = ['IMG', 'svg', 'CANVAS', 'VIDEO'].includes(d.tagName);
        const ownText = [...d.childNodes].some((t) => t.nodeType === 3 && t.textContent.trim());
        if (!interactive && !media && !ownText) continue;
        if (!shown(d)) continue;
        const dr = d.getBoundingClientRect();
        if (dr.width <= 0 || dr.height <= 0) continue;
        intervals.push([dr.left, dr.right]);
      }
      if (!intervals.length) continue;
      const cov = h.intervalCoverage(intervals, left, right);
      const edge = Math.max(cov.leftGap, cov.rightGap) / width;
      const split = /space-(between|around|evenly)/.test(c.cs.justifyContent) && cov.leftGap / width < 0.15 && cov.rightGap / width < 0.15;
      if (cov.fraction < 0.55 && edge >= 0.35 && !split) {
        sparse.push({ ...sampleOf(c.el, c.r), contentPct: Math.round(cov.fraction * 100), emptyEdgePct: Math.round(edge * 100) });
      }
    }
    if (sparse.length) defects.push({ id: 'LAY-DEADSPACE', severity: 'P2', selector: 'floating:bar', count: sparse.length, samples: samplesOf(sparse),
      detail: `Floating bar mostly empty (content < 55% of its width, one empty edge ≥ 35%): ${sparse.slice(0, 3).map((s) => `${s.selector} ${s.width}px, content ${s.contentPct}%`).join('; ')}` });
  }

  // IA-BURIED-SIBLINGS: inside an open scrollable panel, one child (or an uncollapsed list) fills > 80% of the visible
  // height while later siblings start below the fold, with no collapse control and no scroll indicator.
  // Native scrollbars do not count as an indicator (always present in headless Chromium; invisible on overlay-scrollbar OSes).
  if (want.has('IA-BURIED-SIBLINGS')) {
    const buried = [];
    const seen = new Set();
    const kidsOf = (n) => [...n.children].filter((k) => { const r = k.getBoundingClientRect(); return shown(k) && r.height > 0 && getComputedStyle(k).position !== 'absolute' && getComputedStyle(k).position !== 'fixed'; });
    const hasIndicator = (panel, s, big, later, visBottom, sr) => {
      if (panel.querySelector('[data-scroll-indicator]') || s.hasAttribute('data-scroll-indicator')) return true;
      for (const n of [s, s.parentElement].filter(Boolean)) {
        const cs = getComputedStyle(n);
        if (/gradient/.test(`${cs.maskImage || ''} ${cs.webkitMaskImage || ''}`)) return true;
        if (/gradient/.test(getComputedStyle(n, '::after').backgroundImage || '') || /gradient/.test(getComputedStyle(n, '::before').backgroundImage || '')) return true;
      }
      for (const el of panel.querySelectorAll('*')) {
        if (big.contains(el) || el === s || el.contains(s)) continue;
        const cs = getComputedStyle(el);
        if (!['sticky', 'absolute', 'fixed'].includes(cs.position) || !shown(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && Math.abs(r.bottom - visBottom) <= 48 && r.right > sr.left && r.left < sr.right) return true;
      }
      const ids = new Set(later.flatMap((k) => [k, ...k.querySelectorAll('[id]')]).map((k) => k.id).filter(Boolean));
      for (const a of panel.querySelectorAll('a[href^="#"]')) if (ids.has(a.getAttribute('href').slice(1))) return true;
      return false;
    };
    for (const panel of document.querySelectorAll(PANEL)) {
      if (!shown(panel)) continue;
      const pr = panel.getBoundingClientRect();
      if (pr.width === 0 || pr.height === 0 || !inViewport(pr)) continue;
      const scrollers = [panel, ...panel.querySelectorAll('*')].filter((n) => /auto|scroll/.test(getComputedStyle(n).overflowY) && n.scrollHeight > n.clientHeight + 2 && n.clientHeight >= 80).slice(0, 20);
      for (const s of scrollers) {
        if (seen.has(s)) continue;
        seen.add(s);
        let host = s, kids = kidsOf(s);
        for (let d = 0; d < 5 && kids.length === 1; d++) { host = kids[0]; kids = kidsOf(host); }
        if (kids.length < 2) continue;
        const sr = s.getBoundingClientRect();
        const visTop = Math.max(sr.top + s.clientTop, 0);
        const visBottom = Math.min(sr.top + s.clientTop + s.clientHeight, vh);
        const visH = visBottom - visTop;
        if (visH < 80) continue;
        for (let i = 0; i < kids.length; i++) {
          const r = kids[i].getBoundingClientRect();
          const portion = Math.min(r.bottom, visBottom) - Math.max(r.top, visTop);
          if (portion <= 0.8 * visH) continue;
          const later = kids.slice(i + 1).filter((k) => k.getBoundingClientRect().top >= visBottom - 1);
          if (!later.length) break;
          const big = kids[i];
          const collapsible = big.tagName === 'DETAILS' || big.hasAttribute('aria-expanded') || !!big.querySelector('details, [aria-expanded]');
          if (!collapsible && !hasIndicator(panel, s, big, later, visBottom, sr)) {
            const smp = sampleOf(big, r);
            const label = (k) => (k.getAttribute('aria-label') || k.querySelector('h1,h2,h3,h4,h5,h6,legend,summary')?.textContent || k.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24);
            buried.push({ ...smp, panel: sampleOf(panel, pr).selector, fillPct: Math.round((portion / visH) * 100), buried: later.length, buriedLabels: later.slice(0, 3).map(label) });
          }
          break;
        }
      }
    }
    if (buried.length) defects.push({ id: 'IA-BURIED-SIBLINGS', severity: 'P2', selector: 'panel:buried', count: buried.length, samples: samplesOf(buried),
      detail: `Scrollable panel flooded by one child; ${buried[0].buried} sibling section(s) buried below the fold with no collapse or scroll cue: ${buried.slice(0, 2).map((b) => `${b.panel} › ${b.selector} fills ${b.fillPct}% (hides "${b.buriedLabels.join('", "')}")`).join('; ')}` });
  }

  // CX-EMOJI-OVERUSE: system/colored emoji glyphs used as primary UI icons in buttons, tabs, headings, badges or panels.
  if (want.has('CX-EMOJI-OVERUSE')) {
    const hits = [];
    let totalEmojis = 0;
    let leadingIconHit = false;
    const CHROME_SEL = 'button, [role="button"], [role="tab"], a, h1, h2, h3, h4, h5, h6, label, summary, [role="alert"], [role="status"], [class*="badge"], [class*="chip"], [class*="pill"], [class*="tag"]';
    const seenEl = new Set();
    for (const el of document.querySelectorAll(CHROME_SEL)) {
      if (hits.length >= 30) break;
      if (!shown(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || !inViewport(r)) continue;
      // Avoid double-counting an ancestor when a child already matches CHROME_SEL with the same text.
      if ([...el.querySelectorAll(CHROME_SEL)].some((c) => seenEl.has(c))) continue;
      const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      const emojis = h.extractEmojis(txt);
      if (!emojis.length) continue;
      seenEl.add(el);
      totalEmojis += emojis.length;
      const first = txt.slice(0, 4);
      if (h.extractEmojis(first).length > 0) leadingIconHit = true;
      hits.push({ ...sampleOf(el, r), emojis: [...new Set(emojis)].slice(0, 5), emojiCount: emojis.length });
    }
    if (totalEmojis >= 2 || leadingIconHit) {
      defects.push({ id: 'CX-EMOJI-OVERUSE', domain: 'CX', severity: 'P2', selector: 'ui:emoji', count: totalEmojis, samples: samplesOf(hits),
        detail: `System emoji used as UI iconography (${totalEmojis} glyph(s) across ${hits.length} control/heading/badge element(s)): ${hits.slice(0, 3).map((x) => `${x.selector} [${x.emojis.join(' ')}]`).join('; ')}` });
    }
  }

  // TYP-WALL-OF-TEXT: raw unformatted (>100 words or >5 lines with no headings/lists/badges) or ALL-CAPS text blocks
  // inside open alerts, dialogs, drawers, or panels.
  if (want.has('TYP-WALL-OF-TEXT')) {
    const walls = [];
    const seenText = new Set();
    const CONTAINERS = `${PANEL}, [role="alert"], [role="status"]`;
    const STRUCT = 'h1, h2, h3, h4, h5, h6, ul, ol, dl, details, table, strong, b, button';
    for (const root of document.querySelectorAll(CONTAINERS)) {
      if (!shown(root)) continue;
      const rr = root.getBoundingClientRect();
      if (rr.width === 0 || rr.height === 0 || !inViewport(rr)) continue;
      const blocks = [root, ...root.querySelectorAll('p, div, article, section, li')];
      for (const el of blocks) {
        if (walls.length >= 20) break;
        if (!shown(el)) continue;
        // Skip outer wrappers that have child <p>/<div>/<section> blocks we will check individually.
        if (el !== root && el.querySelector('p, section, article, ul, ol')) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 80 || r.height < 24) continue;
        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt.length < 80) continue;
        const sig = txt.slice(0, 80);
        if (seenText.has(sig)) continue;
        const cs = getComputedStyle(el);
        const fs = parseFloat(cs.fontSize) || 14;
        const lh = parseFloat(cs.lineHeight) || fs * 1.4;
        const lineCount = r.height / Math.max(10, lh);
        const hasStructure = el.querySelectorAll(STRUCT).length > 0 || el.querySelectorAll('p').length >= 2;
        const res = h.analyzeTextWall({ text: txt, lineCount, hasStructure });
        if (res.wall) {
          seenText.add(sig);
          walls.push({ ...sampleOf(el, r), words: res.words, lines: Math.round(lineCount), reason: res.reason });
        }
      }
    }
    if (walls.length) {
      defects.push({ id: 'TYP-WALL-OF-TEXT', domain: 'TYP', severity: 'P2', selector: 'panel:wall-of-text', count: walls.length, samples: samplesOf(walls),
        detail: `Unstructured or ALL-CAPS wall of text inside panel/alert: ${walls.slice(0, 2).map((w) => `${w.selector} (${w.reason})`).join('; ')}` });
    }
  }

  // MAP-MARKER-QUALITY: DOM map markers — check teardrop bottom-tip anchoring, rim-offset badge overflow
  // (ignoring decorative aria-hidden / pointer-events:none ripples), and cluster badge text contrast.
  if (want.has('MAP-MARKER-QUALITY')) {
    const parseRgb = (s) => {
      const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/.exec(String(s || ''));
      return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
    };
    const lum = ({ r, g, b }) => {
      const f = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
    const paintedBg = (el) => {
      for (let n = el; n && n !== document.body; n = n.parentElement) {
        const bg = parseRgb(getComputedStyle(n).backgroundColor);
        if (bg && bg.a > 0.5) return bg;
      }
      return null;
    };
    const badMarkers = [];
    const seenM = new Set();
    for (const el of document.querySelectorAll('.maplibregl-marker, .leaflet-marker-icon, [data-marker], [data-pin-shape="teardrop"]')) {
      if (badMarkers.length >= 20) break;
      const host = el.closest('.maplibregl-marker') || el;
      if (seenM.has(host) || !shown(host)) continue;
      seenM.add(host);
      const mr = host.getBoundingClientRect();
      if (mr.width === 0 || mr.height === 0 || !inViewport(mr)) continue;
      const isTeardrop = host.dataset.pinShape === 'teardrop' || !!host.querySelector('[data-pin-shape="teardrop"]');
      const hasBottomAnchor = host.classList.contains('maplibregl-marker-anchor-bottom') ||
        host.dataset.anchor === 'bottom' || !!host.querySelector('[data-anchor="bottom"]');
      let worstOverflow = 0;
      let worstContrast = null;
      for (const b of host.querySelectorAll('span, div, b, strong')) {
        if (b.getAttribute('aria-hidden') === 'true') continue;
        const bcs = getComputedStyle(b);
        if (bcs.pointerEvents === 'none' || !shown(b)) continue;
        const txt = [...b.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join('');
        if (!txt) continue;
        const br = b.getBoundingClientRect();
        if (br.width === 0 || br.height === 0) continue;
        const ov = Math.max(0, mr.left - br.left, br.right - mr.right, mr.top - br.top, br.bottom - mr.bottom);
        if (ov > worstOverflow) worstOverflow = ov;
        const fg = parseRgb(bcs.color);
        const bg = paintedBg(b);
        if (fg && bg) {
          const r = ratio(fg, bg);
          if (worstContrast === null || r < worstContrast) worstContrast = r;
        }
      }
      const res = h.checkMarkerBadge({ contrastRatio: worstContrast, overflowPx: worstOverflow, isTeardrop, hasBottomAnchor });
      if (!res.ok) badMarkers.push({ ...sampleOf(host, mr), issues: res.issues });
    }
    if (badMarkers.length) {
      defects.push({ id: 'MAP-MARKER-QUALITY', domain: 'LAY', severity: 'P2', selector: 'map:marker', count: badMarkers.length, samples: samplesOf(badMarkers),
        detail: `Map marker legibility/anchoring defect: ${badMarkers.slice(0, 2).map((m) => `${m.selector} (${m.issues.join(', ')})`).join('; ')}` });
    }
  }

  // ---- Tier 2 mobile-only checks (strictly guarded to mobile/touch contexts) ----
  const isMobileCtx = opts.isMobile === true || opts.hasTouch === true;
  if (isMobileCtx) {
    let collectedRules = null;
    let unreadableSheets = 0;
    const getRules = () => {
      if (collectedRules) return collectedRules;
      collectedRules = [];
      const walk = (list) => {
        for (const rule of list) {
          if (rule.media && rule.conditionText !== undefined && !window.matchMedia(rule.media.mediaText).matches) continue;
          if (rule.selectorText !== undefined) collectedRules.push(rule);
          if (rule.cssRules?.length && rule.selectorText === undefined) walk(rule.cssRules);
        }
      };
      for (const sheet of document.styleSheets) {
        try { walk(sheet.cssRules); } catch { unreadableSheets++; }
      }
      return collectedRules;
    };
    const isVisibleControl = (el) => {
      if (!shown(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && (el.offsetParent !== null || getComputedStyle(el).position === 'fixed');
    };
    const isOccludedByFixedChrome = (el, r) => {
      if (r.width < 2 || r.height < 2) return null;
      const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
      const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || hit === el || el.contains(hit) || hit.contains(el)) return null;
      for (let n = hit; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
        const ncs = getComputedStyle(n);
        if ((ncs.position === 'fixed' || ncs.position === 'sticky') && !n.contains(el) && !el.contains(n)) {
          return sampleOf(n, n.getBoundingClientRect()).selector;
        }
      }
      return null;
    };

    // MOB-INPUT (P1): visible text-entry input/textarea/select with computed font-size < 16px (iOS Safari auto-zoom).
    if (want.has('MOB-INPUT')) {
      const smallInputs = [];
      for (const el of document.querySelectorAll('input, textarea, select')) {
        if (!h.isTextEntryInput(el.tagName, el.type, false)) continue;
        if (!isVisibleControl(el)) continue;
        const fs = parseFloat(getComputedStyle(el).fontSize);
        if (fs < 16) smallInputs.push({ ...sampleOf(el, el.getBoundingClientRect()), fontSizePx: fs });
      }
      if (smallInputs.length) {
        defects.push({ id: 'MOB-INPUT', domain: 'MOBILE', severity: 'P1', selector: 'input', count: smallInputs.length, samples: samplesOf(smallInputs),
          detail: `Mobile form inputs < 16px (iOS auto-zoom): ${brief(smallInputs)}` });
      }
    }

    // MOB-VIEWPORT-HEIGHT: resting static 100vh without dvh/svh/lvh/-webkit-fill-available/safe-area (P2),
    // or dynamic-chrome shrunk pass where bottom-pinned chrome is clipped or collides with top chrome (P1).
    if (want.has('MOB-VIEWPORT-HEIGHT')) {
      if (opts.dynamicChrome === true) {
        const origH = typeof opts.originalHeight === 'number' && opts.originalHeight > vh ? opts.originalHeight : vh;
        const pinned = [];
        for (const el of document.querySelectorAll('body *')) {
          const cs = getComputedStyle(el);
          if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
          if (!shown(el) || el.tagName === 'CANVAS') continue;
          const r = el.getBoundingClientRect();
          if (r.width * r.height < 100) continue;
          // Skip full-screen app shells/backdrops spanning most of the viewport.
          if (r.width >= 0.9 * vw && r.height >= 0.6 * origH) continue;
          pinned.push({ el, r, cs });
        }
        const outerPinned = pinned.filter((p) => !pinned.some((o) => o !== p && o.el.contains(p.el)));
        const topBars = outerPinned.filter((p) => p.r.top <= 24 && p.r.height < vh * 0.4 && p.r.bottom > 0);
        const clipped = [];
        for (const p of outerPinned) {
          const { el, r } = p;
          const isBottomClipped = (r.bottom > vh + 2 || r.top >= vh - 4) && r.top < origH + 4 && r.bottom > 0;
          let collidesTop = null;
          if (r.top > 24 || r.bottom >= vh - 24) {
            for (const t of topBars) {
              if (t.el === el || related(t.el, el)) continue;
              if (h.boxOverlap(boxOf(r), boxOf(t.r), 4)) { collidesTop = sampleOf(t.el, t.r).selector; break; }
            }
          }
          if (isBottomClipped || collidesTop) {
            const smp = sampleOf(el, r);
            const reason = collidesTop ? `collides with ${collidesTop}` : `clipped below shrunk viewport ${vh}px (bottom ${Math.round(r.bottom)}px)`;
            clipped.push({ ...smp, reason });
          }
        }
        if (clipped.length) {
          defects.push({ id: 'MOB-VIEWPORT-HEIGHT', domain: 'MOBILE', severity: 'P1', selector: 'viewport:dynamic-chrome', count: clipped.length, samples: samplesOf(clipped),
            detail: `Bottom-pinned chrome clipped or colliding under shrunk dynamic viewport (${vh}px): ${clipped.slice(0, 3).map((c) => `${c.selector} (${c.reason})`).join('; ')}` });
        }
      } else {
        const rules = getRules();
        const selectorCss = new Map();
        for (const rule of rules) {
          const txt = rule.style.cssText || '';
          for (const selPart of rule.selectorText.split(',')) {
            const s = selPart.trim();
            if (!s) continue;
            selectorCss.set(s, `${selectorCss.get(s) || ''};${txt}`);
          }
        }
        const vhHits = [];
        const seenVh = new Set();
        const checkElementVh = (el, combinedCss) => {
          if (seenVh.has(el) || !shown(el) || el.tagName === 'CANVAS') return;
          if (!h.usesFullViewportVh(combinedCss) || h.hasModernViewportUnit(combinedCss)) return;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return;
          const cs = getComputedStyle(el);
          const tallShell = r.height >= 0.75 * vh && r.width >= 0.5 * vw;
          const bottomFixed = (cs.position === 'fixed' || cs.position === 'sticky') && vh - r.bottom <= 24 && r.height >= 32;
          if (!tallShell && !bottomFixed) return;
          seenVh.add(el);
          vhHits.push(sampleOf(el, r));
        };
        const cssForEl = (el) => {
          const parts = [el.getAttribute('style') || ''];
          for (const rule of rules) {
            try { if (el.matches(rule.selectorText)) parts.push(rule.style.cssText || ''); } catch { /* complex selector */ }
          }
          return parts.join(';');
        };
        for (const [selText, cssText] of selectorCss.entries()) {
          if (!h.usesFullViewportVh(cssText)) continue;
          let matched = [];
          try { matched = [...document.querySelectorAll(selText)]; } catch { continue; }
          for (const el of matched) checkElementVh(el, cssForEl(el));
        }
        for (const el of document.querySelectorAll('[style*="vh" i]')) {
          checkElementVh(el, cssForEl(el));
        }
        if (vhHits.length) {
          defects.push({ id: 'MOB-VIEWPORT-HEIGHT', domain: 'MOBILE', severity: 'P2', selector: 'css:100vh', count: vhHits.length, samples: samplesOf(vhHits),
            detail: `Full-height shell uses static 100vh without dvh/svh/lvh or safe-area protection: ${brief(vhHits)}${unreadableSheets ? ` (${unreadableSheets} cross-origin stylesheet(s) unreadable)` : ''}` });
        }
      }
    }

    // MOB-KEYBOARD-OCCLUDE (P1): under simulated soft-keyboard height crush, check focused text input
    // and primary action button of a fixed/non-scrollable enclosing form or dialog.
    if (want.has('MOB-KEYBOARD-OCCLUDE') && opts.keyboardHeight) {
      const hits = [];
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement &&
          h.isTextEntryInput(active.tagName, active.type, active.isContentEditable) && isVisibleControl(active)) {
        const ar = active.getBoundingClientRect();
        if (ar.bottom > vh - 2 || ar.top < 0) {
          hits.push({ ...sampleOf(active, ar), reason: `focused input clipped in ${vh}px keyboard viewport (top ${Math.round(ar.top)}, bottom ${Math.round(ar.bottom)})` });
        } else {
          const cover = isOccludedByFixedChrome(active, ar);
          if (cover) hits.push({ ...sampleOf(active, ar), reason: `focused input covered by ${cover}` });
        }
        const host = active.closest('form, dialog, [role="dialog"], [aria-modal="true"]');
        if (host) {
          const hcs = getComputedStyle(host);
          const fixedOrPinned = hcs.position === 'fixed' || hcs.position === 'sticky' ||
            (host.matches('dialog[open], [role="dialog"], [aria-modal="true"]') && !/auto|scroll/.test(hcs.overflowY) && host.scrollHeight <= host.clientHeight + 4);
          if (fixedOrPinned) {
            const actionSel = 'button[type="submit"], input[type="submit"], button[data-primary], button[aria-label*="close" i], button:not([type="button"]):not([type="reset"])';
            for (const btn of host.querySelectorAll(actionSel)) {
              if (btn === active || !isVisibleControl(btn)) continue;
              const br = btn.getBoundingClientRect();
              if (br.bottom > vh - 2 || br.top < 0) {
                hits.push({ ...sampleOf(btn, br), reason: `primary action outside ${vh}px keyboard viewport (bottom ${Math.round(br.bottom)})` });
                break;
              }
              const cover = isOccludedByFixedChrome(btn, br);
              if (cover) {
                hits.push({ ...sampleOf(btn, br), reason: `primary action covered by ${cover}` });
                break;
              }
            }
          }
        }
      }
      if (hits.length) {
        defects.push({ id: 'MOB-KEYBOARD-OCCLUDE', domain: 'MOBILE', severity: 'P1', selector: 'keyboard:occlude', count: hits.length, samples: samplesOf(hits),
          detail: `Focused input or primary action occluded under simulated keyboard (${vh}px viewport): ${hits.slice(0, 3).map((x) => `${x.selector} (${x.reason})`).join('; ')}` });
      }
    }

    // MOB-KEYBOARD-COLLAPSE (P1): baseline overlay/modal/sheet shrinks >30% in width under simulated keyboard.
    if (want.has('MOB-KEYBOARD-COLLAPSE') && opts.keyboardHeight && Array.isArray(opts.baselineOverlays)) {
      const collapsed = [];
      for (const base of opts.baselineOverlays) {
        if (!base || typeof base.width !== 'number' || base.width < 180) continue;
        let el = null;
        if (base.idx !== undefined && base.idx !== null) {
          el = document.querySelector(`[data-audit-overlay="${base.idx}"]`);
        }
        if (!el && base.selector) {
          try {
            const cand = document.querySelector(base.selector);
            if (cand && shown(cand)) el = cand;
          } catch { /* invalid selector */ }
        }
        if (!el || !el.isConnected || !shown(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const res = h.detectOverlayCollapse(base.width, r.width, 0.3);
        if (res.collapsed) {
          collapsed.push({
            selector: base.selector || sampleOf(el, r).selector,
            baselineWidth: Math.round(base.width),
            shrunkWidth: Math.round(r.width),
            shrinkPct: res.shrinkPct,
          });
        }
      }
      if (collapsed.length) {
        defects.push({
          id: 'MOB-KEYBOARD-COLLAPSE',
          domain: 'MOBILE',
          severity: 'P1',
          selector: 'keyboard:overlay-collapse',
          count: collapsed.length,
          samples: samplesOf(collapsed),
          detail: `Overlay/modal/sheet collapsed >30% in width under simulated keyboard (${vh}px viewport): ${collapsed.slice(0, 3).map((c) => `${c.selector} (${c.baselineWidth}px -> ${c.shrunkWidth}px, -${c.shrinkPct}%)`).join('; ')}`,
        });
      }
    }

    // MOB-KEYBOARD-MEDIA (P2): unguarded max-height / orientation:landscape @media rules altering structural
    // geometry on overlay/modal/sheet/drawer/dialog/fixed selectors (soft-keyboard collapse risk).
    if (want.has('MOB-KEYBOARD-MEDIA')) {
      const risky = [];
      const seenRisk = new Set();
      let unreadableMediaSheets = 0;
      const walkMedia = (list, mediaStack) => {
        for (const rule of list) {
          if (rule.media && rule.conditionText !== undefined) {
            walkMedia(rule.cssRules || [], [...mediaStack, rule.media.mediaText || rule.conditionText]);
            continue;
          }
          if (rule.selectorText !== undefined && mediaStack.length > 0) {
            const mediaText = mediaStack.join(' and ');
            const cssText = rule.style?.cssText || '';
            if (!cssText) continue;
            for (const rawSel of rule.selectorText.split(',')) {
              const selPart = rawSel.trim();
              if (!selPart) continue;
              let res = h.analyzeKeyboardMediaRule(mediaText, selPart, cssText);
              if (!res.risky) {
                let domOverlay = false;
                try {
                  for (const el of document.querySelectorAll(selPart)) {
                    const cs = getComputedStyle(el);
                    if (cs.position === 'fixed' || el.matches('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"], [data-sheet], [data-drawer], [data-modal]')) {
                      domOverlay = true;
                      break;
                    }
                  }
                } catch { /* complex selector */ }
                if (domOverlay) res = h.analyzeKeyboardMediaRule(mediaText, `${selPart} dialog`, cssText);
              }
              if (res.risky) {
                const key = `${mediaText}::${selPart}`;
                if (!seenRisk.has(key)) {
                  seenRisk.add(key);
                  risky.push({ selector: selPart.slice(0, 80), media: mediaText.slice(0, 80), props: res.props, width: 0, height: 0 });
                }
              }
            }
          } else if (rule.cssRules?.length && rule.selectorText === undefined) {
            walkMedia(rule.cssRules, mediaStack);
          }
        }
      };
      for (const sheet of document.styleSheets) {
        try { walkMedia(sheet.cssRules, []); } catch { unreadableMediaSheets++; }
      }
      if (risky.length) {
        defects.push({
          id: 'MOB-KEYBOARD-MEDIA',
          domain: 'MOBILE',
          severity: 'P2',
          selector: 'css:keyboard-media',
          count: risky.length,
          samples: samplesOf(risky),
          detail: `Unguarded height/landscape @media rule alters overlay/fixed layout geometry without min-width guard: ${risky.slice(0, 3).map((x) => `${x.selector} (${x.media}: ${x.props.join(', ')})`).join('; ')}${unreadableMediaSheets ? ` (${unreadableMediaSheets} cross-origin stylesheet(s) unreadable)` : ''}`,
        });
      }
    }

    // MOB-HOVERONLY (P2): (a) CSS :hover rules revealing UI with no focus/active/expanded/open twin,
    // (b) SVG child <title>-only tooltips and icon-only controls relying exclusively on HTML title="...".
    if (want.has('MOB-HOVERONLY')) {
      const rules = getRules();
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
      // (b) SVG child <title> hover-only tooltips (root svg > title is accessible name, ignored).
      for (const titleEl of document.querySelectorAll('svg title')) {
        if (hoverOnly.length >= 50) break;
        const text = (titleEl.textContent || '').trim();
        if (!text) continue;
        const parent = titleEl.parentElement;
        if (!parent || parent.tagName.toLowerCase() === 'svg') continue;
        const svg = parent.closest('svg');
        if (!svg || svg.getAttribute('aria-hidden') === 'true' || !shown(svg)) continue;
        if (parent.hasAttribute('aria-label') || parent.hasAttribute('aria-describedby') || parent.hasAttribute('data-tooltip')) continue;
        hoverOnly.push({ ...sampleOf(parent, parent.getBoundingClientRect()), text: text.slice(0, 40) });
      }
      // Icon-only HTML controls relying exclusively on title="..." attribute.
      for (const el of document.querySelectorAll('a[title], button[title], [role="button"][title]')) {
        if (hoverOnly.length >= 50) break;
        const title = (el.getAttribute('title') || '').trim();
        if (!title || !isVisibleControl(el)) continue;
        if (el.getAttribute('aria-label')?.trim() || el.getAttribute('aria-labelledby')?.trim() ||
            el.getAttribute('aria-describedby')?.trim() || el.hasAttribute('aria-expanded') ||
            el.hasAttribute('data-tooltip') || el.hasAttribute('data-popover')) continue;
        const visibleText = (el.innerText || el.textContent || '').trim();
        if (visibleText) continue;
        hoverOnly.push({ ...sampleOf(el, el.getBoundingClientRect()), text: title.slice(0, 40) });
      }
      if (hoverOnly.length) {
        defects.push({ id: 'MOB-HOVERONLY', domain: 'MOBILE', severity: 'P2', selector: 'css:hover', count: hoverOnly.length, samples: samplesOf(hoverOnly),
          detail: `UI revealed only on :hover (no focus/tap path): ${hoverOnly.slice(0, 3).map((x) => x.selector).join('; ')}${unreadableSheets ? ` (${unreadableSheets} cross-origin stylesheet(s) unreadable)` : ''}` });
      }
    }

    // MOB-TOUCH-ACTION (P2): horizontal scrollers, open drawers/sheets, and interactive canvases/maps
    // lacking touch-action or overscroll-behavior guards.
    if (want.has('MOB-TOUCH-ACTION')) {
      const touchHits = [];
      const seenTouch = new Set();
      const effectiveOverscroll = (el, cs) => {
        let ox = cs.overscrollBehaviorX;
        let oy = cs.overscrollBehaviorY;
        if (opts.engine === 'webkit' && (ox === 'auto' || oy === 'auto')) {
          const rules = getRules();
          let dx = null;
          let dy = null;
          for (const rule of rules) {
            const css = rule.style?.cssText || '';
            if (!/overscroll-behavior/i.test(css)) continue;
            try {
              if (!el.matches(rule.selectorText)) continue;
            } catch { continue; }
            const parsed = h.parseDeclaredOverscroll(css);
            if (parsed.x) dx = parsed.x;
            if (parsed.y) dy = parsed.y;
          }
          const inlineCss = el.getAttribute('style') || '';
          if (/overscroll-behavior/i.test(inlineCss)) {
            const parsed = h.parseDeclaredOverscroll(inlineCss);
            if (parsed.x) dx = parsed.x;
            if (parsed.y) dy = parsed.y;
          }
          if (ox === 'auto' && dx) ox = dx;
          if (oy === 'auto' && dy) oy = dy;
        }
        return { ox, oy };
      };
      // 1) Horizontal scrollers (exclude body/html and tiny elements).
      for (const el of document.querySelectorAll('body *')) {
        if (touchHits.length >= 50) break;
        if (el.getAttribute('aria-hidden') === 'true' || !shown(el)) continue;
        const cs = getComputedStyle(el);
        if (cs.overflowX !== 'auto' && cs.overflowX !== 'scroll') continue;
        if (el.clientWidth < 48 || el.clientHeight < 24 || el.scrollWidth <= el.clientWidth + 4) continue;
        const { ox, oy } = effectiveOverscroll(el, cs);
        const issues = h.hasTouchActionGuard('hscroll', cs.touchAction, ox, oy);
        if (issues.length) {
          seenTouch.add(el);
          touchHits.push({ ...sampleOf(el, el.getBoundingClientRect()), issues });
        }
      }
      // 2) Open scrollable drawers/sheets.
      for (const dlg of document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [data-drawer], [data-sheet]')) {
        if (touchHits.length >= 50) break;
        if (!shown(dlg)) continue;
        const dr = dlg.getBoundingClientRect();
        if (dr.width === 0 || dr.height === 0) continue;
        const scrollers = [dlg, ...dlg.querySelectorAll('*')].filter((n) => {
          const ncs = getComputedStyle(n);
          return /auto|scroll/.test(ncs.overflowY) && n.scrollHeight > n.clientHeight + 4;
        });
        for (const s of scrollers) {
          if (seenTouch.has(s)) continue;
          const scs = getComputedStyle(s);
          const { ox, oy } = effectiveOverscroll(s, scs);
          const issues = h.hasTouchActionGuard('drawer', scs.touchAction, ox, oy);
          if (issues.length) {
            seenTouch.add(s);
            touchHits.push({ ...sampleOf(s, s.getBoundingClientRect()), issues });
            break;
          }
        }
      }
      // 3) Interactive maps/canvases (skip aria-hidden decorative backgrounds and tiny nodes).
      for (const el of document.querySelectorAll('canvas:not([aria-hidden="true"]), .maplibregl-map, .leaflet-container, [data-gesture]')) {
        if (touchHits.length >= 50) break;
        if (seenTouch.has(el) || !shown(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 40) continue;
        const cs = getComputedStyle(el);
        const { ox, oy } = effectiveOverscroll(el, cs);
        const issues = h.hasTouchActionGuard('canvas', cs.touchAction, ox, oy);
        if (issues.length) {
          seenTouch.add(el);
          touchHits.push({ ...sampleOf(el, r), issues });
        }
      }
      if (touchHits.length) {
        defects.push({ id: 'MOB-TOUCH-ACTION', domain: 'MOBILE', severity: 'P2', selector: 'touch:gesture', count: touchHits.length, samples: samplesOf(touchHits),
          detail: `Missing touch-action or overscroll-behavior guard on interactive scroller/drawer/canvas: ${touchHits.slice(0, 3).map((x) => `${x.selector} (${x.issues.join(', ')})`).join('; ')}` });
      }
    }

    // MOB-VIEWPORT-ZOOM (P1): <meta name="viewport"> disables pinch-zoom or caps maximum-scale < 2.
    if (want.has('MOB-VIEWPORT-ZOOM')) {
      const zoomHits = [];
      for (const meta of document.querySelectorAll('meta[name="viewport" i]')) {
        const content = meta.getAttribute('content') || '';
        const parsed = h.parseViewportMeta(content);
        if (parsed.zoomLocked) {
          zoomHits.push({ selector: 'meta[name="viewport"]', text: content.slice(0, 80), width: 0, height: 0, issues: parsed.issues });
        }
      }
      if (zoomHits.length) {
        defects.push({ id: 'MOB-VIEWPORT-ZOOM', domain: 'MOBILE', severity: 'P1', selector: 'meta[name="viewport"]', count: zoomHits.length, samples: samplesOf(zoomHits),
          detail: `Pinch-zoom disabled by viewport meta (${zoomHits[0].issues.join('; ')}): ${zoomHits[0].text}` });
      }
    }
  }

  // ---- Fault / Error-State / Degraded-UI checks (domain STATES, desktop + mobile) ----
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

  // ERR-RAW-LEAK (P1): visible leaks of NaN, undefined, [object Object], JS stack traces, or raw JSON.
  if (want.has('ERR-RAW-LEAK')) {
    const leaks = [];
    const seenEl = new Set();
    const isCodeExample = (el) => !!el.closest('[data-code-example]');
    for (const el of document.querySelectorAll('body *')) {
      if (leaks.length >= 30) break;
      if (SKIP_TAGS.has(el.tagName) || seenEl.has(el) || !shown(el)) continue;
      if ((el.tagName === 'PRE' || el.tagName === 'CODE') && isCodeExample(el)) continue;
      if (el.closest('pre, code') && isCodeExample(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const isCodeBlock = el.tagName === 'PRE' || el.tagName === 'CODE';
      const ownText = isCodeBlock
        ? (el.textContent || '')
        : [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ');
      if (!ownText || !ownText.trim()) continue;
      const res = h.detectRawLeaks(ownText);
      if (res.leaked) {
        seenEl.add(el);
        leaks.push({ ...sampleOf(el, r), kinds: res.kinds, text: ownText.trim().replace(/\s+/g, ' ').slice(0, 80) });
      }
    }
    if (leaks.length) {
      defects.push({
        id: 'ERR-RAW-LEAK',
        domain: 'STATES',
        severity: 'P1',
        selector: 'error:raw-leak',
        count: leaks.length,
        samples: samplesOf(leaks),
        detail: `Raw runtime/debug value leaked into visible UI: ${leaks.slice(0, 3).map((x) => `${x.selector} [${x.kinds.join(', ')}] "${x.text.slice(0, 40)}"`).join('; ')}`,
      });
    }
  }

  // ERR-STUCK-LOADING (P1): visible loading indicators remain active with no error or empty-state fallback.
  if (want.has('ERR-STUCK-LOADING')) {
    const loaders = [];
    const loaderEls = new Set();
    const LOADER_SEL = '[aria-busy="true"], [role="progressbar"], [data-loading="true"], .skeleton, .spinner, .loading';
    for (const el of document.querySelectorAll(LOADER_SEL)) {
      if (SKIP_TAGS.has(el.tagName) || !shown(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      loaderEls.add(el);
      loaders.push(sampleOf(el, r));
    }
    if (!loaders.length) {
      for (const el of document.querySelectorAll('body *')) {
        if (loaders.length >= 20) break;
        if (SKIP_TAGS.has(el.tagName) || el.children.length > 2 || !shown(el)) continue;
        const txt = (el.textContent || '').trim().replace(/\s+/g, ' ');
        if (!txt || txt.length > 60 || !/^(loading|fetching|please wait)\b/i.test(txt)) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        loaderEls.add(el);
        loaders.push(sampleOf(el, r));
      }
    }
    if (loaders.length) {
      let hasFallback = false;
      const ERR_SEL = '[role="alert"], [data-error], .error, .error-banner, .error-state';
      const EMPTY_SEL = '[data-empty], .empty-state';
      for (const el of document.querySelectorAll(`${ERR_SEL}, ${EMPTY_SEL}`)) {
        if (loaderEls.has(el) || !shown(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if ((el.textContent || '').trim() || el.querySelector('svg, img, button')) { hasFallback = true; break; }
      }
      if (!hasFallback) {
        for (const el of document.querySelectorAll('body *')) {
          if (SKIP_TAGS.has(el.tagName) || loaderEls.has(el) || el.children.length > 3 || !shown(el)) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const txt = (el.textContent || '').trim().replace(/\s+/g, ' ');
          if (!txt || txt.length > 240) continue;
          if (/\b(error|failed|unable|offline|retry|try again|unavailable|no results|no data|nothing to show|empty)\b/i.test(txt)) {
            hasFallback = true;
            break;
          }
        }
      }
      if (!hasFallback) {
        defects.push({
          id: 'ERR-STUCK-LOADING',
          domain: 'STATES',
          severity: 'P1',
          selector: 'error:stuck-loading',
          count: loaders.length,
          samples: samplesOf(loaders),
          detail: `Loading indicator remained active with no error or empty-state fallback: ${brief(loaders)}`,
        });
      }
    }
  }

  // ERR-NO-RECOVERY (P2): visible error banner/alert/fallback lacks recovery control OR is clipped/overlapped by fixed chrome.
  if (want.has('ERR-NO-RECOVERY')) {
    const ERR_SEL = '[role="alert"], [data-error], .error-banner, .error-state';
    const rawContainers = [...document.querySelectorAll(ERR_SEL)].filter((el) => {
      if (SKIP_TAGS.has(el.tagName) || !shown(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && (el.textContent || '').trim().length > 0;
    });
    // Keep outermost error containers so a retry button sibling of [role="alert"] inside .error-state counts.
    let containers = rawContainers.filter((el) => !rawContainers.some((o) => o !== el && o.contains(el)));
    if (!containers.length) {
      const ERR_COPY = /\b(error|failed|unable to|something went wrong|offline|rate limit|too many requests|unavailable|500|429)\b/i;
      const textHits = [];
      for (const el of document.querySelectorAll('section, article, main, aside, div, p')) {
        if (SKIP_TAGS.has(el.tagName) || !shown(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const txt = (el.textContent || '').trim().replace(/\s+/g, ' ');
        if (!txt || txt.length > 400 || !ERR_COPY.test(txt)) continue;
        textHits.push(el);
      }
      // Keep tightest matching error blocks.
      containers = textHits.filter((el) => !textHits.some((o) => o !== el && el.contains(o)));
    }
    const RECOVERY_RE = /\b(retry|try again|reload|refresh|back|dismiss|close|home|reconnect|reset|clear)\b/i;
    const issues = [];
    for (const el of containers) {
      if (issues.length >= 20) break;
      const r = el.getBoundingClientRect();
      const box = boxOf(r);
      let hasRecovery = false;
      for (const ctrl of el.querySelectorAll('button, a[href], [role="button"]')) {
        if (!shown(ctrl)) continue;
        if (ctrl.disabled || ctrl.getAttribute('aria-disabled') === 'true') continue;
        const cr = ctrl.getBoundingClientRect();
        if (cr.width <= 0 || cr.height <= 0) continue;
        const label = `${ctrl.getAttribute('aria-label') || ''} ${ctrl.textContent || ''}`.trim();
        if (RECOVERY_RE.test(label) || el.contains(ctrl)) { hasRecovery = true; break; }
      }
      const clipped = r.left < -2 || r.right > vw + 2 || r.top < -2 || r.bottom > vh + 2;
      let overlapChrome = null;
      for (const f of floatingChrome(el)) {
        if (h.boxOverlap(box, boxOf(f.r), 4)) {
          overlapChrome = sampleOf(f.el, f.r).selector;
          break;
        }
      }
      if (!hasRecovery || clipped || overlapChrome) {
        const reasons = [];
        if (!hasRecovery) reasons.push('no visible recovery control');
        if (clipped) reasons.push(`clipped outside viewport (${Math.round(r.left)},${Math.round(r.top)}..${Math.round(r.right)},${Math.round(r.bottom)} vs ${vw}x${vh})`);
        if (overlapChrome) reasons.push(`overlapped by fixed chrome ${overlapChrome}`);
        issues.push({ ...sampleOf(el, r), reason: reasons.join('; ') });
      }
    }
    if (issues.length) {
      defects.push({
        id: 'ERR-NO-RECOVERY',
        domain: 'STATES',
        severity: 'P2',
        selector: 'error:no-recovery',
        count: issues.length,
        samples: samplesOf(issues),
        detail: `Error state lacks recovery control or is clipped/obscured: ${issues.slice(0, 3).map((x) => `${x.selector} (${x.reason})`).join('; ')}`,
      });
    }
  }

  return { defects };
}

/** One evaluate-able expression: `(inPage)(opts, helpers)`. */
export function pageScript(opts) {
  return `(${inPage.toString()})(${JSON.stringify(opts)}, ${helpersSource()})`;
}

/** Run checks on the current page state. @returns {Promise<{defects: object[]}>} */
export function runPageChecks(page, { checks, ...extra }) {
  return page.evaluate(pageScript({ mode: 'checks', checks, ...extra }));
}

export const pageMode = (page, mode, extra = {}) => page.evaluate(pageScript({ mode, ...extra }));

export const CHECKPOINT_CHECKS = ['TYP-CLIP', 'LAY-COLLIDE', 'IA-BURIED-SIBLINGS', 'CX-EMOJI-OVERUSE', 'TYP-WALL-OF-TEXT', 'MAP-MARKER-QUALITY'];
export const REST_CHECKS = ['LAY-COLLIDE', 'TYP-CLIP', 'LAY-DEADSPACE', 'IA-BURIED-SIBLINGS', 'CX-EMOJI-OVERUSE', 'TYP-WALL-OF-TEXT', 'MAP-MARKER-QUALITY'];
export const MOBILE_REST_CHECKS = ['MOB-INPUT', 'MOB-VIEWPORT-HEIGHT', 'MOB-HOVERONLY', 'MOB-TOUCH-ACTION', 'MOB-VIEWPORT-ZOOM', 'MOB-KEYBOARD-MEDIA'];
export const MOBILE_DYNAMIC_CHECKS = ['MOB-VIEWPORT-HEIGHT', 'MOB-KEYBOARD-OCCLUDE', 'MOB-KEYBOARD-COLLAPSE'];
export const MOBILE_CHECKS = ['MOB-INPUT', 'MOB-VIEWPORT-HEIGHT', 'MOB-KEYBOARD-OCCLUDE', 'MOB-KEYBOARD-COLLAPSE', 'MOB-KEYBOARD-MEDIA', 'MOB-HOVERONLY', 'MOB-TOUCH-ACTION', 'MOB-VIEWPORT-ZOOM'];
export const FAULT_CHECKS = ['ERR-RAW-LEAK', 'ERR-STUCK-LOADING', 'ERR-NO-RECOVERY'];
