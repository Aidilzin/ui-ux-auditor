# Claude Code install

1. **Skill:** copy `ui-ux-auditor/` to `<project>/.claude/skills/ui-ux-auditor/` (project) or `~/.claude/skills/ui-ux-auditor/` (user).
2. **Dependencies:** `cd <skill> && npm install && npx playwright install chromium`. Optional Tier 1 WebKit mobile engine: `npx playwright install webkit` (needed only for `--mobile-engine webkit|both`; degrades gracefully to Chromium if missing). For Tier 3 real Android Chrome (AVD, USB phone, or `scrcpy`), install Android SDK platform-tools (`adb`), open Chrome on the device, and pass `--android` (`--serial <device-id>`) or `--cdp <url>` (sets up `adb reverse` for `localhost` secure context and `adb forward localabstract:chrome_devtools_remote` automatically). On Windows, Playwright WebKit still requires physical/cloud iOS Safari spot-checks for native keyboard scroll inertia, rubber-band momentum, notch/Dynamic Island chrome, and Safari PWA/media quirks.
3. **Subagents (recommended):** copy `adapters/claude-code/agents/ui-auditor.md` and `ui-verifier.md` to `<project>/.claude/agents/` (or `~/.claude/agents/`). Both are read-only (`disallowedTools: Write, Edit, MultiEdit, NotebookEdit`).
4. **Hooks (optional, mechanical gates):** merge `adapters/claude-code/settings.hooks.json` into `<project>/.claude/settings.json`. For a user-level install, replace `$CLAUDE_PROJECT_DIR/.claude/skills` with the absolute path to `~/.claude/skills`.
5. Add `.audit/` to `.gitignore`.

### Session rooted above the project (monorepos, a parent workspace folder)
Hooks and `.claude/agents/` load only from the folder Claude Code was **started** in, so `$CLAUDE_PROJECT_DIR` is that folder, not the audited app. In that case:
- Put the hooks in `<session-root>/.claude/settings.local.json`.
- Use absolute script paths.
- Point the scripts at the app with `UI_AUDIT_ROOT` (it takes precedence over `CLAUDE_PROJECT_DIR` and the cwd):

```json
{ "type": "command", "command": "UI_AUDIT_ROOT=/abs/path/to/app node \"/abs/path/to/app/.claude/skills/ui-ux-auditor/scripts/gate-check.mjs\" --mode pre-edit" }
```

Remove those hooks when the audit ends, or every tool call in the parent folder spawns Node. Subagent files added mid-session may take a while to appear in the agent list. If `ui-auditor` is not available yet, run its instructions on a general-purpose agent and keep it read-only by instruction.

### Smoke specs
Phase 5 writes a Playwright spec. Put it in the `testDir` of `playwright.config.*`, or in `e2e/` / `.audit/`. Never put it in a `tests/` folder that Vitest/Jest picks up.

## What the hooks do
| Hook | Script | Behavior |
| :--- | :--- | :--- |
| PreToolUse `Edit\|Write\|…` | `gate-check.mjs --mode pre-edit` | Blocks source edits (exit 2) until `.audit/diagnosis.json` validates; always blocks hand-edits of `diagnosis.json` / `session.json`. |
| PreToolUse `Bash\|PowerShell` | `gate-check.mjs --mode pre-bash` | Same gate for shell writes (`>`, `tee`, `sed -i`, `cp/mv`, `Set-Content`, `Out-File`…). Null redirects are ignored. |
| PostToolUse `Edit\|Write` | `static-slop-scan.mjs --from-hook` | Scans only the edited file and reports only findings that are new since the session baseline. Exit 2 on a new P0; otherwise feedback via `additionalContext`. |
| Stop | `gate-check.mjs --mode closure` | Once source edits have started, blocks stopping while P0/P1 defects or required states are open. Honors `stop_hook_active`. |

**Every hook is inert unless an audit session is active** (`preflight.mjs <url>` starts one; it expires after 12h). Normal coding in the same repo is never blocked. Escape hatch for a crashed session: `node <skill>/scripts/preflight.mjs --end --force`.
