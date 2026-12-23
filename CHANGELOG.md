# Changelog

## 2.3.0 — 2026-12-23 (3-tier mobile auditing, WebKit & Android engines, fault injection)

1. **Tier 1 — Real mobile contexts, touch-native story actions, and opt-in WebKit:**
   - Added shared `scripts/lib/mobile-runtime.mjs` with realistic Playwright mobile device profiles (`mobile` 390×844 DPR 3, `reflow320` 320×800 DPR 2, `landscape` 667×375 DPR 3, plus `mobile-webkit` 390×844 iPhone Safari UA). `desktop` and `tablet` remain non-mobile. Screenshots use `scale: 'css'` so PNG coordinates match CSS pixel geometry in `boxes.json` and `visual-triage.mjs`.
   - Added `--mobile-engine chromium|webkit|both` to `preflight.mjs`, `probe-matrix.mjs`, and `smoke-spec.mjs` (persisted in `.audit/session.json`). If WebKit is not installed (`npx playwright install webkit`), runs warn cleanly and degrade gracefully to Chromium.
   - Added `tap`, `longPress`, and `swipe` actions to `smoke-spec.mjs` (validation, `--run`, and emitted Playwright code), plus automatic `L.tap(T)` dispatch on mobile/touch contexts for `click`, `toggle`, `open`, and `dismiss`.
2. **Tier 2 — Automated mobile-only failure checks (`MOBILE` domain):**
   - Added/consolidated `MOB-INPUT` (P1, `<16px` input auto-zoom), `MOB-VIEWPORT-HEIGHT` (P2 resting `100vh` shell / P1 dynamic-chrome shrink pass), `MOB-KEYBOARD-OCCLUDE` (P1 soft-keyboard crush pass focusing up to 2 visible text inputs), `MOB-HOVERONLY` (P2 `:hover`-only reveals and `title`-only SVG/icon tooltips under `(hover: none)`), `MOB-TOUCH-ACTION` (P2 missing `touch-action`/`overscroll-behavior` on horizontal scrollers, drawers, maps, and canvases), and `MOB-VIEWPORT-ZOOM` (P1 `user-scalable=no`/`0` or `maximum-scale < 2`). Existing `MOB-SAFEAREA`, `MOB-OVERSCROLL`, `ERG-TARGET`, and `ERG-SPACING` remain active on mobile viewports.
   - Extended `diagnosis.schema.json` and `diagnosis.mjs` with backwards-compatible optional fields: top-level `mobileEngine`, `engines`, `viewportContexts`, and per-defect `engine`.
3. **Tier 3 — Optional real Android Chrome / AVD bridge (`scripts/lib/android-bridge.mjs`):**
   - Added `--android`, `--cdp <url>`, and `--serial <device-id>` to `preflight.mjs`, `probe-matrix.mjs`, and `smoke-spec.mjs`.
   - Automatically configures `adb reverse tcp:<port> tcp:<port>` for loopback targets (preserving `localhost` secure context) and `adb forward tcp:<localPort> localabstract:chrome_devtools_remote`, verifies `/json/version`, connects via `connectOverCDP`, records `engine: "android-cdp"`, and removes all created `adb` rules on exit without killing external Chrome.
4. **Docs & Windows iOS Safari boundary note:** Updated `SKILL.md`, `references/01-diagnose-rubric.md`, `references/04-states-and-copy.md`, `references/06-story-flows.md`, `adapters/*/INSTALL.md`, and `README.md` with the 3 tiers, CLI flags, check IDs, Android/AVD/`scrcpy` commands, and explicit guidance that physical/cloud iOS Safari spot-checks remain necessary beyond Playwright WebKit on Windows.
5. **Phase 2 hardening — fault injection, keyboard collapse, fractional DPR & resilient locators:**
   - Added `--faults <path|offline>` runner support in `probe-matrix.mjs` and `smoke-spec.mjs`, reusable `"faults"` scenarios in `assets/state-matrix.template.json` (`api-500`, `api-429`, `api-empty`, `api-stale`, `offline`, `slow-3g`), and `STATES`-domain checks: `ERR-RAW-LEAK` (P1), `ERR-STUCK-LOADING` (P1), `ERR-NO-RECOVERY` (P2), and `ERR-FORM-WIPE` (P1).
   - Added `MOB-KEYBOARD-COLLAPSE` (P1, >30% overlay width collapse during soft-keyboard shrink) and `MOB-KEYBOARD-MEDIA` (P2, unguarded `max-height`/`orientation: landscape` geometry rules), plus optional `keyboard: true` / `dynamicChrome: true` on `capture` checkpoints and automatic lightweight `softKeyboardPass` on mobile `fill` inside open overlays.
   - Added fractional DPR normalization (`computeBoundScale`, `visual-triage.mjs` `coordScale`/`scaleBox`, CSS dims/DPR in `boxes.json`), WebKit declared-CSS `overscroll-behavior` fallback in `MOB-TOUCH-ACTION`, map-marker vs. fixed-chrome `ERG-SPACING` exemption, Android `secureContext` telemetry in `probe.json`/`diagnosis.json`, volatile numeric badge-count detection (`volatileName`), and desktop cross-context negative check `mouseHold` (`expectAbsent`/`assertClosed`).
   - Extended `diagnosis.schema.json` with optional top-level `secureContext` and `faults`, plus updated `defects[].id` and `defects[].domain` descriptions (`STATES`). Documented the dual-engine (`--android` + `--mobile-engine webkit`) playbook across `SKILL.md`, `references/01-diagnose-rubric.md`, and `README.md`.

