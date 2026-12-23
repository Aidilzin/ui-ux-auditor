# Roadmap

## v2.0 consolidation into `ui-ux-auditor` (done in 2.0.0)
- [x] **Batch 1:** safety (#1–4) and probes/rubric (#8–15) from the v1 harvest report. See CHANGELOG "Unreleased".
- [x] **Batch 2:** a runner-aware smoke-spec generator (#5–7) and BlazeDiff region diffing with ROI crops. See CHANGELOG.
- [x] Tagged v1 as `v1.0.0`, replaced its architecture with this one and renamed it to `ui-ux-auditor` 2.0.0.
- [ ] Push `main` plus tags `v1.0.0` and `v2.0.0` to GitHub. Then decide whether `main` becomes the default branch or gets merged into `master`.
- [x] A WebKit engine pass (from v1). Done in 2.3.0 (`--mobile-engine webkit|both`).

## 0.2.0: priorities from the flood-monitor field test (2026-12-10), both shipped in 0.2.0

1. [x] **Runner-aware smoke-spec generator** (Phase 5).
   - Detect the project's test runner: `playwright.config.*` and its `testDir`, or Vitest/Jest `include` globs.
   - Emit `toMatchAriaSnapshot()` plus **interaction** assertions for every VERIFIED critic item and state cell. Examples: "Escape returns focus to the trigger", "Tab out closes the popover", "a zero-gauge bundle shows the empty message".
   - Write the spec where only Playwright collects it, never into a `tests/` folder that Vitest/Jest picks up.
   - Why first: both real regressions in the field test were interaction regressions, and the verifier wrote throwaway Playwright scripts in both rounds to judge them.
2. [x] **BlazeDiff region diffing** in `visual-triage.mjs` instead of sha256 equality. Done in Batch 2 with our own clustering: `@blazediff/core` 2.0.3 has no `--interpret` mode.
   - Why: in the field test, 6 of 6 captures were reported CHANGED, so triage narrowed nothing for the verifier.
   - Report changed regions per capture, mapped to probe selectors.

## Later
- [ ] Field-test Batch 2 on a real repo: stories authored by the auditor subagent, `--emit` in a Vitest repo with the runner check actually installed.
- [ ] 2×2 component contact sheet (crops exist now; the contact sheet does not).
- [ ] **Empty-state fixture option** for `probe-matrix.mjs`, e.g. `--empty-fixture <route>=<file.json>`. When the real API errors, the shape-preserving stub falls back to `[]`, so `state-empty.png` shows the fallback/error view; the verifier then has to hand-craft a valid empty payload.
- [ ] **APCA font-weight lookup table**: replace the flat Lc 75/45 thresholds with the APCA size×weight table, and add Lc ≥ 90 for small/thin text.
- [ ] **Native Antigravity hooks**, if the platform gains pre-tool/stop hooks.
- [ ] `STATE-FOCUS` can false-positive when the ring is drawn by `::after` or a `:focus-within` parent; inspect pseudo-element styles too.
- [ ] Per-viewport `ERG-TARGET` thresholds in the merged defect detail (24px desktop vs 44px mobile currently collapse into the first viewport's text).
- [ ] Loading-state probe (delay the mocked API and capture skeleton vs spinner geometry).
- [ ] Interpreter one-liners (`node -e`, `python -c` writing files) and deletions (`rm`, `git rm`) are not caught by the `pre-bash` gate.
- [x] `FOCUS-OBSCURED`: "entirely hidden" (WCAG 2.4.11 AA, P0) is now reported separately from "partially hidden" (2.4.12 AAA, P2). Done in 2.1.0.
- [ ] Field-test 2.1.0 on `flood-monitor`: checkpoint captures with real popovers/sheets, the CX pass with `--audience general-public`, and LoAF culprits on production builds.
- [ ] `LAY-LOCALE-WRAP` only compares bars it saw before the click; bars mounted by the locale switch itself are not judged.
- [ ] `IA-BURIED-SIBLINGS` scroll-cue detection is heuristic (fade masks, sticky chips, jump links); consider `[data-scroll-indicator]` guidance in DESIGN.md.
