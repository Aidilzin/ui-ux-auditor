# Phase 3: Hierarchy, Layout & Craft Floor

Load this file immediately before editing UI code. Preserve incumbent `DESIGN.md` tokens on refinements; never overwrite a project's visual identity with generic defaults.

## 1. Mode-Separated Corridors
| Dimension | Operate (Dashboards / Tools / Forms) | Persuade (Landing / Pricing) |
| :--- | :--- | :--- |
| **Typefaces** | 1 crisp sans + mono for code/IDs. No display fonts in UI controls. | 1–2 deliberate families with clear contrast. |
| **Type Scale** | Fixed `rem` scale (1.125–1.25×); 14px UI base; 13px labels; 12px floor. | Modular scale (≥1.333×); 16–18px body; 55–65ch prose cap. |
| **Surfaces** | Borders-only or dark lightness ladder (+7%→+9%→+12%); card-less dashboards. | Committed brand ground; full-bleed planes; never border + wide shadow. |
| **Motion** | **0ms** on 100+/day shortcuts; 100–160ms press; 150–250ms state (300ms max). | One authored hero moment; 200–500ms transitions; zero parallax. |
| **Read Mode** | 16px min body, 1.6–1.7 unitless line-height, 65ch max-width, ≤4 sidebar siblings. | — |

## 2. Engineering Invariants (Linear / Stripe / Vercel / Raycast)
- **Layout & Spacing:** Fix 1–6px sibling misalignments at the shared flex/grid container (no per-element margin hacks). Enforce ≥2× inter-group to intra-group gap. Ensure `gap_above_heading > gap_below_heading`.
- **Contrast (Dual Gate):** Pass both **WCAG 2.2 AA** (≥4.5:1 body, ≥3:1 large/UI) and **APCA 0.98G-4g** (`Lc ≥75` body, `Lc ≥90` small/thin, `Lc ≥45` large). Adjust **OKLCH lightness**, never hue.
- **Borders & Radii:** Draw each border once (avoid double-darkened intersections). Enforce concentric radii: `R_outer = R_inner + padding + border`.
- **Typography:** Unitless `line-height`, `em` tracking (≥`-0.04em`), `font-variant-numeric: tabular-nums` on dynamic/table numbers, `16px` minimum `<input>` on mobile.
- **Motion Physics:** Never animate from `scale(0)`—enter from `scale(0.95); opacity: 0` with custom ease-out (`cubic-bezier(0.23, 1, 0.32, 1)`). Press feedback: `scale(0.97)` on `:active`. Anchor popovers to trigger `transform-origin`. Gate hover effects behind `@media (hover: hover) and (pointer: fine)`. Preserve opacity fades under `prefers-reduced-motion: reduce`.

## 3. Anti-Slop Bans → Positive Replacements (Avoid the "Sterile Default")
- **Rejecting:** Raw `#hex`/`rgb()` in components → **Use:** Semantic tokens (`var(--color-text-secondary)`).
- **Rejecting:** Purple/cyan glow or `bg-clip-text` headlines → **Use:** High-contrast neutrals + 1 brand accent + typographic weight/scale.
- **Rejecting:** Single italic accent word in roman headline → **Use:** Coherent typographic treatment with sharper copy.
- **Rejecting:** Decorative 3–4px `border-left` side-stripes → **Use:** Full hairline border, subtle tint, or genuine semantic status cue.
- **Rejecting:** Second-order "Tasteful AI" (warm cream + italic serif + terracotta) → **Use:** Palette and materials grounded in `DESIGN.md`.
