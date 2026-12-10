#!/usr/bin/env node
/**
 * Install the skill globally for Claude Code and Antigravity, plus the Claude Code subagents.
 *
 *   npm run install:global [-- --dry-run] [-- --home <dir>]
 *
 * - Mirrors skills/ui-ux-auditor/ (minus node_modules) into:
 *     ~/.claude/skills/ui-ux-auditor/          (Claude Code)
 *     ~/.gemini/config/skills/ui-ux-auditor/   (Antigravity)
 *   Files removed from the source are removed from the targets, so the copies never drift.
 * - Copies adapters/claude-code/agents/{ui-auditor,ui-verifier}.md into ~/.claude/agents/.
 * - Runs `npm ci` in a target only when its node_modules is missing or package-lock.json changed.
 * - Real copies, never links: neither harness discovers junction-linked skills on Windows.
 * --home overrides the home directory (used to test the script without touching the real one).
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(REPO, 'skills', 'ui-ux-auditor');
const AGENTS = ['ui-auditor.md', 'ui-verifier.md'];

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const homeIdx = args.indexOf('--home');
const HOME = homeIdx !== -1 ? path.resolve(args[homeIdx + 1]) : os.homedir();
const TARGETS = [
  { harness: 'Claude Code', dir: path.join(HOME, '.claude', 'skills', 'ui-ux-auditor') },
  { harness: 'Antigravity', dir: path.join(HOME, '.gemini', 'config', 'skills', 'ui-ux-auditor') },
];
const AGENTS_DIR = path.join(HOME, '.claude', 'agents');

const log = (msg) => console.log(`[install:global] ${msg}`);
const exists = (p) => fs.access(p).then(() => true, () => false);
const sha = async (file) => {
  const buf = await fs.readFile(file).catch(() => null);
  return buf ? createHash('sha256').update(buf).digest('hex') : null;
};

async function assertNotLink(dir) {
  const st = await fs.lstat(dir).catch(() => null);
  if (st?.isSymbolicLink()) {
    throw new Error(`${dir} is a symlink/junction. Remove the link (not its target) first; harnesses do not discover linked skills on Windows.`);
  }
}

async function syncSkill({ harness, dir }) {
  await assertNotLink(dir);
  const oldLock = await sha(path.join(dir, 'package-lock.json'));
  const newLock = await sha(path.join(SRC, 'package-lock.json'));
  if (dryRun) {
    log(`${harness}: would mirror ${SRC} -> ${dir}`);
  } else {
    await fs.mkdir(dir, { recursive: true });
    // Mirror: clear everything except node_modules, then copy the source tree (minus node_modules).
    for (const entry of await fs.readdir(dir)) {
      if (entry !== 'node_modules') await fs.rm(path.join(dir, entry), { recursive: true, force: true });
    }
    await fs.cp(SRC, dir, {
      recursive: true,
      filter: (src) => !path.relative(SRC, src).split(path.sep).includes('node_modules'),
    });
    log(`${harness}: mirrored -> ${dir}`);
  }

  const hasModules = await exists(path.join(dir, 'node_modules'));
  const reason = !hasModules ? 'node_modules missing' : oldLock !== newLock ? 'package-lock.json changed' : null;
  if (!reason) {
    log(`${harness}: dependencies up to date (npm ci skipped)`);
  } else if (dryRun) {
    log(`${harness}: would run npm ci (${reason})`);
  } else {
    log(`${harness}: npm ci (${reason})`);
    // One fixed command string (no interpolated input): npm is npm.cmd on Windows, which needs a shell.
    const r = spawnSync('npm ci --no-audit --no-fund --loglevel=error', { cwd: dir, stdio: 'inherit', shell: true });
    if (r.status !== 0) throw new Error(`npm ci failed in ${dir} (exit ${r.status})`);
  }

  if (!dryRun) {
    // Same resolution the skill's scripts use (createRequire from the skill folder).
    const check = spawnSync(process.execPath, ['-e',
      "const {chromium}=require('playwright');require('@axe-core/playwright');require('@blazediff/core');" +
      "console.log(require('fs').existsSync(chromium.executablePath())?'ok':'no-browser')"], { cwd: dir, encoding: 'utf8' });
    const out = (check.stdout || '').trim();
    if (check.status !== 0) throw new Error(`${harness}: playwright/axe/@blazediff/core do not resolve in ${dir}:\n${check.stderr}`);
    log(`${harness}: playwright + axe + @blazediff/core resolve${out === 'ok' ? ', Chromium present' : ' — run: npx playwright install chromium'}`);
  }
}

async function installAgents() {
  if (!dryRun) await fs.mkdir(AGENTS_DIR, { recursive: true });
  for (const a of AGENTS) {
    const from = path.join(SRC, 'adapters', 'claude-code', 'agents', a);
    const to = path.join(AGENTS_DIR, a);
    const same = (await sha(from)) === (await sha(to));
    if (same) { log(`agent ${a}: up to date`); continue; }
    if (dryRun) { log(`agent ${a}: would copy -> ${to}`); continue; }
    await fs.copyFile(from, to);
    log(`agent ${a}: installed -> ${to}`);
  }
}

async function main() {
  if (!(await exists(path.join(SRC, 'SKILL.md')))) throw new Error(`skill source not found: ${SRC}`);
  const { version } = JSON.parse(await fs.readFile(path.join(SRC, 'package.json'), 'utf8'));
  log(`ui-ux-auditor v${version}${dryRun ? ' (dry run)' : ''}, home ${HOME}`);
  for (const t of TARGETS) await syncSkill(t);
  await installAgents();
  log('done. In Antigravity run /skills reload; Claude Code picks up skills and agents automatically.');
}

main().catch((err) => { console.error(`[install:global] ERROR: ${err.message}`); process.exit(1); });
