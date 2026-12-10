# ui-ux-auditor

An agent skill that audits and refactors web UIs to top-tier product standards instead of generic "AI slop".
- Deterministic Playwright/CDP probes and a static anti-slop scan measure geometry, contrast and states.
- The agent judges information architecture, hierarchy and copy against an evidence catalog.
- A fresh read-only critic verifies the result.
- Gates are mechanical where the host supports hooks, and instruction-based elsewhere.

Works with Claude Code, Antigravity, and any Agent Skills–compatible host (Node 18+).

**Versions**
- **v2.1.0 (current)** adds post-click `capture` checkpoints and five deterministic checks: `LAY-DEADSPACE`, `LAY-SHIFT-ON-TOGGLE`, `LAY-LOCALE-WRAP`, `IA-BURIED-SIBLINGS` and `PERF-INTERACTION`. It also adds an audience-aware Zero-Context Novice pass (`CX-*`), Playwright-exact accessible names, `--clock` parity, `.audit-ignore.json` waivers and recalibrated severities. See `CHANGELOG.md`.
- **v2** is the evidence-catalog architecture, developed as `ui-ux-audit-fix` 0.1.0–0.2.0 and renamed here for 2.0.0. It includes the best of v1: target safety, the destructive-control blocklist, mobile CSS guardrails, story flows with read-back and a coverage matrix.
- **v1** is the original DOM-inspector / story-flow auditor, kept at tag `v1.0.0` (`git checkout v1.0.0`).

See `CHANGELOG.md` for what was harvested from v1.

## Layout
```
skills/ui-ux-auditor/     ← the packable skill (copy this folder)
  SKILL.md                   workflow + invariants (Phase 0–5)
  references/                phase rubrics, loaded one at a time
  scripts/                   preflight, probe-matrix, static-slop-scan, score-evidence, set-status, smoke-spec, visual-triage, gate-check
  assets/                    DESIGN.md template, state matrix, JSON schemas
  adapters/                  claude-code (hooks + subagents), antigravity, generic
test/                        unit + integration tests, fixture pages
docs/SOURCE.md               design origin and rationale
CHANGELOG.md / TODO.md       fixes vs the original design; roadmap
```

## Develop
```bash
npm run setup               # installs playwright, axe and @blazediff/core in the skill folder, plus Chromium
npm test                    # unit tests (no browser except the fixture server)
npm run test:integration    # real Chromium against test/fixtures/*.html
npm run test:all
```

## Install into a host
**Global install (Claude Code and Antigravity), from this repo:**
```bash
npm run install:global            # or: npm run install:global -- --dry-run
```
This command:
- Mirrors `skills/ui-ux-auditor/` into `~/.claude/skills/` and `~/.gemini/config/skills/`. Files deleted from the source are deleted from the copies.
- Copies both subagents into `~/.claude/agents/`.
- Runs `npm ci` only when a copy's `node_modules` is missing or its `package-lock.json` changed.

It installs real copies, never junctions: neither harness discovers linked skills on Windows. Re-run it after each release.

If you used the pre-rename `ui-ux-audit-fix` skill, delete `~/.claude/skills/ui-ux-audit-fix/` and `~/.gemini/config/skills/ui-ux-audit-fix/`, so the two copies do not compete for the same triggers.

**Per-project install:** see `skills/ui-ux-auditor/adapters/<host>/INSTALL.md`. Short version for Claude Code:
1. Copy `skills/ui-ux-auditor` → `<project>/.claude/skills/ui-ux-auditor`.
2. Run `npm install && npx playwright install chromium` inside it.
3. Optionally copy the agents and merge `settings.hooks.json`.

## Session model
`preflight.mjs <url>` starts an audit session (`.audit/session.json`, expires after 12h). Hooks and gates do nothing outside a session.

`preflight.mjs <url> --audience general-public|prosumer|technical-specialist` records who must understand the UI; it calibrates the `CX-*` comprehension findings. A new session archives the previous `artifacts/latest/`.

Intentional exceptions (e.g. a chart or map palette) go in `<project>/.audit-ignore.json` as `{ "waivers": [{ "id", "path" | "location", "reason" }] }`. They show up as `DEFERRED`, and P0 can never be waived.

`preflight.mjs --end` refuses to close while P0/P1 defects or required UI states are open. `--end --force` is for crash recovery.
