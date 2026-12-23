# Story Flows, Read-Back & Coverage

Read this before writing `.audit/stories.json` (Phase 1 step 4). Scripts do the running and checking. You only choose the flows.

## 1. Start from the inventory
`probe-matrix.mjs` writes `.audit/artifacts/latest/inventory.json`, with entries for `desktop` and `mobile`.
- **Grouping:** every visible control is grouped into an **equivalence class**: landmark › parent signature › role › class pattern.
- **Data states:** each class lists the data states seen, such as `normal`, `pressed`, `selected`, `expanded`, `disabled`, `invalid`, `warning`/`danger` (from `data-severity`/`data-state` or status classes).
- **Representatives:** each class has **one representative per state**.
- **Exclusions:** classes marked `"excluded"` are destructive or account-altering controls, judged by action verb or `href` (delete, log out, pay, publish…), never by a `danger` style. **Never target them.**
- **Cost:** 40 identical station rows cost one class, not 40 steps. Test one representative per *distinct state*, for example one normal, one warning and one danger.
- **Names and duplicate labels:** `name` is the accessible name exactly as Playwright's `getByRole` computes it (`"2 Danger"`, never `"2Danger"`; screen-reader-only text included). When several controls share a name, the entry has `"ambiguous": N` and its `locator` already adds `exact` and/or `within` (the nearest unique named landmark, dialog or toolbar). **Copy `locator` as your target.** An unresolved one (`"unresolved": true`) needs `testId` or `css`.
- **Volatile numeric badge counts:** names containing live counts (e.g. `"Alerts (10)"`, `"Alerts 10"`, `"3 unread"`, `"Inbox [4]"`, `"Messages • 12"`) are annotated with `volatileName: { baseName, suggestion }` in `inventory.json`. Avoid `exact: true` on these labels—scope with `within` and match the base label instead (`smoke-spec.mjs` warns at validation when `exact: true` targets a volatile name).

## 2. Write 3–6 stories that cover every non-excluded class
- **Stories 1–2, core happy paths:** entry → pick a representative item → inspect its detail/drawer → return.
- **Stories 3–4, secondary controls and state parity:** search, filters, sort, toggles, tabs, popovers, theme and language switches. State must survive each switch (`VH-08`).
- **Stories 5–6, negative and edge cases:** an empty search (empty state), invalid input with recovery, dialog dismissal (Escape *and* close button), and Back/Forward.
- **Checkpoints:** after every step that opens a popover, sheet, drawer, menu or dialog, or switches language, add `{ "capture": "<name>" }`. The auditor judges these open states (layout checks, Zero-Context Novice `CX-*` pass), not just the resting page.
- **Zoomed canvas / map checkpoints:** whenever `inventory.json` detects interactive zoom controls (e.g., `"Zoom in"`, `"+"`, zoom buttons, or click-to-zoom region/area controls alongside a `<canvas>`), include a story that zooms in at least 3–4 steps (or activates a zoom-to-area control) and runs `{ "capture": "canvas-zoomed" }` so overlay z-ordering, label legibility, and geometry alignment are judged at detail zoom, not only at overview zoom.
- **Reversible panel toggles (`IA-TOGGLE-CLOSE`):** every `open` step targeting a dock panel, popover, or sheet trigger MUST set `"toggleClose": true` (so `smoke-spec.mjs` verifies that re-clicking the active trigger closes the panel even if the button forgot `aria-expanded` / `aria-pressed`). You can also use `{ "dismiss": "trigger" }` to close via re-clicking the trigger.
- **Language switches:** tag the click with `"locale": true`. The runner already compares toolbars when `<html lang>` changes, but SPAs often forget to update it.

Use `"viewport": "mobile"` for touch-only paths, such as drawers, bottom sheets, carousels, and long-press menus. On mobile/touch contexts (`isMobile: true` / `hasTouch: true`), `click`, `toggle`, `open`, and `dismiss` automatically dispatch `tap` (falling back to `click` if a context does not support tap). You can also write explicit `tap`, `longPress`, and `swipe` steps:

