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

export const HELPERS = { intervalCoverage, groupRows, strandedSeparators, perfSeverity, panelShift, boxOverlap, extractEmojis, analyzeTextWall, checkMarkerBadge };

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

  return { defects };
}

/** One evaluate-able expression: `(inPage)(opts, helpers)`. */
export function pageScript(opts) {
  return `(${inPage.toString()})(${JSON.stringify(opts)}, ${helpersSource()})`;
}

/** Run checks on the current page state. @returns {Promise<{defects: object[]}>} */
export function runPageChecks(page, { checks }) {
  return page.evaluate(pageScript({ mode: 'checks', checks }));
}

export const pageMode = (page, mode, extra = {}) => page.evaluate(pageScript({ mode, ...extra }));

export const CHECKPOINT_CHECKS = ['TYP-CLIP', 'LAY-COLLIDE', 'IA-BURIED-SIBLINGS', 'CX-EMOJI-OVERUSE', 'TYP-WALL-OF-TEXT', 'MAP-MARKER-QUALITY'];
export const REST_CHECKS = ['LAY-COLLIDE', 'TYP-CLIP', 'LAY-DEADSPACE', 'IA-BURIED-SIBLINGS', 'CX-EMOJI-OVERUSE', 'TYP-WALL-OF-TEXT', 'MAP-MARKER-QUALITY'];
