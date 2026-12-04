/**
 * ui-ux-auditor: Pure, dependency-free in-page DOM, geometry, mobile CSS guardrail,
 * accessibility, and Web Vitals auditor.
 *
 * Works both as:
 *   1. Self-returning IIFE for page.evaluate() / Browser MCP eval (CSP-safe)
 *   2. Reusable window.__uiUxAuditRun() callable after interactive flow steps
 */
(() => {
  const MAX_ITEMS = 40;
  const MAX_INVENTORY = 150;

  function round(n, digits = 1) {
    const f = 10 ** digits;
    return Math.round(n * f) / f;
  }

  function trimText(s, max = 80) {
    const clean = String(s || '').replace(/\s+/g, ' ').trim();
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  }

  function isVisuallyHidden(el, style) {
    const r = el.getBoundingClientRect();
    if (r.width <= 1 && r.height <= 1 && (style.overflow === 'hidden' || style.clip !== 'auto' || style.clipPath !== 'none')) {
      return true;
    }
    if (style.position === 'absolute' && style.clip === 'rect(0px, 0px, 0px, 0px)') {
      return true;
    }
    return false;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false;
    }
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    if (isVisuallyHidden(el, style)) return false;
    return true;
  }

  function getSelectorHint(el) {
    if (!el || el.nodeType !== 1) return '';
    const tag = el.tagName.toLowerCase();
    if (el.id) return `${tag}#${CSS.escape(el.id)}`;
    const testId = el.getAttribute('data-testid') || el.getAttribute('data-test');
    if (testId) return `${tag}[data-testid="${testId}"]`;
    const aria = el.getAttribute('aria-label');
    if (aria) return `${tag}[aria-label="${trimText(aria, 32)}"]`;
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\s+/).filter((c) => c && !/^(hover|focus|active|sm:|md:|lg:|xl:)/.test(c)).slice(0, 2)
      : [];
    return cls.length ? `${tag}.${cls.join('.')}` : tag;
  }

  function getAccessibleName(el) {
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel && ariaLabel.trim()) return trimText(ariaLabel);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/).map((id) => {
        const ref = document.getElementById(id);
        return ref ? ref.textContent : '';
      }).filter(Boolean);
      if (parts.length) return trimText(parts.join(' '));
    }
    if (el.tagName === 'IMG') {
      const alt = el.getAttribute('alt');
      if (alt !== null) return trimText(alt);
    }
    if (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA') {
      if (el.id) {
        const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl && lbl.textContent.trim()) return trimText(lbl.textContent);
      }
      const wrapLabel = el.closest('label');
      if (wrapLabel && wrapLabel.textContent.trim()) return trimText(wrapLabel.textContent);
      const placeholder = el.getAttribute('placeholder');
      if (placeholder && placeholder.trim()) return trimText(placeholder);
    }
    const text = trimText(el.innerText || el.textContent || '');
    if (text) return text;
    const title = el.getAttribute('title');
    if (title && title.trim()) return trimText(title);
    const imgAlt = el.querySelector('img[alt]')?.getAttribute('alt');
    if (imgAlt && imgAlt.trim()) return trimText(imgAlt);
    const svgTitle = el.querySelector('svg title')?.textContent;
    if (svgTitle && svgTitle.trim()) return trimText(svgTitle);
    return '';
  }

  function getLandmark(el) {
    const lm = el.closest('header, nav, main, aside, footer, [role="banner"], [role="navigation"], [role="main"], [role="complementary"], [role="contentinfo"], [role="dialog"], [role="toolbar"]');
    if (!lm) return 'body';
    return lm.getAttribute('role') || lm.tagName.toLowerCase();
  }

  function hasHorizontalScrollAncestor(el) {
    let cur = el.parentElement;
    while (cur && cur !== document.documentElement) {
      const st = window.getComputedStyle(cur);
      if ((st.overflowX === 'auto' || st.overflowX === 'scroll') && cur.scrollWidth > cur.clientWidth + 1) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  let colorCtx = null;
  function parseColor(str) {
    if (!str || str === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    const m = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)/i);
    if (m) {
      let a = 1;
      if (m[4] !== undefined) {
        a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
      }
      return { r: parseFloat(m[1]), g: parseFloat(m[2]), b: parseFloat(m[3]), a };
    }
    try {
      if (!colorCtx) {
        const c = document.createElement('canvas');
        c.width = 1;
        c.height = 1;
        colorCtx = c.getContext('2d', { willReadFrequently: true });
      }
      if (!colorCtx) return null;
      colorCtx.clearRect(0, 0, 1, 1);
      colorCtx.fillStyle = 'rgba(0,0,0,0)';
      colorCtx.fillStyle = str;
      colorCtx.fillRect(0, 0, 1, 1);
      const d = colorCtx.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
    } catch {
      return null;
    }
  }

  function blend(fg, bg) {
    const a = fg.a + bg.a * (1 - fg.a);
    if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
      g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
      b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
      a,
    };
  }

  function relativeLuminance(c) {
    const chan = [c.r, c.g, c.b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
  }

  function contrastRatio(c1, c2) {
    const l1 = relativeLuminance(c1);
    const l2 = relativeLuminance(c2);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  }

  function resolveOpaqueBg(el) {
    const layers = [];
    const elRect = el.getBoundingClientRect();
    const selfBg = parseColor(window.getComputedStyle(el).backgroundColor);
    if (selfBg && selfBg.a < 0.05 && el.parentElement) {
      // Check if an absolutely positioned sibling backdrop (e.g., sliding segmented-control thumb) covers this element
      for (const sib of el.parentElement.children) {
        if (sib === el) continue;
        const sibSt = window.getComputedStyle(sib);
        if (sibSt.position !== 'absolute') continue;
        const sibBg = parseColor(sibSt.backgroundColor);
        if (!sibBg || sibBg.a < 0.1) continue;
        const sr = sib.getBoundingClientRect();
        if (sr.left <= elRect.left + 4 && sr.right >= elRect.right - 4 && sr.top <= elRect.top + 4 && sr.bottom >= elRect.bottom - 4) {
          layers.push(sibBg);
          if (sibBg.a >= 0.99) return sibBg;
          break;
        }
      }
    }
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const st = window.getComputedStyle(cur);
      if (st.backgroundImage && st.backgroundImage !== 'none') {
        return null; // gradient/image backdrop — unverifiable deterministically
      }
      const c = parseColor(st.backgroundColor);
      if (!c) return null;
      if (c.a > 0) layers.push(c);
      if (c.a >= 0.99) break;
      cur = cur.parentElement;
    }
    let acc = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      acc = blend(layers[i], acc);
    }
    return acc;
  }

  function collectStyleRules() {
    const rules = [];
    let unreadableStylesheets = 0;

    function walk(ruleList) {
      for (const rule of ruleList) {
        if (rule.type === 1) {
          // CSSStyleRule
          rules.push(rule);
        } else if (rule.type === 4) {
          // CSSMediaRule
          try {
            if (!rule.conditionText || window.matchMedia(rule.conditionText).matches) {
              walk(rule.cssRules);
            }
          } catch {
            // ignore unsupported media queries
          }
        } else if (rule.type === 12) {
          // CSSSupportsRule
          try {
            if (!rule.conditionText || CSS.supports(rule.conditionText)) {
              walk(rule.cssRules);
            }
          } catch {
            // ignore
          }
        } else if (rule.cssRules) {
          walk(rule.cssRules);
        }
      }
    }

    for (const sheet of document.styleSheets) {
      try {
        if (sheet.cssRules) walk(sheet.cssRules);
      } catch {
        unreadableStylesheets += 1;
      }
    }
    return { rules, unreadableStylesheets };
  }

  function getElementStateTag(el) {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return 'disabled';
    if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current')) return 'selected';
    if (el.getAttribute('aria-expanded') === 'true') return 'expanded';
    if (el.getAttribute('aria-pressed') === 'true' || el.checked === true) return 'active';
    const dataState = el.getAttribute('data-state') || el.getAttribute('data-status') || el.getAttribute('data-severity') || el.getAttribute('data-level');
    if (dataState) return dataState.toLowerCase();
    const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
    if (/\b(danger|critical|error|alert)\b/.test(cls)) return 'danger';
    if (/\b(warn|warning|caution)\b/.test(cls)) return 'warning';
    if (/\b(empty|none)\b/.test(cls)) return 'empty';
    return 'normal';
  }

  function runAudit(options = {}) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const vv = window.visualViewport;
    const visualWidth = vv ? Math.round(vv.width * (vv.scale || 1)) : vw;
    const expectedWidth = Number(options?.expectedWidth) || Math.min(vw, visualWidth);
    const zoomedOutPx = Math.max(0, Math.round(vw - expectedWidth));
    const isMobileViewport = expectedWidth <= 768;
    const scrollWidth = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0);
    const scrollHeight = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);

    // 1. Horizontal Overflow (catches both scrollbar overflow and mobile zoom-out overflow)
    const overflowPx = Math.max(0, Math.round(scrollWidth - expectedWidth), zoomedOutPx);
    const overflowOffenders = [];
    if (overflowPx > 1) {
      const allEls = document.querySelectorAll('body *');
      for (const el of allEls) {
        if (overflowOffenders.length >= 25) break;
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.right > expectedWidth + 1 || r.left < -1) {
          if (hasHorizontalScrollAncestor(el)) continue;
          overflowOffenders.push({
            selector: getSelectorHint(el),
            left: round(r.left),
            right: round(r.right),
            width: round(r.width),
            overflowRightPx: round(Math.max(0, r.right - expectedWidth)),
            overflowLeftPx: round(Math.max(0, -r.left)),
          });
        }
      }
    }

    // 2. Interactive Inventory & Equivalence Classes
    const interactiveSelector = [
      'a[href]',
      'button',
      'input:not([type="hidden"])',
      'select',
      'textarea',
      'summary',
      '[role="button"]',
      '[role="link"]',
      '[role="tab"]',
      '[role="switch"]',
      '[role="menuitem"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="combobox"]',
      '[role="slider"]',
      '[role="dialog"]',
      '[tabindex]:not([tabindex="-1"])',
      '[onclick]',
      '[aria-haspopup]',
      '[aria-controls]',
      '[aria-expanded]',
      '[data-interactive]',
      '.maplibregl-ctrl button',
      'canvas.maplibregl-canvas',
    ].join(',');

    const rawInteractive = Array.from(document.querySelectorAll(interactiveSelector)).filter(isVisible);
    const classMap = new Map();
    const inventoryItems = [];

    for (const el of rawInteractive) {
      const r = el.getBoundingClientRect();
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag);
      const name = getAccessibleName(el);
      const landmark = getLandmark(el);
      const state = getElementStateTag(el);
      const selector = getSelectorHint(el);
      const parentSig = el.parentElement ? el.parentElement.tagName.toLowerCase() : 'root';
      const stableCls = typeof el.className === 'string'
        ? el.className.trim().split(/\s+/).filter((c) => c && !/\d/.test(c)).slice(0, 2).sort().join('.')
        : '';
      const signature = `${landmark}>${parentSig}>${tag}[role=${role}]${stableCls ? `.${stableCls}` : ''}`;

      const item = {
        selector,
        tag,
        role,
        name,
        landmark,
        state,
        rect: { x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height) },
      };

      if (inventoryItems.length < MAX_INVENTORY) {
        inventoryItems.push(item);
      }

      if (!classMap.has(signature)) {
        classMap.set(signature, {
          signature,
          count: 0,
          states: new Set(),
          representatives: {},
        });
      }
      const group = classMap.get(signature);
      group.count += 1;
      group.states.add(state);
      if (!group.representatives[state]) {
        group.representatives[state] = { selector, name, rect: item.rect };
      }
    }

    const equivalenceClasses = Array.from(classMap.values()).map((g) => ({
      signature: g.signature,
      count: g.count,
      states: Array.from(g.states),
      representatives: g.representatives,
    }));

    // 3. Small Touch Targets (< 44x44px) & Tight Tap Spacing (< 8px) on Mobile/Tablet
    const smallTargets = [];
    const tightSpacingPairs = [];
    const tapControls = rawInteractive.filter((el) => el.tagName !== 'CANVAS' && el.getAttribute('role') !== 'dialog');

    if (isMobileViewport) {
      for (const el of tapControls) {
        const r = el.getBoundingClientRect();
        if (r.width < 44 || r.height < 44) {
          if (smallTargets.length < MAX_ITEMS) {
            const inlineLink = el.tagName === 'A' && Boolean(el.closest('p, li, dd, blockquote'));
            smallTargets.push({
              selector: getSelectorHint(el),
              name: getAccessibleName(el),
              width: round(r.width),
              height: round(r.height),
              inlineLink,
            });
          }
        }
      }

      // Pairwise edge-to-edge gap check (< 8px)
      const measured = tapControls.slice(0, 120).map((el) => ({
        el,
        r: el.getBoundingClientRect(),
        selector: getSelectorHint(el),
        name: getAccessibleName(el),
      }));

      for (let i = 0; i < measured.length && tightSpacingPairs.length < 30; i += 1) {
        for (let j = i + 1; j < measured.length && tightSpacingPairs.length < 30; j += 1) {
          const a = measured[i];
          const b = measured[j];
          if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
          const dx = Math.max(0, Math.max(a.r.left - b.r.right, b.r.left - a.r.right));
          const dy = Math.max(0, Math.max(a.r.top - b.r.bottom, b.r.top - a.r.bottom));
          const gap = Math.hypot(dx, dy);
          if (gap > 0 && gap < 8) {
            tightSpacingPairs.push({
              a: { selector: a.selector, name: a.name },
              b: { selector: b.selector, name: b.name },
              gapPx: round(gap),
            });
          }
        }
      }
    }

    // 4. Floating / Sticky / Modal Bounding-Box Overlaps
    const floatingEls = [];
    for (const el of document.querySelectorAll('body *')) {
      if (!isVisible(el)) continue;
      const st = window.getComputedStyle(el);
      const isFloating = st.position === 'fixed' || st.position === 'sticky' ||
        el.getAttribute('role') === 'dialog' || el.getAttribute('aria-modal') === 'true' ||
        (el.tagName === 'DIALOG' && el.hasAttribute('open'));
      if (!isFloating) continue;
      const r = el.getBoundingClientRect();
      if (r.width * r.height < 100) continue;
      if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
      floatingEls.push({ el, r, position: st.position, selector: getSelectorHint(el) });
    }

    const floatingPairs = [];
    for (let i = 0; i < floatingEls.length && floatingPairs.length < 25; i += 1) {
      for (let j = i + 1; j < floatingEls.length && floatingPairs.length < 25; j += 1) {
        const a = floatingEls[i];
        const b = floatingEls[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        const overlapW = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
        const overlapH = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
        if (overlapW >= 4 && overlapH >= 4) {
          const area = overlapW * overlapH;
          const minArea = Math.min(a.r.width * a.r.height, b.r.width * b.r.height);
          floatingPairs.push({
            a: a.selector,
            b: b.selector,
            overlapPx: { width: round(overlapW), height: round(overlapH), area: round(area, 0) },
            overlapPctMin: round((area / minArea) * 100),
          });
        }
      }
    }

    // 5. Unintended Clipped Text (scrollWidth > clientWidth without ellipsis)
    const clippedText = [];
    for (const el of document.querySelectorAll('body *')) {
      if (clippedText.length >= MAX_ITEMS) break;
      if (!isVisible(el)) continue;
      if (el.children.length > 2) continue;
      const text = trimText(el.textContent, 60);
      if (!text) continue;
      const st = window.getComputedStyle(el);
      if ((st.overflowX === 'hidden' || st.overflowX === 'clip') && st.textOverflow !== 'ellipsis') {
        if (el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0) {
          if (el.closest('.tape, [data-marquee], [data-ticker]')) continue;
          clippedText.push({
            selector: getSelectorHint(el),
            text,
            clientWidth: el.clientWidth,
            scrollWidth: el.scrollWidth,
            clippedPx: el.scrollWidth - el.clientWidth,
          });
        }
      }
    }

    // 6. Mobile Input font-size < 16px (iOS Safari auto-zoom trap)
    const smallInputs = [];
    if (isMobileViewport) {
      const inputs = document.querySelectorAll('input, select, textarea');
      for (const el of inputs) {
        if (smallInputs.length >= MAX_ITEMS) break;
        if (!isVisible(el)) continue;
        if (el.tagName === 'INPUT') {
          const t = (el.getAttribute('type') || 'text').toLowerCase();
          if (['hidden', 'checkbox', 'radio', 'range', 'file', 'button', 'submit', 'reset', 'image', 'color'].includes(t)) {
            continue;
          }
        }
        const fontSize = parseFloat(window.getComputedStyle(el).fontSize);
        if (!Number.isNaN(fontSize) && fontSize < 16) {
          smallInputs.push({
            selector: getSelectorHint(el),
            name: getAccessibleName(el),
            fontSizePx: round(fontSize),
          });
        }
      }
    }

    // 7. Mobile CSS Guardrails (100vh trap, safe-area gaps, modal scroll/bounce, hover-only disclosures)
    const { rules, unreadableStylesheets } = collectStyleRules();
    const viewportHeightTraps = [];
    const safeAreaGaps = [];
    const modalScrollTraps = [];
    const hoverOnlyDisclosures = [];

    // Helper: check if any matching CSS rule or inline style matches regex
    function matchedCssTexts(el) {
      const texts = [];
      const inline = el.getAttribute('style');
      if (inline) texts.push(inline);
      for (const rule of rules) {
        try {
          if (el.matches(rule.selectorText)) {
            texts.push(rule.style.cssText);
          }
        } catch {
          // ignore complex/pseudo selectors that fail matches()
        }
      }
      return texts.join('; ');
    }

    // 7a. 100vh without 100dvh / 100svh
    const seenVhSelectors = new Set();
    for (const rule of rules) {
      const css = rule.style.cssText || '';
      if (/\b100vh\b/i.test(css) && !/\b100(?:d|s)vh\b/i.test(css)) {
        if (!seenVhSelectors.has(rule.selectorText) && viewportHeightTraps.length < 20) {
          seenVhSelectors.add(rule.selectorText);
          viewportHeightTraps.push({
            selector: trimText(rule.selectorText, 90),
            source: 'stylesheet',
            detail: 'Uses raw 100vh without 100dvh or 100svh fallback',
          });
        }
      }
    }
    for (const el of document.querySelectorAll('[style*="100vh"]')) {
      if (!isVisible(el) || viewportHeightTraps.length >= 25) continue;
      const inline = el.getAttribute('style') || '';
      if (/\b100vh\b/i.test(inline) && !/\b100(?:d|s)vh\b/i.test(inline)) {
        viewportHeightTraps.push({
          selector: getSelectorHint(el),
          source: 'inline-style',
          detail: 'Inline style uses 100vh without 100dvh or 100svh',
        });
      }
    }

    // 7b. Safe-area inset gaps on top/bottom fixed elements
    for (const item of floatingEls) {
      if (safeAreaGaps.length >= 20) break;
      if (item.position !== 'fixed') continue;
      const nearTop = item.r.top <= 24 && item.r.height < vh * 0.6;
      const nearBottom = (vh - item.r.bottom) <= 24 && item.r.height < vh * 0.6;
      if (!nearTop && !nearBottom) continue;
      const css = matchedCssTexts(item.el);
      if (nearBottom && !/safe-area-inset-bottom/i.test(css)) {
        safeAreaGaps.push({
          selector: item.selector,
          edge: 'bottom',
          distancePx: round(Math.max(0, vh - item.r.bottom)),
          detail: 'Fixed bottom element lacks env(safe-area-inset-bottom)',
        });
      }
      if (nearTop && !/safe-area-inset-top/i.test(css)) {
        safeAreaGaps.push({
          selector: item.selector,
          edge: 'top',
          distancePx: round(Math.max(0, item.r.top)),
          detail: 'Fixed top element lacks env(safe-area-inset-top)',
        });
      }
    }

    // 7c. Modal / bottom-sheet scroll & iOS overscroll bounce traps
    const modalCandidates = document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog[open], [data-drawer], [data-sheet]');
    for (const el of modalCandidates) {
      if (modalScrollTraps.length >= 20) break;
      if (!isVisible(el)) continue;
      const st = window.getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const issues = [];
      const scrollable = st.overflowY === 'auto' || st.overflowY === 'scroll';
      if ((el.scrollHeight > el.clientHeight + 2 || r.height >= vh * 0.85) && !scrollable) {
        issues.push(`overflow-y is "${st.overflowY}" on tall/overflowing dialog`);
      }
      const ob = (st.overscrollBehaviorY || st.overscrollBehavior || '').toLowerCase();
      if (!ob.includes('contain') && !ob.includes('none')) {
        issues.push(`overscroll-behavior is "${ob || 'auto'}" (missing contain)`);
      }
      if (issues.length) {
        modalScrollTraps.push({
          selector: getSelectorHint(el),
          heightPx: round(r.height),
          scrollHeightPx: el.scrollHeight,
          issues,
        });
      }
    }

    // 7d. Hover-only disclosures in stylesheets
    const nonHoverSelectors = new Set();
    for (const rule of rules) {
      const sel = rule.selectorText || '';
      if (/:(focus|focus-within|focus-visible|active)\b|\[aria-expanded|\.(open|active|show)\b/i.test(sel)) {
        const normalized = sel
          .replace(/:(focus-within|focus-visible|focus|active)\b/gi, '')
          .replace(/\[aria-expanded[^\]]*\]/gi, '')
          .replace(/\.(open|active|show)\b/gi, '')
          .replace(/\s+/g, ' ')
          .trim();
        nonHoverSelectors.add(normalized);
      }
    }
    const seenHover = new Set();
    for (const rule of rules) {
      if (hoverOnlyDisclosures.length >= 20) break;
      const sel = rule.selectorText || '';
      if (!/:hover\b/i.test(sel)) continue;
      if (/:(focus|focus-within|focus-visible|active)\b/i.test(sel)) continue;
      const css = rule.style.cssText || '';
      const revealsUi = /\b(display\s*:\s*(block|flex|grid|inline-block|inline-flex)|visibility\s*:\s*visible|opacity\s*:\s*(1|0\.[7-9])|pointer-events\s*:\s*auto|max-height\s*:\s*[1-9])/i.test(css);
      if (!revealsUi) continue;
      const base = sel.replace(/:hover\b/gi, '').replace(/\s+/g, ' ').trim();
      if (nonHoverSelectors.has(base) || seenHover.has(sel)) continue;
      seenHover.add(sel);
      hoverOnlyDisclosures.push({
        selector: trimText(sel, 100),
        cssSnippet: trimText(css, 100),
      });
    }

    // 8. Accessibility Basics
    const missingAccessibleNames = [];
    for (const el of rawInteractive) {
      if (missingAccessibleNames.length >= 25) break;
      if (el.tagName === 'CANVAS' || el.getAttribute('role') === 'dialog') continue;
      if (!getAccessibleName(el)) {
        missingAccessibleNames.push({
          selector: getSelectorHint(el),
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role') || null,
        });
      }
    }
    for (const img of document.querySelectorAll('img')) {
      if (missingAccessibleNames.length >= 30) break;
      if (!isVisible(img)) continue;
      if (img.getAttribute('role') === 'presentation' || img.getAttribute('aria-hidden') === 'true') continue;
      if (!img.hasAttribute('alt')) {
        missingAccessibleNames.push({
          selector: getSelectorHint(img),
          tag: 'img',
          issue: 'missing alt attribute',
        });
      }
    }

    const brokenFormLabels = [];
    for (const el of document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), select, textarea')) {
      if (brokenFormLabels.length >= 25) break;
      if (!isVisible(el)) continue;
      const hasAria = Boolean(el.getAttribute('aria-label') || el.getAttribute('aria-labelledby'));
      const hasFor = el.id ? Boolean(document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) : false;
      const hasWrap = Boolean(el.closest('label'));
      if (!hasAria && !hasFor && !hasWrap) {
        brokenFormLabels.push({ selector: getSelectorHint(el), issue: 'missing associated label or aria-label' });
      }
    }
    for (const lbl of document.querySelectorAll('label[for]')) {
      if (brokenFormLabels.length >= 30) break;
      const targetId = lbl.getAttribute('for');
      if (targetId && !document.getElementById(targetId)) {
        brokenFormLabels.push({ selector: getSelectorHint(lbl), issue: `dangling label[for="${targetId}"]` });
      }
    }

    const headingIssues = [];
    const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6')).filter(isVisible);
    const h1Count = headings.filter((h) => h.tagName === 'H1').length;
    if (h1Count === 0) headingIssues.push({ issue: 'missing visible h1' });
    if (h1Count > 1) headingIssues.push({ issue: `multiple visible h1 elements (${h1Count})` });
    let prevLevel = 0;
    for (const h of headings) {
      const level = parseInt(h.tagName.slice(1), 10);
      if (prevLevel > 0 && level > prevLevel + 1) {
        headingIssues.push({
          issue: `skipped heading level h${prevLevel} -> h${level}`,
          selector: getSelectorHint(h),
          text: trimText(h.textContent, 50),
        });
      }
      prevLevel = level;
    }

    // Contrast spot-check on visible text leaves
    const contrastFlags = [];
    let contrastUnverifiableCount = 0;
    const textCandidates = document.querySelectorAll('h1, h2, h3, h4, h5, h6, p, a, button, label, span, li, td, th, small');
    for (const el of textCandidates) {
      if (contrastFlags.length >= 25) break;
      if (!isVisible(el)) continue;
      if (el.children.length > 0 && !Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim())) {
        continue;
      }
      const txt = trimText(el.textContent, 40);
      if (!txt) continue;
      const st = window.getComputedStyle(el);
      const fgRaw = parseColor(st.color);
      const bg = resolveOpaqueBg(el);
      if (!fgRaw || !bg) {
        contrastUnverifiableCount += 1;
        continue;
      }
      const fg = fgRaw.a < 1 ? blend(fgRaw, bg) : fgRaw;
      const ratio = contrastRatio(fg, bg);
      const fontSize = parseFloat(st.fontSize) || 16;
      const fontWeight = parseInt(st.fontWeight, 10) || 400;
      const isLarge = fontSize >= 24 || (fontSize >= 18.67 && fontWeight >= 700);
      const threshold = isLarge ? 3.0 : 4.5;
      if (ratio < threshold) {
        contrastFlags.push({
          selector: getSelectorHint(el),
          text: txt,
          ratio: round(ratio, 2),
          required: threshold,
          fontSizePx: round(fontSize),
          color: st.color,
        });
      }
    }

    // color-scheme parity check
    const rootStyle = window.getComputedStyle(document.documentElement);
    const colorScheme = (rootStyle.colorScheme || 'normal').trim().toLowerCase();
    const pageBg = resolveOpaqueBg(document.body || document.documentElement);
    let colorSchemeMismatch = null;
    if (pageBg) {
      const lum = relativeLuminance(pageBg);
      const isDarkSurface = lum < 0.2;
      const isLightSurface = lum > 0.7;
      if (isDarkSurface && !colorScheme.includes('dark')) {
        colorSchemeMismatch = {
          surface: 'dark',
          backgroundLuminance: round(lum, 3),
          colorScheme,
          detail: 'Dark page surface lacks color-scheme: dark (native scrollbars/selects may render bright white)',
        };
      } else if (isLightSurface && colorScheme === 'dark') {
        colorSchemeMismatch = {
          surface: 'light',
          backgroundLuminance: round(lum, 3),
          colorScheme,
          detail: 'Light page surface declares color-scheme: dark',
        };
      }
    }

    // 9. Web Vitals Snapshot
    const injectedVitals = window.__uiUxVitals || {};
    let lcpMs = injectedVitals.lcpMs ?? null;
    let lcpElement = injectedVitals.lcpElement ?? null;
    let cls = injectedVitals.cls ?? null;
    let fcpMs = null;
    let ttfbMs = null;

    try {
      const paints = performance.getEntriesByType('paint');
      const fcp = paints.find((p) => p.name === 'first-contentful-paint');
      if (fcp) fcpMs = round(fcp.startTime, 0);
      const nav = performance.getEntriesByType('navigation')[0];
      if (nav) ttfbMs = round(nav.responseStart, 0);
      if (lcpMs === null) {
        const lcpEntries = performance.getEntriesByType('largest-contentful-paint');
        if (lcpEntries.length) {
          const last = lcpEntries[lcpEntries.length - 1];
          lcpMs = round(last.startTime, 0);
          lcpElement = last.element ? getSelectorHint(last.element) : null;
        }
      }
      if (cls === null) {
        const shifts = performance.getEntriesByType('layout-shift');
        if (shifts.length) {
          cls = round(shifts.filter((s) => !s.hadRecentInput).reduce((sum, s) => sum + s.value, 0), 4);
        }
      }
    } catch {
      // ignore Performance API restrictions
    }

    return {
      url: window.location.href,
      viewport: {
        width: vw,
        height: vh,
        devicePixelRatio: round(window.devicePixelRatio || 1, 2),
        isMobileViewport,
        scrollWidth,
        scrollHeight,
      },
      overflow: {
        hasHorizontalOverflow: overflowPx > 1,
        overflowPx,
        zoomedOutPx,
        offenders: overflowOffenders,
      },
      interactiveInventory: {
        totalVisible: rawInteractive.length,
        uniqueClassCount: equivalenceClasses.length,
        truncated: rawInteractive.length > MAX_INVENTORY,
        equivalenceClasses,
        items: inventoryItems,
      },
      smallTouchTargets: {
        applicable: isMobileViewport,
        thresholdPx: 44,
        count: smallTargets.length,
        items: smallTargets,
        tightSpacingThresholdPx: 8,
        tightSpacingCount: tightSpacingPairs.length,
        tightSpacingPairs,
      },
      floatingOverlaps: {
        count: floatingPairs.length,
        pairs: floatingPairs,
      },
      clippedText: {
        count: clippedText.length,
        items: clippedText,
      },
      smallInputs: {
        applicable: isMobileViewport,
        thresholdPx: 16,
        count: smallInputs.length,
        items: smallInputs,
      },
      mobileCssGuardrails: {
        unreadableStylesheets,
        viewportHeightTraps,
        safeAreaGaps,
        modalScrollTraps,
        hoverOnlyDisclosures,
      },
      a11yBasics: {
        lang: document.documentElement.getAttribute('lang') || null,
        hasMainLandmark: Boolean(document.querySelector('main, [role="main"]')),
        missingAccessibleNames,
        brokenFormLabels,
        headingIssues,
        contrastFlags,
        contrastUnverifiableCount,
        colorSchemeMismatch,
      },
      webVitals: {
        lcpMs,
        lcpElement,
        cls,
        fcpMs,
        ttfbMs,
        status: lcpMs !== null || fcpMs !== null ? 'OK' : 'PARTIAL',
      },
    };
  }

  if (typeof window !== 'undefined') {
    window.__uiUxAuditRun = runAudit;
  }
  return runAudit();
})();
