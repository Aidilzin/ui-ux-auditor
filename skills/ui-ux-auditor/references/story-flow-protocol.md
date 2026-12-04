# Interactive Inventory & Multi-Story Flow Protocol

Read this document before executing **Phase 1**.

## Table of Contents

- [1. Interactive Element Discovery Scope](#1-interactive-element-discovery-scope)
- [2. Equivalence-Class Deduplication](#2-equivalence-class-deduplication)
- [3. Synthesizing 3 to 6 User Story Flows](#3-synthesizing-3-to-6-user-story-flows)
- [4. Mobile Touch & Occlusion Verification](#4-mobile-touch--occlusion-verification)
- [5. Optional `--flow <steps.json>` Schema](#5-optional---flow-stepsjson-schema)
- [6. Coverage Matrix Template](#6-coverage-matrix-template)

---

## 1. Interactive Element Discovery Scope

Run `dom-inspector.mjs --mode inventory` (or evaluate `scripts/in-page-checks.js`) to extract every visible interactive surface:

- **Native controls:** `a[href]`, `button`, `input` (non-hidden), `select`, `textarea`, `summary`
- **ARIA widgets:** `[role="button"]`, `[role="link"]`, `[role="tab"]`, `[role="switch"]`, `[role="menuitem"]`, `[role="checkbox"]`, `[role="radio"]`, `[role="combobox"]`, `[role="slider"]`, `[role="dialog"]`
- **Focusable & trigger attributes:** `[tabindex]:not([tabindex="-1"])`, `[onclick]`, `[aria-haspopup]`, `[aria-controls]`, `[aria-expanded]`, `[data-interactive]`
- **Custom visual/map surfaces:** interactive `canvas` (e.g., `.maplibregl-canvas`), map toolbar controls (`.maplibregl-ctrl button`), and custom floating HUD controls

---

## 2. Equivalence-Class Deduplication

Real apps frequently render dozens or hundreds of structurally identical items (table rows, feed cards, filter chips, map markers). Never click every identical node—deduplicate by **structural signature + distinct data state**:

1. Group elements sharing the same landmark, parent container, tag/role, and normalized class pattern (already pre-grouped in `interactiveInventory.equivalenceClasses`).
2. Within each class, identify **distinct data states**:
   - `normal` / default
   - `warning` / caution
   - `danger` / critical / error
   - `empty` / zero-data
   - `selected` / `active` / `expanded`
   - `disabled`
3. Pick **one representative element per distinct data state**. For example, if a map or table has 40 normal stations, 3 warning stations, and 1 danger station, test **3 representatives** (1 normal, 1 warning, 1 danger) rather than all 44.

---

## 3. Synthesizing 3 to 6 User Story Flows

Combine your deduplicated interactive classes into **3 to 6 realistic, end-to-end User Story Flows** that together cover **100% of unique interactive patterns**:

- **Story 1–2 (Core Happy Paths):** Primary user journeys from entry to completion (e.g., browse overview -> select a representative item -> inspect detail drawer/page -> return).
- **Story 3–4 (Secondary Controls & State Parity):** Search, filters, sorting, popovers, drawers, modals, Light/Dark theme switch, and language toggle. Verify state survives theme and language switches (no lost filters or untranslated UI leaks).
- **Story 5–6 (Negative & Edge Cases):**
  - Invalid/empty form submission and actionable error recovery
  - Search/filter yielding zero results (empty state quality)
  - Modal/drawer dismissal via `Escape`, backdrop tap, and Close button
  - Browser Back/Forward navigation preserving or cleanly restoring state

---

## 4. Mobile Touch & Occlusion Verification

When running Story Flows on mobile profiles (`360x800`, `375x667`, `390x844`, `667x375`):

1. **Use touch (`tap`), not mouse hover/click:** Hover states do not exist on phones; if a control or tooltip only appears on `:hover`, log it as a mobile UX defect.
2. **Verify unblocked hit targets:** Confirm interactive controls are not covered by fixed headers, bottom docks, toast banners, or map controls (especially in `667x375` landscape).
3. **Check scroll & dismissal inside overlays:** When a bottom sheet, drawer, or modal opens on mobile, verify content scrolls inside the sheet without trapping the user or leaking background scroll, and that the close button stays reachable.

---

## 5. Optional `--flow <steps.json>` Schema

`dom-inspector.mjs` accepts `--flow <steps.json>` to execute a story flow across multiple viewports in one command. Example:

```json
[
  { "action": "assertVisible", "selector": "button[aria-label='Toggle theme']" },
  { "action": "tap", "selector": "button[aria-label='Toggle theme']" },
  { "action": "wait", "ms": 300 },
  { "action": "runChecks", "label": "after-theme-toggle" },
  { "action": "screenshot", "name": "theme-toggled" },
  { "action": "fill", "selector": "input[type='search']", "value": "zz-no-match", "readBack": true },
  { "action": "wait", "ms": 300 },
  { "action": "screenshot", "name": "empty-search" },
  { "action": "press", "key": "Escape" }
]
```

Supported actions: `tap`, `click`, `fill` (automatic read-back verification), `press`, `wait`, `assertVisible`, `runChecks`, `screenshot`. Set `"optional": true` on viewport-specific controls (e.g., mobile-only drawer triggers).

---

## 6. Coverage Matrix Template

Include this exact table in `REPORT.md`:

```markdown
## Coverage Matrix

Unique interactive patterns exercised: **X / Y** (Z excluded for safety)

| Pattern / Equivalence Class | Category | States Tested | Story Flow | Status |
| :--- | :--- | :--- | :--- | :--- |
| Primary nav links (`nav > a`) | Navigation | normal, selected | Story 1 | PASS |
| Station cards (`main > button.card`) | List item | normal, warning, danger | Story 1, Story 2 | PASS |
| Theme toggle (`header > button`) | Secondary control | light, dark | Story 3 | PASS |
| Account delete (`button.danger`) | Destructive | — | — | EXCLUDED (safety) |
```
