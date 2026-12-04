# `ui-ux-auditor` — Universal Agent Skill (`agentskills.io`)

A standalone, vendor-neutral Agent Skill for evidence-backed, multi-device UI/UX, responsive layout, interactive user-flow, and WCAG 2.2 AA accessibility audits. Built cleanly from first principles to conform to the [agentskills.io](https://agentskills.io) standard so it works identically across **Antigravity CLI (`agy`)**, **Claude Code**, **Codex**, **Cursor**, and any `agentskills.io`-compatible coding agent.

## Repository Layout

```text
ui-ux-auditor/
├── README.md                               # Human docs, install/symlink commands, usage examples
├── .gitignore                              # Ignores node_modules/, .audit-artifacts/
├── package.json                            # Repo-root Playwright + axe-core runtime deps
├── scripts/
│   └── link-global.sh                      # Safe multi-agent symlink installer
└── skills/
    └── ui-ux-auditor/
        ├── SKILL.md                        # < 250 lines, standard agentskills.io frontmatter only
        ├── references/
        │   ├── browser-safety.md           # LOCAL vs NON-LOCAL consent, read-back, anti-injection
        │   ├── story-flow-protocol.md      # Equivalence-class discovery & 3-6 story flow planner
        │   └── audit-rubric.md             # Visual craft, mobile guardrails, a11y, P0-P3 report
        └── scripts/
            ├── in-page-checks.js           # Pure, dependency-free browser JS auditor (CSP-safe)
            └── dom-inspector.mjs           # Standalone Node/Playwright multi-device CLI runner
```

## Prerequisites

- **Node.js 18+** (Node 22 LTS recommended)
- **Playwright + `axe-core`** (installed at repo root via `npm install`, or available in the target project / global `node_modules`)
- Fallback drivers if Playwright is unavailable: global `playwright-cli` or any connected Browser MCP / browser extension evaluating `skills/ui-ux-auditor/scripts/in-page-checks.js`

```bash
npm install
npx playwright install chromium
# Optional: install WebKit for Safari CSS verification (--engine webkit)
npx playwright install webkit
```

## Install / Symlink Globally

Use the included idempotent helper to symlink `skills/ui-ux-auditor` into `~/.agents/skills`, `~/.gemini/config/skills` (Antigravity CLI + App), and `~/.claude/skills` (Claude Code):

```bash
bash scripts/link-global.sh
bash scripts/link-global.sh --check
```

To remove the global symlinks later:

```bash
bash scripts/link-global.sh --uninstall
```

Manual symlink for other `agentskills.io`-compatible agents (e.g., Cursor or Codex):

```bash
ln -s "$(pwd)/skills/ui-ux-auditor" /path/to/your-agent/skills/ui-ux-auditor
```

## CLI Usage (`dom-inspector.mjs`)

`dom-inspector.mjs` resolves `playwright` and `axe-core` through `fs.realpathSync()` so it works even when invoked via a global symlink from inside another repository.

```bash
# Show all CLI flags
node skills/ui-ux-auditor/scripts/dom-inspector.mjs --help

# Phase 1: Fast interactive inventory & equivalence classes
node skills/ui-ux-auditor/scripts/dom-inspector.mjs \
  --url http://localhost:5173 \
  --mode inventory

# Phase 2–3: Full 6-viewport audit (incl. 667x375 mobile landscape) + axe-core + JPEGs
node skills/ui-ux-auditor/scripts/dom-inspector.mjs \
  --url http://localhost:5173 \
  --mode audit \
  --out .audit-artifacts/latest

# Optional: Run a story-flow JSON across viewports with read-back verification
node skills/ui-ux-auditor/scripts/dom-inspector.mjs \
  --url http://localhost:5173 \
  --mode audit \
  --flow flow.json

# Optional: Run a WebKit pass to catch Safari CSS quirks
node skills/ui-ux-auditor/scripts/dom-inspector.mjs \
  --url http://localhost:5173 \
  --engine webkit
```

## Example: Auditing `~/projects/flood-monitor`

1. Start the local dev server in `~/projects/flood-monitor`:
   ```bash
   cd ~/projects/flood-monitor
   npm run dev
   ```
2. In Antigravity CLI (`agy`), Claude Code, Codex, or Cursor opened in `~/projects/flood-monitor`, invoke the skill:
   > `/ui-ux-auditor Audit http://localhost:5173 across mobile, landscape, tablet, and desktop. Test both Light/Dark themes and English/BM language toggles, map/drawer interactions, and produce .audit-artifacts/<timestamp>/REPORT.md (audit-only).`

3. Review `.audit-artifacts/<timestamp>/REPORT.md` and the saved compressed JPEGs in `.audit-artifacts/<timestamp>/screenshots/`. The skill stays strictly **audit-only** until you explicitly ask it to apply fixes.

## License

MIT