## 2.2.0 — 2026-12-12 (emoji iconography, text-wall detection & reversible toggle-close)

1. **`CX-EMOJI-OVERUSE` (P2, at rest & checkpoints):** Flags system/colored emoji glyphs (`Extended_Pictographic`, excluding `©`/`®`/`™`) used as primary UI iconography in buttons, tabs, headings, badges, or panels instead of cohesive vector/SVG icons. Also calibrated in `CX_SEVERITY` (`score-evidence.mjs`).
2. **`TYP-WALL-OF-TEXT` (P2, at rest & checkpoints):** Detects raw, unformatted multi-line text blocks (> 100 words or > 5 lines without headings, lists, bold keywords, or badges) or excessive ALL-CAPS blocks inside open alerts, dialogs, drawers, or panels.
3. **`IA-TOGGLE-CLOSE` (P2, `smoke-spec.mjs --run`):** Verifies that clicking an active/expanded panel or tab trigger while its panel is already open dismisses the panel (`aria-expanded="false"` or panel hidden). Automatically probes triggers with `aria-expanded="true"` / `aria-pressed="true"` / active `role="tab"`, and supports explicit `"toggleClose": true` on `open` steps (closing the missing-ARIA blind spot) as well as `{ "dismiss": "trigger" }`.
4. **Zoomed canvas / map checkpoints (`canvas-zoomed` & `CX-OVERLAY-LEGIBILITY`):** Story generation now requires a zoomed-in `{ "capture": "canvas-zoomed" }` checkpoint whenever interactive zoom controls appear alongside a `<canvas>`, and `CX-OVERLAY-LEGIBILITY` explicitly directs Pass 2 to inspect it for label occlusion and coarse overlay drift.
5. **`MAP-MARKER-QUALITY` (P2, at rest & checkpoints):** Inspects DOM map markers (`.maplibregl-marker`, `.leaflet-marker-icon`, `[data-marker]`) for cluster badge contrast (< 4.5:1), rim-offset badge overflow (> 4px, decorative `aria-hidden`/`pointer-events: none` ripples exempt), and teardrop pin bottom-tip anchoring (`.maplibregl-marker-anchor-bottom` or `data-anchor="bottom"`).

## 2.1.0 — 2026-12-11 (field-test fixes, post-click checkpoints, Zero-Context Novice pass)

Every check stays generic and app-agnostic. The fixes come from the `flood-monitor` field test.

### Part A: field-test fixes
1. **Accessible names in `inventory.json`** now match Playwright's `getByRole({ name })`.
   - Non-inline children (inline-block, inline-flex, block) and `<br>` are space-padded, so badges read `"2 Danger"`, never `"2Danger"`.
   - Screen-reader-only (clipped) text is included. Only `display: none`, `visibility: hidden`, `[hidden]`, `aria-hidden="true"` and non-rendered tags are skipped. `::before`/`::after` string content counts.
   - `<summary>` has no ARIA role in Playwright, so it is now `generic` with an exact-text locator, where it used to be an unreachable `button`.
   - Duplicate names get `"ambiguous": N`. Their `locator` adds `exact` and/or `within` (the nearest unique named landmark, dialog or toolbar), or is marked `unresolved`. An integration test resolves every representative locator to exactly one element with real Playwright.
   - Stories accept `within: T` (run and codegen). Ambiguous targets are warned at validation, and a strict-mode violation becomes INCONCLUSIVE with the inventory hint.
2. **Archive `artifacts/latest/`.** A new session moves the whole folder into `.audit/archive/<stamp>/latest/`, so a stale `critic-evidence.json`, `stories-run.json` or `checkpoints/` can no longer leak into fresh scoring. Resuming a session archives nothing.
3. **Clock parity.**
   - `probe-matrix.mjs` no longer freezes time at 2026-01-15. Both scripts run on real time by default, and `--clock <iso>` (shared `lib/clock.mjs`) freezes `Date` in the probe, `--run` and the emitted spec (`test.beforeEach`).
   - `probe.json` and `stories-run.json` record `clock`, and `smoke-spec.mjs` warns when the two differ.