```json
{ "stories": [
  { "id": "S1", "title": "Search narrows the list", "viewport": "desktop", "steps": [
    { "goto": "/" },
    { "fill": { "label": "Search stations" }, "value": "river" },
    { "expect": { "role": "button", "name": "Riverside" }, "visible": true },
    { "fill": { "label": "Search stations" }, "value": "zz-no-match" },
    { "expect": { "text": "No stations match" }, "visible": true }
  ] },
  { "id": "S2", "title": "Detail dialog", "viewport": "mobile", "steps": [
    { "open": { "role": "button", "name": "Details" } },
    { "capture": "details-open", "panel": { "role": "dialog" } },
    { "dismiss": "Escape" }
  ] },
  { "id": "S3", "title": "Layers and language", "steps": [
    { "toggle": { "role": "button", "name": "Layers" }, "attr": "aria-expanded" },
    { "capture": "layers-open" },
    { "toggle": { "role": "switch", "name": "Rivers" }, "attr": "aria-checked" },
    { "click": { "role": "button", "name": "2 Danger", "within": { "role": "navigation", "name": "Rivers" } } },
    { "click": { "role": "button", "name": "Español" }, "locale": true },
    { "capture": "spanish" }
  ] },
  { "id": "S4", "title": "Touch gestures on mobile", "viewport": "mobile", "steps": [
    { "tap": { "role": "button", "name": "Photos" } },
    { "swipe": { "direction": "left", "target": { "role": "region", "name": "Gallery" }, "distance": 220, "steps": 10 } },
    { "longPress": { "role": "button", "name": "Station pin" }, "durationMs": 650 },
    { "capture": "context-menu-open", "keyboard": true },
    { "swipe": "down" }
  ] },
  { "id": "S5", "title": "Desktop negative check for touch-only hold", "viewport": "desktop", "steps": [
    { "mouseHold": { "role": "button", "name": "Station pin" }, "durationMs": 650, "expectAbsent": { "role": "menu", "name": "Pin actions" } }
  ] }
] }
```

## 3. Step vocabulary (one action per step)

**Read-back** means a check the runner does automatically after the action. Every check must pass, or the step fails with `FLOW-READBACK`.

| Step | Does | Automatic read-back |
| :--- | :--- | :--- |
| `{ "goto": "/path" }` | Navigate (relative to the session URL). A story whose first step is not `goto` starts at `/` | — |
| `{ "click": T }` | Click (uses `L.tap(T)` automatically on touch/mobile contexts) | — (follow it with `expect`) |
| `{ "tap": T }` | Touch tap (`L.tap(T)` on mobile/touch contexts; `L.click(T)` on desktop) | — (follow it with `expect` or `capture`) |
| `{ "longPress": T, "durationMs"?: 600 }` | Touch/pointer press-and-hold on `T` for `durationMs` ms (default `600`) | — (follow it with `expect` or `capture`) |
| `{ "mouseHold": T, "durationMs"?: 600, "expectAbsent"?: T, "assertClosed"?: T }` | Desktop cross-context negative check: dispatches mouse hold via `page.mouse` (never CDP touch) to confirm touch-only gestures do not misfire on desktop (pair with mobile pointer-event gesture fixes) | Asserts `expectAbsent` / `assertClosed` target is hidden or absent |
| `{ "swipe": "left" \| "right" \| "up" \| "down" }` or `{ "swipe": { "direction": …, "target"?: T, "distance"?: px, "steps"?: n } }` | Touch/pointer drag across `target` box (or viewport center if omitted) | — (follow it with `expect` or `capture`) |
| `{ "fill": T, "value": "x", "keyboard"?: true\|false }` | Fill an input. On mobile, filling an input inside an open dialog/drawer/sheet/popover automatically runs a lightweight `softKeyboardPass` unless `"keyboard": false` | Value reads back as `x` |
| `{ "toggle": T, "attr": "aria-pressed" }` | Click a toggle (`attr`: `aria-pressed` \| `aria-checked` \| `aria-expanded` \| `aria-selected`) | Attribute flips `true`↔`false`. If it stays the same, that's a silent no-op |
| `{ "open": T, "dialog": D?, "toggleClose"?: true }` | Click a trigger (`D` defaults to `{ "role": "dialog" }`) | Dialog visible **and** focus inside it. When `toggleClose: true` (or the trigger has `aria-expanded="true"` / `aria-pressed="true"`), re-clicks the trigger to verify reversible close (`IA-TOGGLE-CLOSE`) |
| `{ "dismiss": "Escape" \| "trigger" \| T, "dialog": D? }` | Press a key, re-click the `open` trigger, or click a close control | Dialog hidden **and** focus returned to the `open` trigger. If `"trigger"` fails to close, emits `IA-TOGGLE-CLOSE` |
| `{ "press": "Enter", "target": T? }` | Key press | — |
| `{ "expect": T, "visible" \| "value" \| "attr" \| "count" \| "focused" \| "text": … }` | Assert an outcome (result count, empty state, `aria-current`…) | It *is* the read-back |
| `{ "expectUrl": "?q=river" }` | URL contains a substring | — |
| `{ "back": true }` | Browser Back | — |
| `{ "ariaSnapshot": T, "snapshot": "- heading \"Stations\" [level=1]" }` | Structural snapshot | Asserted in the emitted spec only; skipped by `--run` |
| `{ "capture": "name", "panel"?: T, "keyboard"?: true, "dynamicChrome"?: true }` | Checkpoint: `checkpoints/<story>-<name>.png` (+ `-panel.png` of `T`). Optional `keyboard: true` runs `softKeyboardPass` (incl. `MOB-KEYBOARD-COLLAPSE`); `dynamicChrome: true` runs `dynamicChromePass`. Names: letters, digits, `-`, `_`; unique per story | Runs `TYP-CLIP`, `LAY-COLLIDE`, `IA-BURIED-SIBLINGS`, `CX-EMOJI-OVERUSE`, `TYP-WALL-OF-TEXT` (+ optional Tier 2 passes) on the open state |

