# Any Agent Skills host (Codex, Cursor, Gemini CLI, OpenCode, …)

1. Copy `ui-ux-auditor/` into the host's skills directory (the folder holding `SKILL.md` files with `name` / `description` frontmatter). If the host has no skills support, point its rules/instructions file (`AGENTS.md`, `.cursor/rules`, `GEMINI.md`, …) at `ui-ux-auditor/SKILL.md`.
2. `cd <skill> && npm install && npx playwright install chromium` (Node 18+). Optional: `npx playwright install webkit` for `--mobile-engine webkit|both` (gracefully falls back to Chromium if missing). For Tier 3 real Android Chrome (AVD / USB phone / `scrcpy`), install Android SDK platform-tools (`adb`) and pass `--android` (`--serial <device-id>`) or `--cdp <url>` (handles `adb reverse` for `localhost` secure context and `adb forward localabstract:chrome_devtools_remote`). On Windows, Playwright WebKit catches WebKit CSS/layout bugs, but physical/cloud iOS Safari spot-checks are still required for native soft-keyboard inertia, rubber-band momentum, notch/Dynamic Island chrome, and Safari PWA/media quirks.
3. Add `.audit/` to `.gitignore`.

## Mapping the Claude Code pieces
| Claude Code piece | Generic equivalent |
| :--- | :--- |
| `PreToolUse` gate | If the host has pre-tool hooks, pipe its payload (`{"tool_input":{"file_path":…}}` or `{"tool_input":{"command":…}}`) into `gate-check.mjs --mode pre-edit` / `--mode pre-bash`. Exit 2 = block. |
| `PostToolUse` scan | Pipe `{"tool_input":{"file_path":…}}` into `static-slop-scan.mjs --from-hook`. |
| `Stop` gate | Run `gate-check.mjs --mode closure` before declaring done. |
| Read-only subagents | Run Phases 1 and 5 in a fresh session without write tools, using `adapters/claude-code/agents/*.md` as the prompts. |

Set `UI_AUDIT_ROOT=<project root>` if the host runs hooks from a directory other than the project root.