4. **Severity calibration.**
   - `FOCUS-OBSCURED` is P0 at `focus:hidden` when every hit-test point is covered (WCAG 2.4.11 AA) and P2 at `focus:partial` when partly covered (2.4.12 AAA). This replaces the single 20% threshold.
   - `CONTRAST-DUAL`: WCAG AA failure stays P0. APCA-only shortfalls drop to P2 (`page:apca-only`).
   - `static-slop-scan.mjs` exempts black/white literals inside mask declarations: CSS (including multi-line values), `-webkit-mask*`, `mask-border`, JSX `maskImage`/`WebkitMaskImage` and Tailwind `[mask-image:…]`.
   - **Waivers:** an optional `.audit-ignore.json` (`lib/waivers.mjs`) holds `{ id (glob), path | location (glob), reason }`. Paths are normalized from `\` to `/`.
     - A waiver without a reason is ignored.
     - P0 is never waivable.
     - Waived static findings stay in `static.json` marked `waived`, but do not count toward totals or the exit code.
     - `score-evidence.mjs` turns waived findings into `DEFERRED` with the reason. Removing the waiver reopens them.
5. **Unmounted triggers fail fast.** `dismiss` checks that the `open` trigger still exists before checking focus return. If it is gone, the step fails at once (`FLOW-READBACK`) and names `document.activeElement`, where it used to time out after 30s. Every per-call evaluate inside a poll now has a 1s timeout, and the emitted spec adds `toBeAttached` before `toBeFocused`.
6. **gitignore check.** `preflight.mjs` asks `git check-ignore -q .audit`, so `.git/info/exclude`, nested `.gitignore` files and the global excludes count. Outside a repo it falls back to the root `.gitignore`.

### Part B: post-click checkpoints and five deterministic checks
- **Shared in-page engine** `scripts/lib/page-checks.mjs`, used by both `probe-matrix.mjs` and `smoke-spec.mjs`.
  - `TYP-CLIP` and `LAY-COLLIDE` moved there unchanged.
  - Pure helpers (`intervalCoverage`, `groupRows`, `strandedSeparators`, `perfSeverity`, `panelShift`, `boxOverlap`) are stringified into one self-contained `page.evaluate` expression and unit-tested in a bare `vm` context.
- **`capture` story step** `{ "capture": "name", "panel"?: T }`:
  - It writes `checkpoints/<story>-<name>.png` (plus `-panel.png`) and `checkpoints/index.json`.
  - It runs `TYP-CLIP`, `LAY-COLLIDE` and `IA-BURIED-SIBLINGS` on the open state.
  - `score-evidence.mjs` ingests these findings with the viewport `checkpoint:<story>/<name>`.
- **`LAY-DEADSPACE` (P2, at rest):** a floating fixed or absolute bar that is at least 320px wide, not full-bleed, bar-shaped and painted. It is flagged when its visible content covers less than 55% of its inner width **and** leaves one empty edge of at least 35%. `space-between` bars with content at both ends are not flagged.
- **`LAY-SHIFT-ON-TOGGLE` (P2, `--run`):** a toggle, switch or checkbox inside an open container moves that container by 16px or more, or makes it newly collide with fixed chrome. Containers are dialogs, popovers, menus, `[data-panel]` and `aside`; for plain `<div>` popovers it falls back to the nearest fixed or absolute ancestor smaller than 90% of the viewport.
- **`LAY-LOCALE-WRAP` (P2, `--run`):** after `<html lang>` changes, or after a step tagged `"locale": true`, a one-row toolbar, tablist, menubar, nav or fixed flex dock wraps onto more rows or leaves a divider stranded at a row edge.
- **`IA-BURIED-SIBLINGS` (P2, at rest and at checkpoints):** inside an open scrollable panel, one child fills more than 80% of the visible height while later siblings start below the fold, with no collapse control and no scroll cue. Native scrollbars do not count as a cue.
- **`PERF-INTERACTION` (P1 above 300ms, P2 for 150–300ms):** a buffered `long-animation-frame` observer is installed by an init script.
  - After each interactive step it waits 2 rAF plus 200ms, then keeps frames with `firstUIEventTimestamp > 0` and `startTime + duration ≥ t0`.
  - It reports the worst frame per story and its culprit script, or "(layout/paint — no script attribution)" when no script is attributed.
  - Without LoAF support it records `"UNSUPPORTED"`.
- `stories-run.json` stories now carry `ms`, `perf`, `checks` and `checkpoints`.

### Part C: audience-aware Zero-Context Novice pass
- `preflight.mjs --audience general-public|prosumer|technical-specialist` (default `general-public`) is stored in `session.json` and `diagnosis.json`.
- Five comprehension IDs were added to the rubric: `CX-JARGON`, `CX-LEGEND`, `CX-SILENT-TOGGLE`, `CX-ATTRIBUTION` and `CX-OVERLAY-LEGIBILITY`.
  - The auditor evaluates them over the resting captures **and** the checkpoints.
  - `score-evidence.mjs` sets their severity from the audience table. For example, `CX-JARGON` is P1 for the general public, P2 for prosumers and P3 for specialists, so critic drift cannot move it.
- `critic-evidence.schema.json` adds the `CX` domain and an optional `checkpoint` field.
- `ui-auditor.md` is now a two-pass protocol: probe and stories (with `capture` steps and `"locale": true` on language clicks), then the critic and CX pass after `--run`. `ui-verifier.md` opens checkpoints for open-state findings.

**Tests:** 138, up from 102.
- The new `test/v21.test.mjs` has 25 unit tests.
- The new `test/fixtures/panel-page.html` comes with 11 integration tests.
- Existing archive and focus tests were updated for the new contracts.

## 2.0.0 — 2026-12-11 (ui-ux-auditor v2: consolidation and rename)

**What changed:** this repository's architecture was replaced by the evidence-catalog skill, developed as `ui-ux-audit-fix` 0.1.0–0.2.0 (entries below). It ships under this repo's name.

- **Rename:** `ui-ux-audit-fix` → `ui-ux-auditor` in `SKILL.md` (`name`), both `package.json` files (2.0.0), all adapters, hooks and subagents, the schema `$id`s, generated spec headers, `install:global` and the tests.
- **Layout:** the packable skill now lives at `skills/ui-ux-auditor/`, following v1's plural `skills/` convention.
- **v1:** preserved at annotated tag `v1.0.0` (`5ee41da`), and `master` still points at it. v2 is on `main`.
- **Migration:** delete old global copies under `.../skills/ui-ux-audit-fix/`; `npm run install:global` installs `ui-ux-auditor`.

**Harvested from v1** (`references/browser-safety.md`, `story-flow-protocol.md`, `audit-rubric.md`, `scripts/in-page-checks.js`, `dom-inspector.mjs`):

| v1 item | v2 home |
| :--- | :--- |
| LOCAL vs NON-LOCAL target classification | `lib/target.mjs`. `preflight`/`probe-matrix` are read-only on NON-LOCAL targets without `--allow-non-local` |
| Destructive-control blocklist, `EXCLUDED (safety)` | SKILL.md Target Safety. `lib/safety.mjs` classifies by action verb and `href`, never styling. The guard runs in `--run` and is embedded in emitted specs |
| Untrusted page text / prompt injection | SKILL.md, `ui-auditor.md`, `ui-verifier.md` |
| URL / secret redaction | `redactUrl`/`redactText`/`redactDeep` on `probe.json` and stdout |
| Read-back verification | `smoke-spec.mjs --run`, giving `FLOW-READBACK` (P1) |
| Equivalence classes, one representative per data state | `inventory.json` from `probe-matrix.mjs` |
| 3–6 story flows + Coverage Matrix | `.audit/stories.json`, `coverage.md` (report-only) |
| Floating-element overlaps, clipped text, tap spacing | `LAY-COLLIDE`, `TYP-CLIP`, `ERG-SPACING` (plus the WCAG 2.5.8 spacing exception) |
| Mobile CSS guardrails, `color-scheme` mismatch, 667×375 landscape | `MOB-SAFEAREA`, `MOB-OVERSCROLL`, `MOB-HOVERONLY`, `VH-07`, the `landscape` viewport |
| Theme/locale parity, small all-caps labels, real-device check, PASS/FAIL/SKIPPED/INCONCLUSIVE | `VH-08`, `TYP-CAPS`, rubric §5 report sections, `probe.json` `toolStatus` |

**Dropped from v1** (superseded): the contrast math and sibling-backdrop compositing (axe plus APCA/pixel-verified contrast), the Web Vitals snapshot (use Lighthouse on a production build), the `--flow` runner and driver cascade (`smoke-spec.mjs`), and the 1–5 scorecard (evidence score plus closure gate). The WebKit pass is deferred (TODO).

---

_History below is `ui-ux-audit-fix`, the pre-rename name._

## 0.2.0 — 2026-12-11

v2.0 consolidation work, harvested from `ui-ux-auditor` v1 and the flood-monitor field test. It lands in two batches.

### Batch 2: story-flow smoke specs + region diffing

**Region diffing and ROI crops** (`visual-triage.mjs`, replacing sha256 equality)
- **Diffing:** pure-JS `@blazediff/core` 2.0.3, pinned exactly, MIT, no native binaries. Anti-aliased pixels are excluded.
- **Masks:** only explicit `[data-audit-mask]` areas are skipped. `aria-live` regions are *not* masked, so fixes to banners and toasts stay visible.
- **Noise floor:** a capture with fewer than 25 changed pixels is UNCHANGED.
- **Regions:** changed pixels are clustered on an 8px grid (2-cell dilation, 8-neighbour components). Up to 8 regions per capture.
- **Crops:** each region is padded 24px and cut into native-resolution tiles of at most 640×360, busiest first. They are written as `triage/<capture>/rN-tM.pair.png`: BEFORE | red divider | AFTER under a label strip, never wider than 1568px.
- **Labels:** each region is tagged with the element selectors (new `boxes.json`) and the defect IDs from **both** the before and after probes it overlaps, so a fixed defect's region is still labelled.
- **Statuses:** UNCHANGED / CHANGED / RESIZED / NEW / MISSING.
- **Supporting code:** the new `lib/png.mjs` holds the zero-dependency decoder (moved from probe-matrix), an encoder, crop and the pair image.
- **Invariant #3:** Phase 1 still inspects viewport captures; Phase 5 inspects only `pair.png` crops, opening full captures only for NEW/RESIZED.

**Story flows and smoke specs** (`smoke-spec.mjs`, `references/06-story-flows.md`)
- **Inventory:** `probe-matrix.mjs` writes `inventory.json` for desktop and mobile. It groups controls into equivalence classes (landmark › parent › role › class pattern), each with its data states (pressed/selected/expanded/disabled/invalid, `data-severity`/`data-state`, status classes) and one representative per state.
- **Destructive classifier** (`lib/safety.mjs`): it works from action verbs and `href` patterns only. Toggle-type controls are never excluded, so a `danger`-class filter pill is not destructive.
- **`.audit/stories.json`:** 3–6 agent-written flows using a fixed step vocabulary. Every step gets an automatic read-back:
  - `fill` checks the value;
  - `toggle` checks that the `aria-*` attribute flips;
  - `open` checks the dialog is visible with focus inside;
  - `dismiss` checks the dialog is hidden and focus is back on the trigger.
- **Validation:** destructive targets are refused (exit 2). A runtime guard re-checks the real element before every action, and the same guard is embedded in the emitted spec, so `css`/`testId` targets cannot bypass it.
- **`--run`:** uses the skill's own `playwright`, LOCAL targets only unless `--allow-non-local`. It writes `stories-run.json`. A failed read-back becomes **`FLOW-READBACK` (P1)** in `score-evidence.mjs` and blocks closure until a re-run passes. Action errors are INCONCLUSIVE, not defects.
- **Coverage matrix** (`coverage.md`): X/Y unique patterns, with safety exclusions counted separately and a row FAIL only from its own step. Report-only.
- **`--emit`:**
  - **Placement:** into the `playwright.config.*` `testDir` as `ui-audit.smoke.spec.ts`. Without a config, as `e2e/ui-audit.smoke.pw.ts` plus a dedicated `e2e/playwright.config.mjs`. Vitest's and Jest's defaults match `*.spec.ts` anywhere, which made 0.1.2's `e2e/smoke.spec.ts` advice unsafe.
  - **Runner check:** Vitest/Jest are asked only when their binary exists in `node_modules/.bin` (`npx --no-install`, 30s timeout).
  - **Install note:** printed when the repo has no `@playwright/test`. It is not bundled.
- **Archiving:** `preflight.mjs` archives a stale `stories.json` and `stories-run.json` when it starts a new session.
- **Verified under real `@playwright/test` 1.65.2** (scratch install, not bundled): working flows pass, the silent no-op fails its read-back, and the guard refuses "Delete station".

**Tests:** 102, up from 80. New `test/batch2.test.mjs` covers PNG, clustering, tiles, mask, labels, classifier, validation, coverage, codegen, runner placement, a fake-runner collection check and pipeline wiring. New integration fixtures: `flow-page.html` and `triage-a`/`triage-b.html`.

### Batch 1: safety + probes harvested from ui-ux-auditor v1 (committed 540feff)

**Safety**
- **LOCAL vs NON-LOCAL targets** (`scripts/lib/target.mjs`).
  - LOCAL is loopback, IPv4-mapped loopback, `*.localhost`, `*.test` and `file:`. Everything else is NON-LOCAL.
  - `preflight.mjs` logs the class, stores `target` and `allowNonLocal` in `session.json`, and warns on NON-LOCAL.
  - On NON-LOCAL targets `probe-matrix.mjs` runs read-only: the RTL/i18n DOM mutation and the mocked empty/500 states are SKIPPED, with no `state-*.png` written. `--allow-non-local` turns them back on; only use it after user consent.
  - `UI_AUDIT_FORCE_NON_LOCAL=1` (for tests) can only make classification stricter.
- **Destructive-control blocklist** (`EXCLUDED (safety)`) and **untrusted page text / prompt-injection** rules in SKILL.md (new "Target Safety" section), `ui-auditor.md` and `ui-verifier.md`. Generated smoke specs must not click those controls either.
- **Credential redaction.** `redactUrl`, `redactText` and `redactDeep` scrub these from every string in `probe.json` and probe stdout:
  - sensitive query/fragment params (`token`, `api_key`, `session`, `sig`, …);
  - URL userinfo, JWTs and bearer tokens.

  Preflight's log lines no longer echo raw query strings; a test caught the leak in the `dembrandt` hint.

**Probes**
- **New 667×375 `landscape` viewport**, with the focus-obscuration probe running on it too.
- **`LAY-COLLIDE` (P1):** fixed/sticky chrome overlapping other fixed/sticky chrome. It ignores dialogs, popovers, menus, tooltips, ancestor/descendant pairs and full-bleed canvases.
- **`TYP-CLIP` (P1):** text clipped without an ellipsis. It ignores sr-only text, form fields and marquees.
- **`TYP-CAPS` (P2):** all-caps text under 11px, with 4+ letters so acronyms don't count.
- **`VH-07` (P2):** page surface and `color-scheme` disagree. It reads both computed style and `<meta name="color-scheme">`.
- **Mobile CSS guardrails** (P2, mobile viewports only), read from stylesheet rule text:
  - `MOB-SAFEAREA`: only under `viewport-fit=cover`, and follows `var(--x)` indirection.
  - `MOB-OVERSCROLL`: open dialogs/sheets only.
  - `MOB-HOVERONLY`: `:hover` reveals that have no focus/active/expanded/open twin.
- **ERG changes:**
  - `ERG-TARGET` stays strict at 44px on mobile.
  - On desktop/tablet it applies the WCAG 2.5.8 24px-circle spacing exception.
  - New `ERG-SPACING` (P2) flags mobile touch targets closer than 8px.
- **`probe.json` `toolStatus`:** PASS/FAIL/SKIPPED/INCONCLUSIVE, with reasons, for axe, contrast, focus, RTL and each mocked state. Diagnosis defects now carry up to 5 probe `samples`.

**Rubric and report**
- **`01-diagnose-rubric.md`:** adds `VH-08` (theme/locale parity, critic-only) and all the new probe IDs, plus the viewport list.
- **The report must now include:**
  - a Tool Status section using the four statuses;
  - an Excluded (safety) list;
  - prompt-injection notes;
  - the 3-item Real-device check.

**Tests:** 80, up from 63. They add a `mobile-page.html` fixture, where every check has one case that fires and one look-alike that must not, plus a NON-LOCAL end-to-end test and unit tests for classification and redaction.

## 0.1.2 — 2026-12-10 (bugs from the Claude Code Phase 0–5 field test on flood-monitor)

- **The score reflects fixes.** `VERIFIED` and `DEFERRED` findings no longer carry a negative weight. They stay in the evidence count as weight 0, so confidence does not swing.
  - Defects keep their `weight`, and diagnoses record `positiveEvidence`.
  - The math lives in a shared `scripts/lib/score.mjs`, so `set-status.mjs` re-scores right after applying verdicts.
  - New counts: `counts.verified`, `counts.deferred` and `counts.openP2`.
  - On flood-monitor's final diagnosis the score went from 7.3 to 31.8, with every P0/P1 closed and 6 P2s still open.
- **State verdicts accept `FAIL` and `OPEN`** in `set-status.mjs`, as the verifier contract (`05-sgv-verifier-prompt.md`) already allowed. `FAIL` keeps the closure gate shut.
- **Actionable samples.** `ERG-TARGET`, `MOB-INPUT` and `TYP-MEASURE` now emit up to 10 `{ selector, text, width, height }` samples, and the first three appear in the detail text. v0.1.1 reported only a count.
- **Full-bleed focus targets are exempt from FOCUS-OBSCURED.** That covers `<canvas>` and any element whose visible area is more than 50% of the viewport, such as a MapLibre canvas under floating chrome. Small controls covered by an overlay are still flagged.
- **The `pre-bash` gate handles heredocs and quotes.**
  - It drops bash heredoc bodies (`<<EOF`, `<<-'EOF'`) and PowerShell here-string bodies before scanning. Here-strings (`<<<`) are not mistaken for heredocs.
  - Quoted strings are masked rather than deleted, so `echo "a > b"` is not a redirect but `cat > "src/x.ts"` is still caught.
  - This fixes the field-test false alarm on JSON written via a heredoc.
- **Critic citations are bounds-checked.** In `score-evidence.mjs`, a `path/file.ext:LINE` location whose file does not exist, or whose line is outside `1..lineCount`, is dropped and listed in `rejectedCitations`, both in `diagnosis.json` and on stdout. Selector citations pass through. In the field test, the auditor cited line 121 of a 29-line file.
- **Runner-safe smoke path.**
  - SKILL.md Phase 5 now writes the Playwright spec to the `testDir` of `playwright.config.*`, or else `e2e/` or `.audit/`. It never writes into a Vitest/Jest-collected `tests/` folder.
  - `adapters/claude-code/INSTALL.md` documents `UI_AUDIT_ROOT` for sessions rooted above the project, cleaning up those hooks afterwards, and subagents that load late when added mid-session.
- **Docs and tests:** TODO.md priorities for 0.2.0 are (1) the runner-aware smoke-spec generator and (2) BlazeDiff region diffing. There are 63 tests: 12 new regression tests for fixes 1–6, plus a `canvas-page.html` fixture and new `bad-page.html` elements.

## 0.1.1 — 2026-12-10 (fixes from the first real-project run: flood-monitor, via Antigravity)

On a production React/Tailwind app, v0.1.0 reported 130 defects (11 P0, 113 P1) and a score of 0. Most of them were false positives.
After these fixes, the same app reports 24 defects (3 P0, 15 P1), and every remaining P0 was confirmed by hand. With context-scoped suppressions, the legacy `eslint-disable` lines in that app become P2.

- **SLOP-RAW-COLOR exempts custom-property definitions.** `--x: #hex;` in CSS and `"--x": "#hex"` in inline styles define a token, whatever file they are in.
- **SLOP-OUTLINE-TRAP skips `tabIndex={-1}` / `tabindex="-1"`.** These are programmatic focus targets (headings and regions focused by script), not keyboard stops.
- **SLOP-VIEWPORT-BUG ignores viewport units inside caps.** That covers `max-w-[...]`, `max-width:`, `maxWidth:` and `min(...)` (for example `w-[min(24rem,calc(100vw-2rem))]`).
- **Static findings roll up per (rule, file).** Each rule-and-file pair becomes one defect, with `lines[]` and `count`. Before this, one legacy stylesheet could drive the score to 0 by itself.
- **CONTRAST-DUAL is verified against pixels.** DOMSnapshot blends only ancestor backgrounds, so text over a sibling layer (segmented-control thumbs, positioned pills) failed falsely: 1.23:1 reported versus a real ~17:1. Each failing sample is now re-measured against the dominant colour of a clipped screenshot under its text box, decoded with a zero-dependency PNG decoder. Samples carry `bgSource`.
- **STATE-FOCUS and STATE-HOVER run with transitions frozen.** Right after a forced state change, the computed style returns the transition's start value, so rules such as `transition: background .15s` read as "no change". Sample labels now include classes.
- **FOCUS-OBSCURED waits for finite running animations to settle** (capped at 1s) and reports `coveredBy`, the occluding region, in the diagnosis detail.
- **Rubric: interaction findings are not visible in captures.** The critic must not dismiss FOCUS-OBSCURED, STATE-* or MC-06 because a static screenshot looks clean. It may DEFER them only with a concrete rationale.
- **SLOP-SUPPRESSION depends on context.** A suppression that already exists is legacy debt and drops to P2 (weight −1). That covers the first scan of a session (no baseline yet) and any finding already in `baseline/static.json`. A suppression added after the baseline stays P0 in full scans, and `--from-hook` always reports new ones as P0, so an agent cannot silence a linter to get past a gate.
- **The empty-state stub keeps the API's shape.** For `empty`, `probe-matrix` now calls `route.fetch()`. On an OK `application/json` (or `+json`) response it empties every array, at any depth, and keeps the object keys and scalar values. For example, `{ type: "FeatureCollection", features: [] }` stays an object instead of becoming a bare `[]`.
  - A root array, or a fetch that fails or returns non-2xx, falls back to `[]`.
  - Responses that are not JSON pass through unchanged.
  - `probe.json` records `states.empty.stubKinds`.
  - The old stub sent `[]` to every endpoint, so object-shaped APIs "crashed" on shape rather than on emptiness.
