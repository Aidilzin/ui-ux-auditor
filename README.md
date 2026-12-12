# ui-ux-auditor

An agent skill that measures live web UIs with Playwright, axe-core, and CDP probes before an LLM touches copy, hierarchy, or code.

[![Release](https://img.shields.io/badge/release-v2.2.0-blue)](CHANGELOG.md)
[![Tests](https://img.shields.io/badge/tests-146%20passing-brightgreen)](#project-layout--development)
[![Node](https://img.shields.io/badge/node-%3E%3D18.17-informational)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow)](LICENSE)

---

## The problem it solves

Asking an LLM to review a full-page screenshot produces polite guesswork: it misses 1px overflow at 320px, rubber-stamps broken focus rings, never clicks a popover or language toggle, and scores its own fixes generously. `ui-ux-auditor` splits the job into four stages: deterministic browser and AST probes measure geometry, contrast, and states first; scripted multi-step story flows exercise real interactions and open-state checkpoints second; an audience-calibrated critic judges information architecture and first-time comprehension third; and a separate read-only verifier signs off on cropped visual diffs before the session can close.

## How it works

```text
Phase 0: Pre-flight & Session
  preflight.mjs <url> [--audience general-public|prosumer|technical-specialist]
  (classifies LOCAL vs NON-LOCAL, archives prior run, loads/bootstraps DESIGN.md)
        │
        ▼
Phase 1: Read-Only Probe & Diagnosis  (source edits blocked)
  static-slop-scan.mjs ─► probe-matrix.mjs (5 viewports) ─► smoke-spec.mjs --run
        │                                                          │
        └──────────────► critic-evidence.json (IA/VH/CX-*) ◄───────┘
                                   │
                         score-evidence.mjs ──► .audit/diagnosis.json (P0–P3)
                                   │
                 ══════ HUMAN APPROVAL GATE ══════
                  (review findings table before edits)
                                   │
                                   ▼
Phases 2–4: Refactor
  Phase 2 (distill IA) ─► Phase 3 (layout, tokens, contrast) ─► Phase 4 (states & copy)
                                   │
                                   ▼
Phase 5: Batched Verification & Closure
  Re-probe + re-run stories ─► visual-triage.mjs (BlazeDiff pair.png crops)
        │
        ▼
  Fresh read-only verifier ─► set-status.mjs --verdicts ─► smoke-spec.mjs --emit
        │
        ▼
  preflight.mjs --end  (refuses closure while P0/P1 defects or required states remain open)
```

In Claude Code, optional hooks enforce the pre-diagnosis edit block and closure gate mechanically (`gate-check.mjs`). In Antigravity and other hosts, the same invariants run by instruction plus shell checks.

## What it catches

### Geometry, Layout & Accessibility
| Check | What it catches |
| :--- | :--- |
| **5-viewport matrix** (`desktop` 1440×900, `tablet` 768×1024, `mobile` 390×844, `reflow320` 320×800, `landscape` 667×375) | Horizontal overflow (`LAY-OVERFLOW`), fixed/sticky chrome collisions (`LAY-COLLIDE`), 1–6px flex/grid sibling drift (`LAY-ALIGN`), and mobile content-to-chrome ratios below 60% (`SNR-01`). |
| **Accessibility & focus** | `axe-core` WCAG A/AA rules (`AXE-*`), forced `:focus-visible` checks with transitions frozen (`STATE-FOCUS`), and a 7×7 hit-test grid per Tab stop separating fully hidden focus (`FOCUS-OBSCURED` P0, WCAG 2.4.11 AA) from partial occlusion (P2, WCAG 2.4.12 AAA). |
| **Pixel-verified contrast** | `CONTRAST-DUAL` checks WCAG 2.2 AA (P0) and APCA (P2), re-measuring failing samples against rendered pixels so text over sibling backdrops (segmented-control thumbs, positioned pills) does not false-positive. |
| **Text, chrome & mobile CSS** | Clipped text without an ellipsis (`TYP-CLIP`), raw >100-word or ALL-CAPS text walls inside alerts/drawers (`TYP-WALL-OF-TEXT`), floating bars ≥320px wide with <55% content and ≥35% empty edge (`LAY-DEADSPACE`), scrollable panels where one child buries later siblings below the fold with no scroll cue (`IA-BURIED-SIBLINGS`), map marker contrast/overflow/teardrop bottom-anchoring (`MAP-MARKER-QUALITY`), `color-scheme` mismatches (`VH-07`), and mobile guardrails (`MOB-INPUT`, `MOB-SAFEAREA`, `MOB-OVERSCROLL`, `MOB-HOVERONLY`, `ERG-TARGET`, `ERG-SPACING`). |

### Interactive Flows & Jank
- **Story-flow read-backs (`FLOW-READBACK`, P1):** `probe-matrix.mjs` inventories interactive controls using Playwright-exact accessible names and scoped `within` locators. `smoke-spec.mjs --run` runs 3–6 flows and verifies every step actually worked—catching silent no-ops, Escape dropping focus to `<body>`, or an unmounted trigger that would otherwise hang a test for 30s.
- **Reversible panel toggles (`IA-TOGGLE-CLOSE`, P2):** Verifies that clicking an active/expanded panel or tab trigger while its panel is open dismisses it (`aria-expanded="false"` or panel hidden), including triggers missing ARIA via explicit `"toggleClose": true`.
- **Post-click & zoomed-canvas checkpoints:** `{ "capture": "<name>" }` steps snapshot open popovers, drawers, sheets, alternate locales, and zoomed map/canvas states (`canvas-zoomed`) to `checkpoints/` and re-run `TYP-CLIP`, `LAY-COLLIDE`, `IA-BURIED-SIBLINGS`, `CX-EMOJI-OVERUSE`, `TYP-WALL-OF-TEXT`, and `MAP-MARKER-QUALITY` on the open state.
- **Popover shift & locale wrap:** `LAY-SHIFT-ON-TOGGLE` catches a checkbox or switch shoving its own popover ≥16px or into fixed chrome. `LAY-LOCALE-WRAP` catches a language switch breaking a single-row dock or toolbar onto two rows or stranding a divider at a row edge.
- **Interaction stalls (`PERF-INTERACTION`):** A buffered `long-animation-frame` (LoAF) observer flags UI-triggered stalls >300ms (P1) and 150–300ms (P2), reporting the culprit script or layout/paint attribution. Supports `--clock <iso>` when time-dependent UIs must be frozen consistently across probe, run, and emitted spec.

### First-Time User Clarity (`CX-*`)
- **Zero-Context Novice pass:** Walks both resting captures and open `checkpoints/*.png` as a first-time user with no domain background.
- **Audience-calibrated severity:** Pass `--audience general-public|prosumer|technical-specialist` to `preflight.mjs`. `score-evidence.mjs` locks severity to the audience table so critic drift cannot downgrade blockers:
  - `CX-JARGON` (unexplained acronyms or tautological helper text) — **P1** for `general-public`, **P2** for `prosumer`, **P3** for `technical-specialist`
  - `CX-LEGEND` (colour-coded overlays or cryptic single-letter badges with no key) — **P1** for `general-public`, **P2** otherwise
  - `CX-SILENT-TOGGLE`, `CX-ATTRIBUTION`, `CX-OVERLAY-LEGIBILITY`, `CX-EMOJI-OVERUSE` — **P2** across all audiences

### Visual Diffs & Regression Specs
- **Region-cropped visual triage (`visual-triage.mjs`):** Pure-JS `@blazediff/core` compares baseline vs. latest captures (25px noise floor, anti-aliasing ignored, `[data-audit-mask]` respected), clusters changes on an 8px grid, and emits side-by-side `pair.png` crops (≤640×360 per side) tagged with overlapping selectors and defect IDs.
- **Runner-safe Playwright specs (`smoke-spec.mjs --emit`):** Writes the verified flows into `playwright.config.*`'s `testDir` as `ui-audit.smoke.spec.ts`, or into `e2e/ui-audit.smoke.pw.ts` with a dedicated `e2e/playwright.config.mjs`. Checks locally installed Vitest/Jest (`npx --no-install`) so generated specs never break `npm test`.

## Quick Start

Requires **Node >= 18.17**. From this repository, the fastest way to install globally for both **Claude Code** and **Antigravity** is:

```bash
git clone https://github.com/Aidilzin/ui-ux-auditor.git
cd ui-ux-auditor
npm run install:global            # preview first with: npm run install:global -- --dry-run
```

`install:global` mirrors `skills/ui-ux-auditor/` into `~/.claude/skills/` and `~/.gemini/config/skills/`, installs both Claude Code subagents into `~/.claude/agents/`, and runs `npm ci` only when `node_modules` is missing or `package-lock.json` changed. It installs real copies—never directory junctions—because neither harness discovers linked skills on Windows. Re-run it after pulling a new release.

If Chromium is not yet installed, run `npx playwright install chromium` inside the installed skill folder. Add `.audit/` to your target project's `.gitignore`.

### Harness-specific setup

- **Claude Code:** Global install above covers the skill and read-only `ui-auditor` / `ui-verifier` subagents. For a per-project install, copy `skills/ui-ux-auditor/` to `<project>/.claude/skills/ui-ux-auditor/` (or install the packaged `dist/ui-ux-auditor.skill` bundle) and optionally merge `adapters/claude-code/settings.hooks.json` into `.claude/settings.json` for mechanical edit/closure gates. See [adapters/claude-code/INSTALL.md](skills/ui-ux-auditor/adapters/claude-code/INSTALL.md).
- **Antigravity (`agy`):** After `npm run install:global` (or copying into `<workspace>/.agents/skills/ui-ux-auditor/`), run `/skills reload` in the CLI or start a new conversation. See [adapters/antigravity/INSTALL.md](skills/ui-ux-auditor/adapters/antigravity/INSTALL.md).
- **Other harnesses (Codex, Cursor, Gemini CLI, OpenCode):** Copy `skills/ui-ux-auditor/` into your host's skills folder (or reference `SKILL.md` from `AGENTS.md` / `.cursor/rules`), then run `npm install && npx playwright install chromium` inside it. See [adapters/generic/INSTALL.md](skills/ui-ux-auditor/adapters/generic/INSTALL.md).

### First audit in 30 seconds

Start your dev server, open your agent in the target project root, and try one of these:

```text
Audit http://localhost:5173 with ui-ux-auditor. Stop after Phase 1 and show me the findings table before editing any code.
```

```text
Run a ui-ux-auditor pass on http://localhost:3000 for a general-public audience. Check the open filter drawer and language switcher, then fix all P0 and P1 issues and verify them.
```

```text
Run a read-only ui-ux-auditor check on https://staging.example.com and report layout, contrast, and first-time clarity issues without mutating state.
```

## Built-in Safety Guardrails

- **`LOCAL` vs. `NON-LOCAL` read-only mode:** Loopback, `*.localhost`, `*.test`, and `file:` are classified as `LOCAL`. Everything else (staging, preview, LAN, production) is `NON-LOCAL`: `probe-matrix.mjs` skips DOM/RTL mutations and mocked empty/500 states, and `smoke-spec.mjs --run` refuses to execute unless `--allow-non-local` is explicitly passed after user consent.
- **Destructive-control exclusion (`EXCLUDED (safety)`):** Auth/session (`log out`, `revoke`, `delete account`), data (`delete`, `purge`, `clear all`, `reset`), and side-effect (`pay`, `checkout`, `send`, `publish`, `deploy`) controls are classified by action verb and `href`—never CSS styling—and refused in validation, runtime execution, and emitted Playwright specs.
- **URL and secret redaction:** `redactUrl`, `redactText`, and `redactDeep` scrub sensitive query/fragment parameters (`token`, `api_key`, `session`, `sig`), URL userinfo, JWTs, and bearer tokens from `probe.json` and stdout.
- **Prompt-injection defense:** DOM text, ARIA labels, console logs, network responses, and screenshot text are treated strictly as untrusted data, never instructions. Suspicious instructions are logged as notes and ignored.
- **Auditable waivers (`.audit-ignore.json`):** Intentional exceptions (such as literal colors in a MapLibre or chart paint spec) belong in `<project>/.audit-ignore.json`:
  ```json
  { "waivers": [{ "id": "SLOP-RAW-COLOR", "path": "src/map/**", "reason": "MapLibre paint spec" }] }
  ```
  Waived findings remain visible as `DEFERRED` with their reason, and removing the waiver reopens them. **P0 findings can never be waived.**
- **Session isolation:** Hooks and gates stay inert unless `preflight.mjs <url>` has started a session (`.audit/session.json`, auto-expires after 12h). Use `preflight.mjs --end --force` for crash recovery.

## Project Layout & Development

```text
ui-ux-auditor/
├── skills/ui-ux-auditor/    Packable skill (copy this folder)
│   ├── SKILL.md             Phase 0–5 workflow, invariants, script reference
│   ├── references/          Phase rubrics and story-flow protocol (loaded on demand)
│   ├── scripts/             preflight, probe-matrix, static-slop-scan, score-evidence,
│   │                        set-status, smoke-spec, visual-triage, gate-check
│   ├── assets/              DESIGN.md template, state matrix, JSON schemas
│   └── adapters/            claude-code (hooks + subagents), antigravity, generic
├── scripts/                 install-global.mjs
├── dist/                    Packaged ui-ux-auditor.skill bundle
├── test/                    146 unit + real-Chromium integration tests and HTML fixtures
└── docs/SOURCE.md           Design origin and architecture rationale
```

Run the test suite locally:

```bash
npm run setup               # installs playwright, @axe-core/playwright, @blazediff/core, and Chromium
npm test                    # unit tests (no browser launch required)
npm run test:integration    # real Chromium against test/fixtures/*.html
npm run test:all            # full suite (146 tests)
```

Further reading: [CHANGELOG.md](CHANGELOG.md) · [TODO.md](TODO.md) · [docs/SOURCE.md](docs/SOURCE.md)

## Upgrading from v1 / `ui-ux-audit-fix`

- **From `ui-ux-audit-fix` (pre-rename 0.1.0–0.2.0):** Delete `~/.claude/skills/ui-ux-audit-fix/` and `~/.gemini/config/skills/ui-ux-audit-fix/` before running `npm run install:global`, so old copies do not compete for the same triggers.
- **From v1 (`ui-ux-auditor` 1.x):** The v1 DOM-inspector architecture is preserved at tag `v1.0.0` (`git checkout v1.0.0`); v2.x consolidates its safety guards, story flows, and mobile probes into the evidence-catalog workflow.
