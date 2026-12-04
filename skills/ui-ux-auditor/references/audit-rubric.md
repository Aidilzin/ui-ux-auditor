# Visual Craft, Accessibility & Report Rubric

Read this document before executing **Phase 4** and **Phase 5**.

## Table of Contents

- [1. Visual & UX Craft Criteria](#1-visual--ux-craft-criteria)
- [2. Mobile Ergonomics & Emulator Guardrails](#2-mobile-ergonomics--emulator-guardrails)
- [3. Accessibility & Keyboard-Only Criteria](#3-accessibility--keyboard-only-criteria)
- [4. Scorecard Rubric (1–5) & Ship Verdict](#4-scorecard-rubric-15--ship-verdict)
- [5. Finding Severity Taxonomy (`P0`–`P3`)](#5-finding-severity-taxonomy-p0p3)
- [6. Canonical `REPORT.md` Template](#6-canonical-reportmd-template)

---

## 1. Visual & UX Craft Criteria

Evaluate every saved multi-device screenshot using concrete, observable evidence—never vague aesthetic opinions:

1. **Visual Hierarchy & Signal-to-Noise Ratio:**
   - Primary content/task dominates the viewport; chrome (toolbars, badges, borders, legends) stays visually subordinate.
   - Clear focal point above the fold on both `360x800` mobile and `1440x900` desktop.
2. **Theme Harmony & Surface Elevation:**
   - Distinct surface steps (canvas -> card -> elevated popover/modal) via subtle contrast or crisp hairline borders (`1px`), not muddy grey-on-grey or heavy drop shadows.
   - Concentric nested border-radii (`innerRadius ≈ outerRadius - padding`) so nested cards/pills do not look pinched.
   - Full Light & Dark mode parity: no orphaned light inputs on dark surfaces, invisible borders, or unreadable badges after toggling theme.
3. **Typography Discipline:**
   - Dynamic/updating numbers (counts, timestamps, telemetry, currency, tables) use `font-variant-numeric: tabular-nums` to prevent horizontal jitter.
   - Scannable heading/body/meta scale; avoid cramped all-caps micro-labels (`< 11px` uppercase with tight tracking) that reduce legibility.
   - Zero unintended text clipping (`clippedText`) or broken word wraps.
4. **Copy Clarity & Actionable Error Recovery:**
   - Labels, empty states, and errors use plain language, consistent locale (zero mixed-language leaks after switching language), and tell the user *how* to recover.

---

## 2. Mobile Ergonomics & Emulator Guardrails

Verify both screenshot evidence and `mobileCssGuardrails` / `smallTouchTargets` / `smallInputs` from `audit-data.json`:

- **Tap target size & spacing:** Primary interactive controls `>= 44x44px` on mobile, separated by `>= 8px` to prevent fat-finger mis-taps.
- **No iOS input auto-zoom:** Text inputs, selects, and textareas on mobile use `font-size >= 16px`.
- **Dynamic viewport height:** Full-height containers/modals avoid raw `100vh` without a `100dvh` or `100svh` declaration (prevents clipped bottom buttons behind mobile Safari/Chrome URL bars).
- **Safe-area insets:** Fixed top/bottom bars, docks, and sheets use `env(safe-area-inset-top)` / `env(safe-area-inset-bottom)` so notches and home indicators do not overlap controls.
- **Modal scroll & iOS bounce:** Tall dialogs/bottom sheets scroll cleanly (`overflow-y: auto|scroll`) and declare `overscroll-behavior: contain` to stop background scroll chaining.
- **No hover-only disclosures:** Tooltips, menus, and secondary actions must be reachable by tap and keyboard focus.
- **Landscape clearance (`667x375`):** Fixed headers and bottom docks must not collide or consume the entire viewport on short landscape screens.

---

## 3. Accessibility & Keyboard-Only Criteria

- **Automated WCAG 2.2 AA:** Review `axe.violations` (if `axe-core` ran; otherwise explicitly mark `SKIPPED`).
- **Built-in DOM checks (`a11yBasics`):** Zero missing accessible names on controls/images, zero broken/dangling form labels, valid heading hierarchy (single `h1`, no skipped levels), contrast `>= 4.5:1` (normal) / `>= 3.0:1` (large text), and matching `:root` `color-scheme`.
- **Keyboard-Only Walk:**
  - `Tab` reaches all interactive controls in logical reading order with a clearly visible focus ring.
  - Modals/drawers open via `Enter`/`Space`, trap focus while open, close on `Escape`, and return focus to the invoking trigger.

---

## 4. Scorecard Rubric (1–5) & Ship Verdict

| Score | Meaning |
| :--- | :--- |
| **5** | Production-grade polish; zero P0/P1 issues and negligible P2/P3 noise. |
| **4** | Solid; zero P0 issues, minor P2/P3 refinements only. |
| **3** | Usable with friction; 1–2 P1 issues or multiple mobile/a11y papercuts. |
| **2** | Significant UX, responsive, or accessibility defects impacting core tasks. |
| **1** | Broken core flow, severe layout collapse, or blocking accessibility/runtime failures. |

**Verdict Rules:**
- **Ship:** Zero `P0` findings, zero `P1` findings, and all 5 categories `>= 4`.
- **Fix-First:** Any `P0` or `P1` finding, OR any category `<= 3`.

---

## 5. Finding Severity Taxonomy (`P0`–`P3`)

- **`P0` (Blocking):** Broken core user flow, uncaught runtime exception blocking UI, unreadable/unclickable primary control, severe keyboard trap, or horizontal overflow breaking mobile layout.
- **`P1` (Major UX / Visual / A11y):** Floating HUD collision, clipped primary text, missing safe-area/100dvh cutting off mobile actions, WCAG AA contrast/label failure, broken theme/locale parity, or `< 44px` primary mobile controls with `< 8px` crowding.
- **`P2` (Refinement):** Noticeable spacing/hierarchy clutter, non-tabular shifting numbers, missing `overscroll-behavior: contain`, minor responsive awkwardness, or weak empty/error copy.
- **`P3` (Micro-Polish):** Subtle radius concentricity, hairline border consistency, or optional polish improvements.

Every finding MUST include: **Severity + Title**, **Viewport / Theme**, **Story-Flow Repro Steps**, **Concrete Evidence** (screenshot path, pixel/DOM metric, or console/axe output), **Likely Source Component**, and **Concise Fix**.

---

## 6. Canonical `REPORT.md` Template

Write `.audit-artifacts/<timestamp>/REPORT.md` using this structure:

```markdown
# UI/UX Audit Report — <App Name / URL>

- **Target:** `<url>` (`LOCAL` | `NON-LOCAL`)
- **Timestamp:** `<YYYY-MM-DD HH:MM>`
- **Driver / Engine:** `<Playwright chromium | webkit | playwright-cli | Browser MCP>`
- **Verdict:** **Ship** | **Fix-First**

## Scorecard (1–5)

| Dimension | Score | Summary |
| :--- | :---: | :--- |
| Flows / Functionality | X/5 | ... |
| Mobile / Responsive | X/5 | ... |
| Accessibility | X/5 | ... |
| Visual Craft | X/5 | ... |
| Technical Hygiene | X/5 | ... |

### Tooling & Check Status
- Playwright Multi-Viewport Audit: `PASS` / `FAIL` / `SKIPPED` (...)
- `axe-core` WCAG 2.2 AA Scan: `PASS` / `FAIL` / `SKIPPED` (...)
- WebKit Engine Pass: `PASS` / `FAIL` / `SKIPPED` (...)
- Keyboard-Only Walk: `PASS` / `FAIL` / `INCONCLUSIVE` (...)

## Coverage Matrix
(Paste populated table from `references/story-flow-protocol.md`)

## Ranked Findings

### P0 — Blocking
- **[P0-1] <Title>**
  - **Viewport / Theme:** `360x800` (Compact Mobile, Dark)
  - **Repro (Story X):** 1. ... 2. ...
  - **Evidence:** `screenshots/360x800.jpg` — `<exact metric / axe rule / console error>`
  - **Likely Source:** `<component / CSS file>`
  - **Fix:** <concise actionable fix>

### P1 — Major UX / Visual
...

### P2 — Refinement
...

### P3 — Micro-Polish
...

## Real-Device Verification Needed (3-Minute Manual Check)

Headless emulation cannot physically reproduce OS browser chrome, hardware touch physics, or software keyboards. Before shipping, verify these 3 items on a real phone:

1. **iOS Safari URL-Bar Collapse:** Scroll down and back up on a real iPhone; confirm fixed bottom docks, drawers, and full-height views do not jump or clip behind the dynamic address bar or home indicator.
2. **Virtual Keyboard Occlusion:** Focus every text/search input on iOS and Android; confirm the page does not auto-zoom (`font-size >= 16px`), the focused field remains visible above the keyboard, and submit/close buttons stay reachable.
3. **Multi-Touch Gestures & Momentum Feel:** Test pinch-zoom, pan inertia (especially on maps/canvases), and drawer swipe-to-dismiss without accidental background rubber-band scrolling.
```