Any step may add `"locale": true` (it switches language), so the toolbar wrap check runs even when `<html lang>` does not change.

**Targets (`T`)**, in order of preference:
1. `{ "role": "button", "name": "Save", "exact"?: true }`
2. `{ "label": "Email" }`
3. `{ "placeholder": … }`
4. `{ "text": … }`
5. `{ "testId": … }`
6. `{ "css": "#id" }`, as a last resort

Any target may add `"within": T` to scope it (e.g. `{ "role": "button", "name": "Close", "within": { "role": "dialog", "name": "Layers" } }`). An ambiguous target is warned at validation and reported as INCONCLUSIVE at run time, with the inventory locator to use.

Use names exactly as `inventory.json` lists them, so coverage can match them.

## 4. Run, read, report
- **Before you run:** `smoke-spec.mjs` validates first. It refuses (exit 2) any step aimed at an excluded control, by name or by inventory. A **runtime guard** also re-checks the actual element before every click or fill, so `css`/`testId` targets cannot slip past.
  - **NON-LOCAL targets:** `--run` is refused unless preflight was started with `--allow-non-local` after the user consented.
- **Results:** `--run` writes `stories-run.json` with each story's status:
  - `PASS`;
  - `FAIL`: a read-back failed, which becomes `FLOW-READBACK` (P1) and blocks closure until a re-run passes;
  - `INCONCLUSIVE`: an action could not run (missing target, timeout, safety refusal). Fix the story; it is not a product defect.
- **Coverage:** `coverage.md` is the **Coverage Matrix**: X/Y unique patterns, with states available vs tested and PASS/FAIL per row. A row fails only if its own step failed. Paste it into the report. It is report-only.
- **Automatic measurements during `--run`** (no extra steps needed; recorded in `stories-run.json` and scored by `score-evidence.mjs`):
  - `LAY-SHIFT-ON-TOGGLE`: a toggle/switch/checkbox inside an open panel or popover moves it ≥ 16px or makes it collide with fixed chrome.
  - `LAY-LOCALE-WRAP`: after a language switch, a one-row toolbar wraps or strands a divider.
  - `IA-TOGGLE-CLOSE`: clicking an active/expanded panel or tab trigger while its panel is open fails to close/dismiss it.
  - `PERF-INTERACTION`: the worst UI-triggered Long Animation Frame per story (> 300ms P1, 150–300ms P2), with the culprit script.
- **Fault injection (`--faults <path|offline>`):** runs fault scenarios from a manifest (such as `assets/state-matrix.template.json`) or the built-in `offline` preset. For `formSubmit` scenarios, checks **`ERR-FORM-WIPE`** (P1, filled inputs cleared to `""` on failed submit) alongside **`ERR-RAW-LEAK`**, **`ERR-STUCK-LOADING`**, and **`ERR-NO-RECOVERY`**, writing `faults` into `stories-run.json`. Skipped on `NON-LOCAL` targets without `--allow-non-local`.
- **Clock:** real time by default. `--clock <iso>` freezes `Date` in `--run` and the emitted spec. Use the same value as `probe-matrix.mjs`; a mismatch is warned.
- **Spec:** `--emit` (Phase 5) writes the spec where only Playwright collects it (SKILL.md Phase 5 step 3). If the repo lacks `@playwright/test`, it prints the install command instead of installing anything.
