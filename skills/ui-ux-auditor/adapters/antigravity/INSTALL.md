# Antigravity install

The skill core (`SKILL.md`, `references/`, `scripts/`, `assets/`) is platform-neutral: plain Markdown + Node 18 scripts, no hooks required. Antigravity reads the same `SKILL.md` frontmatter (`name`, `description`).

## 1. Place the skill (one level deep: `<skills-dir>/ui-ux-auditor/SKILL.md`)
| Scope | Path | Read by |
| :--- | :--- | :--- |
| Project (workspace) | `<workspace-root>/.agents/skills/ui-ux-auditor/` | CLI, App, IDE. The CLI and App also check `.agents/skills/` in parent folders up to the repo root; legacy `.agent/skills/` still works. |
| Global (all workspaces) | `~/.gemini/config/skills/ui-ux-auditor/` | CLI, App, IDE (shared). |

On Windows, `~` is `%USERPROFILE%` (e.g. `C:\Users\<you>\.gemini\config\skills\ui-ux-auditor\`). Copy the folder rather than linking it with a directory junction (`mklink /J`): the CLI's `/skills` menu has been reported to miss skills linked that way.

## 2. Install the script dependencies
```bash
cd <skills-dir>/ui-ux-auditor
npm install && npx playwright install chromium
```
Add `.audit/` to the target project's `.gitignore`.

## 3. Load it
- **Antigravity CLI:** if the CLI was already running, run `/skills reload` (or start a new conversation), then check `/skills` lists `ui-ux-auditor`.
- **App / IDE:** new conversations pick it up. In the IDE, confirm it under **Customizations** in the agent side panel.

The skill triggers on its description (generic, cramped, flat, inaccessible or "AI-generated" UIs; IA/hierarchy work; contrast/responsive defects; loading/empty/error states). You can also ask for it by name.

## Enforcement without hooks
This skill doesn't rely on Antigravity having PreToolUse/Stop hook equivalents, so its gates are followed **by instruction** (SKILL.md Hard Invariants). Two mechanical checks still work from the shell:
- Before reporting completion, run `node <skill>/scripts/gate-check.mjs --mode closure`. Pipe in an empty payload: `echo {} | node …` (bash) or `'{}' | node …` (PowerShell). Exit 2 means P0/P1 work is still open.
- `node <skill>/scripts/preflight.mjs --end` refuses to close the session while blockers remain.

## Read-only phases
Run Phase 1 (audit) and Phase 5 (verify) in a fresh conversation without editing files, using `adapters/claude-code/agents/ui-auditor.md` and `ui-verifier.md` as the prompt bodies.

Source: [Antigravity docs — Agent skills](https://antigravity.google/docs/skills).