- **Rubric:** Canvas, WebGL, MapLibre and chart-library colour specs are valid `DEFERRED` rationales for `SLOP-RAW-COLOR`. The rule itself is unchanged, and no inline ignore comments are added.
- **Tests:** 56 in total. New regression cases cover each false positive, and the good-page fixture now includes a sibling-thumb segmented control and transitioned hover and focus styles.

## 0.1.0 — 2026-12-10 (initial scaffold)

Built from the final ("patched, Node-ported") files of the Gemini design chat (see `docs/SOURCE.md`), with the fixes below. Each item names the defect in Gemini's version and the change made.

### Fixed — would break or deadlock on first use
1. **Stale script names.** SKILL.md and both agent files still called `bash scripts/preflight.sh`, `probe_matrix.mjs`, `visual_triage.mjs` after the Node port renamed them. All references now use `preflight.mjs`, `probe-matrix.mjs`, `visual-triage.mjs`, with skill-relative `<skill>/scripts/…` paths instead of a hard-coded `.claude/skills/…`.
2. **Gate blocked all work forever once installed.** Hooks were unconditional, so every edit in the repo was blocked whenever `.audit/diagnosis.json` was absent, even outside an audit. Now `preflight.mjs <url>` writes `.audit/session.json`, and every hook is inert without an active session.
3. **Session crash recovery (A3).** Sessions auto-expire after 12h. Every gate block message prints the escape hatch: `node <skill>/scripts/preflight.mjs --end --force`.
4. **Stop hook could never pass.** Nothing could mark critic findings `VERIFIED`, and `score-evidence.mjs` reset them to `OPEN` on every run. Added `scripts/set-status.mjs`, which applies single verdicts or a verifier verdict file and supports DEFERRED with a rationale.
5. **`--end` could bypass closure (A7).** `preflight.mjs --end` runs the closure check and refuses (exit 2) while P0/P1 defects or required states are open; only `--force` overrides it.
6. **Raw-color regex never matched typical CSS.** `\b#fff` requires a word character before `#`, so `color: #fff`, `'#fff'` and `bg-[#fff]` were all missed. It is replaced by a context-aware lookbehind plus filters for CSS id selectors (`#cafe {`) and JS/TS private members (`#def = 1`, `this.#def`).
7. **Comment/URL stripping order (A5).** URLs and `url(…)` are stripped first, then block comments (stateful across lines), then `//` comments, so `https://a//b#fff` neither hides later code nor leaks a fake color.

