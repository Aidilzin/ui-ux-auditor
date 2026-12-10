# Phase 2: Subtraction & Information Architecture (`distill`)

Prune structural noise **before** touching typography, color, or spacing. Never polish clutter.

## Behavioral Safety Lock (Check Before Deleting Anything)
Preserve all existing interactive contracts so refactoring never breaks tests or functionality:
- Keep existing ARIA roles, accessible names (`getByRole`), `data-testid` attributes, keyboard handlers, and form `name`/`autocomplete` wiring.
- Never remove decision-critical data or required user actions—move secondary complexity behind progressive disclosure instead.

## Four-Step Subtraction Audit
1. **Card Deletion Test:** Default to **card-less**. If removing a container's border, shadow, fill, and radius leaves comprehension intact, delete the wrapper. Flatten all nested cards ("card inception") immediately.
2. **CTA & Action Pruning:** Enforce **1 filled primary CTA** per viewport. Demote competing buttons to secondary/ghost variants. Collapse >3 secondary toolbar or row actions into an overflow menu (`...`).
3. **Chrome & Furniture Cuts:** Delete tracked ALL-CAPS eyebrows above headings, non-sequential `01 / 02 / 03` markers, perpetual status badges (`ACTIVE`, `LIVE`, `SYNCED`), pulsing decorative dots, and intro paragraphs that merely repeat the heading.
4. **Modal-by-Reflex Removal:** Replace routine edit/filter/preview modals with inline editing, popovers, or drawers. Reserve modals strictly for irreversible confirmations or focus-interrupting decisions.
