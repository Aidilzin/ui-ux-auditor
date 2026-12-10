# Source & design rationale

> **Naming history.** v2 was developed as `ui-ux-audit-fix` (0.1.0–0.2.0, in a separate local project), then consolidated into this repository as `ui-ux-auditor` 2.0.0. The original v1 skill is preserved at tag `v1.0.0`. References to `ui-ux-audit-fix` below are historical.

Designed in the Gemini chat "Fixing AI UI Audits" (Deeper analysis, 2026-12-10): https://share.gemini.google/eSpVzmusNiKd

## Thesis
AI "industry standard" audits feel off because agents **audit for compliance, while top products design for cognition**. They polish the container instead of fixing the flow (IA), flatten visual hierarchy (identical bordered cards, uniform type), skip progressive disclosure, and optimize toward the average SaaS template.

Fix: split the work into **Subtraction/IA → Hierarchy → States/Copy → Verification**, gate diagnosis before code, and have scripts measure what LLMs measure badly.

## The five architectural laws (from the two deep-research reports)
1. **Lean, problem-triggered SKILL.md.** Compliance decays with rule count, and problem-phrased descriptions trigger far more reliably than ones that name CSS mechanics. Detailed rubrics live in one-level-deep `references/`, loaded only in their phase.
2. **Route by surface mode, never by company:** Operate, Persuade, Read or Experience.
3. **Offload geometry to Playwright + CDP.** VLMs are near coin-flip on overflow and overlap, and full-page screenshots downscale text into illegibility. Feed only native-resolution captures.
4. **Evidence-catalog math instead of 0–4 LLM scores.** Ungrounded ratings align near chance. Scripts and a fresh critic emit signed catalog IDs, and `score-evidence.mjs` aggregates them as `Σw/√n`, with an evidence-density multiplier.
5. **Enforce gates mechanically.** Run read-only subagents for audit and verification, a PreToolUse block (exit 2, since exit 1 fails open), a PostToolUse lint and a Stop closure check, with 1–2 retries max.

## Provenance of files
| Area | Origin |
| :--- | :--- |
| `references/01–05` | Gemini's text. 01 adds a deterministic-ID table; 04/05 add `set-status.mjs` verdict plumbing. |
| `SKILL.md` | Gemini's ~95-line starter, updated for renamed scripts, session lifecycle, verdicts and Invariant #3 (v0.1). |
| `scripts/*.mjs` | Gemini's final Node port, plus the fixes in `CHANGELOG.md`. `set-status.mjs` and `lib/` are new. |
| `assets/DESIGN.md.template`, `state-matrix.template.json` | Gemini's, verbatim except placeholder dates. |
| `assets/*.schema.json`, `adapters/` | New. |

The deep-research reports themselves ("Agentic UI/UX Auditing Heuristics", "UI/UX Audit Skill Architecture") were attachments in that chat and are not in this repo.