### Fixed — logic and false positives
8. **Status carry-forward (A1).** Critic findings keep `VERIFIED`/`DEFERRED` across re-runs. Probe/static findings keep only `DEFERRED` with a rationale; if a probe still detects one, it stays `OPEN`. `set-status.mjs` also refuses to mark deterministic findings VERIFIED.
9. **Viewport double-counting.** The dedupe key embedded per-viewport counts, so it never matched. Findings now dedupe on `id + selector/rule` and list their `viewports`, keeping the worst severity and the max count.
10. **Fresh baseline per session (A8).** Starting a new session archives the stale `diagnosis.json`, `state-matrix.json` and `artifacts/baseline/` to `.audit/archive/<timestamp>/`. The first `score-evidence.mjs` run of a session snapshots the baseline, which `visual-triage.mjs` needs; Gemini's version never created it.
11. **Brownfield spam in the PostToolUse scan.** In hook mode, only findings absent from the session baseline are reported (matched on id + file + line text), and only a new P0 exits 2. Other findings go back as non-blocking `additionalContext`. Inert without a session unless `--always` (A2).
12. **Shell-write gate too narrow.** `pre-bash` now also catches `>`/`>>` to any project path, `tee`, `sed -i`/`perl -i`, `cp`/`mv`/`Copy-Item`/`Move-Item`, and `Set-Content`/`Add-Content`/`Out-File`/`New-Item`. It ignores `2>&1`, `>/dev/null`, `2>/dev/null`, `>$null` and `>nul` (A9).
13. **Hand-forged diagnosis.** `.audit/` was fully writable before diagnosis, so an agent could write `diagnosis.json` itself and unlock edits. `diagnosis.json` and `session.json` are now script-owned and blocked for Edit/Write and shell redirects while a session is active, and the gate validates their shape (`assets/diagnosis.schema.json`).
14. **Mobile overflow went undetected.** With `isMobile` emulation Chromium zooms out, so `innerWidth` grows to fit the overflow (400 > 320 was invisible). Overflow and RTL checks now compare against `documentElement.clientWidth`.
15. **Closure fired during audit-only sessions.** The Stop hook blocked the Phase 1 "report and wait for approval" turn. Closure now applies only once source edits begin (counted by the pre-edit/pre-bash gates); `--end` always applies it.
16. **Dependency resolution.** The scripts now resolve `playwright` and `@axe-core/playwright` from the skill folder (`createRequire`), so they work from any target project. `preflight.mjs` prints the exact install command when either package or Chromium is missing.
17. **Network-idle hangs.** `goto(waitUntil: 'networkidle')` never settles on apps with websockets or polling; it now loads first, then waits up to 10s for network idle.
18. **State checks without an API.** Empty/error state findings are reported only when the mocked `--api-glob` route was actually hit.
19. **Contrast with translucent text.** Text-color opacity and translucent backgrounds are composited before computing WCAG/APCA.

### Added (cheap gaps from the original spec)
- `CSS.forcePseudoState` probe on desktop: `['focus-visible']`/`['hover']` with no leading colon, run after screenshots and reset in `try/finally` → `STATE-FOCUS` (P0) and `STATE-HOVER` (P3, info only).
- `LAY-ALIGN` (P2): 1–6px cross-axis drift. Tops are compared only in row flex/grid containers and lefts only in column flex containers, with `align-items` `*start`/`stretch`/`normal` (A4). Accepts Chromium's `flow-start` serialization.
- `RUNTIME-ERROR`, `STATE-CRASH` and `STATE-ERROR-ANNOUNCE` probe IDs, registered in `01-diagnose-rubric.md`.
- `assets/diagnosis.schema.json` and `assets/critic-evidence.schema.json`.
- `adapters/` for Claude Code (hooks + read-only subagents), Antigravity and generic hosts.
- RTL check uses a real ~35% expansion (was a fixed `~~~~` suffix) and is skipped when the page already overflows.
- SKILL.md Invariant #3 (A6): viewport-sized captures are allowed in v0.1; `fullPage` captures stay banned.
