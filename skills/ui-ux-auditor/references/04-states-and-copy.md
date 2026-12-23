# Phase 4: Non-Happy-Path States & Microcopy Hardening

Close every required cell in `.audit/state-matrix.json` (seeded from `assets/state-matrix.template.json`) before moving to Phase 5. Record each closed cell with `node scripts/set-status.mjs --state <name> --status VERIFIED` only after the Phase 5 probe confirms it.

## 1. Mandatory 7-State Coverage
Every interactive surface must handle:
1. **Default:** Clean visual hierarchy, no placeholder lorem ipsum.
2. **Hover:** Gated by `@media (hover: hover)` so mobile taps never latch.
3. **Focus-Visible:** Instant, high-contrast `:focus-visible` ring; `scroll-padding-block-start` ≥ sticky header height so focus is never obscured.
4. **Active / Pending:** Tactile `scale(0.97)` press; submit buttons **disabled** while requests are in flight (`STATE-02`) with honest progress ("Saving…") beyond 1s.
5. **Disabled:** Clearly distinct contrast and `aria-disabled` / `disabled` semantics.
6. **Loading:** Structural **skeleton loaders** matching final layout geometry (no layout-jumping centered spinners).
7. **Error & Empty:**
   - **3-Part Inline Error:** Render inline next to the failing field, move focus to the first error on submit, announce via `aria-live="polite"` or `role="alert"`, and state: **(1) what failed, (2) why, (3) how to recover**. Zero "Oops!", blame, or raw stack traces.
   - **Typology-Matched Empty State:** Distinguish *first-use* (teaches + primary creation CTA), *no search/filter results* (names query + "Clear filters" button), *permission*, and *error*. Never bare "Nothing here".

## 2. Microcopy & i18n Hygiene
- **Verb-First CTAs:** Use specific verb + object ("Save API Key", "Delete project"). Never "Submit", "OK", "Yes/No", or "Continue". Match verb across flow ("Publish" → "Published").
- **Form Labels:** Persistent visible `<label>` on every field. Placeholders show format examples ending in `…`, never replace labels. State constraints upfront in positive phrasing ("Use at least 8 characters").
- **Zero Context Leakage:** Strip backend/stack jargon ("notifications", not "webhook config") and AI buzzwords (*elevate, supercharge, unleash, seamless, empower*).
- **i18n Safety:** Use `Intl.DateTimeFormat` / `Intl.NumberFormat`, complete translatable strings (no concatenation), and `translate="no"` on brand/code tokens.

## 3. Automated Fault-Injection Verification (`--faults <path|offline>`)
`assets/state-matrix.template.json` includes a reusable `"faults"` manifest covering `api-500` (HTTP 500), `api-429` (rate limit), `api-empty` (empty/null data), `api-stale` (stale snapshot), `offline`, and `slow-3g`. Pass it (or the built-in `--faults offline` preset) to both runners on `LOCAL` targets (or `NON-LOCAL` only with `--allow-non-local`):

```bash
node <skill>/scripts/probe-matrix.mjs http://localhost:5173 --faults .audit/state-matrix.json
node <skill>/scripts/probe-matrix.mjs http://localhost:5173 --faults offline
node <skill>/scripts/smoke-spec.mjs --run --faults .audit/state-matrix.json
```

All four checks emit under domain **`STATES`**:
- **`ERR-RAW-LEAK` (P1):** Visible `NaN`, `undefined`, `[object Object]`, JS stack traces, or raw JSON payloads in error/degraded states.
- **`ERR-STUCK-LOADING` (P1):** Spinners, skeletons, `aria-busy="true"`, or "Loading…" left active with no error or empty fallback after settlement.
- **`ERR-NO-RECOVERY` (P2):** Error banners lacking an actionable recovery control (`Retry`, `Reload`, `Back`, `Dismiss`, etc.) or clipped/overlapping fixed chrome.
- **`ERR-FORM-WIPE` (P1, `smoke-spec.mjs`):** Form submission failures that wipe filled visible input values to `""` instead of preserving user input.
