#!/usr/bin/env node
/**
 * Deterministic Lifecycle Gate (PreToolUse Edit/Write, PreToolUse Bash, Stop).
 * Inert unless an audit session is active (.audit/session.json, < 12h old).
 *
 * Usage (hook payload JSON on stdin):
 *   node scripts/gate-check.mjs --mode pre-edit
 *   node scripts/gate-check.mjs --mode pre-bash
 *   node scripts/gate-check.mjs --mode closure
 *
 * Exit 0 = allow. Exit 2 = block (stderr is fed back to the agent; exit 1 would fail open).
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { escapeHatch, readSession, readStdinJson, recordSourceEdit, toProjectRelative } from './lib/session.mjs';
import { closureProblems, loadDiagnosis } from './lib/diagnosis.mjs';

// Writable before diagnosis exists (Phase 0/1 artifacts + design memory).
const ALLOWED_PREFIXES = ['.audit/artifacts/', '.audit/state-matrix.json', 'DESIGN.md', 'PRODUCT.md', '.interface-design/'];
// Script-owned: never hand-edited while a session is active.
const PROTECTED = ['.audit/diagnosis.json', '.audit/session.json'];

function block(reason) {
  process.stderr.write(`[UI-AUDIT-GATE BLOCKED] ${reason}\nIf this session is stale or crashed, end it with: ${escapeHatch()}\n`);
  process.exit(2);
}

const isAllowed = (rel) => ALLOWED_PREFIXES.some((p) => rel === p || rel.startsWith(p));
const isProtected = (rel) => PROTECTED.includes(rel);

async function requireDiagnosis() {
  const res = await loadDiagnosis();
  if (!res.ok) block(`Diagnosis-before-Code gate: ${res.reason}`);
}

/** Classify a write target. Returns 'outside' | 'allowed' | 'protected' | 'source'. */
function classify(target) {
  const rel = toProjectRelative(target);
  if (rel === null) return 'outside';
  if (isProtected(rel)) return 'protected';
  if (isAllowed(rel)) return 'allowed';
  return 'source';
}

async function checkPreEdit(payload) {
  const ti = payload?.tool_input || {};
  const filePath = ti.file_path || ti.path || ti.notebook_path || '';
  if (!filePath) process.exit(0);
  const kind = classify(filePath);
  if (kind === 'outside' || kind === 'allowed') process.exit(0);
  if (kind === 'protected') block(`${toProjectRelative(filePath)} is owned by the audit scripts. Use score-evidence.mjs / set-status.mjs instead of editing it by hand.`);
  await requireDiagnosis();
  await recordSourceEdit();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Shell write detection (bash + PowerShell). Heuristic by design: it catches the common
// fallbacks agents use when Edit/Write is blocked. Interpreter one-liners (node -e, python -c)
// are out of scope.
// ---------------------------------------------------------------------------
const NULL_REDIRECTS = [/\d?>&\d/g, /&>\s*\/dev\/null/g, /\d?>{1,2}\s*\/dev\/null/g, /[*\d]?>{1,2}\s*\$null/gi, /\d?>{1,2}\s*nul\b/gi];
const unquote = (s) => s.replace(/^["']|["']$/g, '');
const TOKEN = String.raw`("[^"]+"|'[^']+'|[^\s;|&<>()]+)`;

/**
 * Drop heredoc bodies (bash `<<EOF`, `<<-'EOF'`) and PowerShell here-string bodies (`@'…'@`, `@"…"@`): their
 * content is data, so `a > b` inside them is not a redirect. The `cat > target <<EOF` line itself is kept.
 */
export function stripHeredocs(cmd) {
  const out = [];
  const pending = [];
  let psClose = null;
  for (const line of cmd.split(/\r?\n/)) {
    if (psClose) { if (line.trimStart().startsWith(psClose)) psClose = null; continue; }
    if (pending.length) { if (line.replace(/^\t+/, '').trim() === pending[0]) pending.shift(); continue; }
    out.push(line);
    for (const m of line.matchAll(/(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_][\w-]*)\1/g)) pending.push(m[2]);
    const ps = /@(['"])\s*$/.exec(line);
    if (ps) psClose = `${ps[1]}@`;
  }
  return out.join('\n');
}

/** Replace quoted strings with opaque placeholders (so `"a > b"` is not a redirect) and return a restorer for targets. */
function maskQuotes(cmd) {
  const saved = [];
  const masked = cmd.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (q) => { saved.push(q.slice(1, -1)); return `\u0000Q${saved.length - 1}\u0000`; });
  const restore = (s) => s.replace(/\u0000Q(\d+)\u0000/g, (_, i) => saved[Number(i)]);
  return { masked, restore };
}

export function extractWriteTargets(cmd) {
  const { masked, restore } = maskQuotes(stripHeredocs(cmd));
  let c = masked;
  for (const re of NULL_REDIRECTS) c = c.replace(re, ' ');
  // Ignore heredoc bodies' content markers but keep the redirect target that precedes them.
  const targets = [];
  let unknown = false;

  for (const m of c.matchAll(new RegExp(String.raw`(?:^|[^<>\d&=-])\d?>{1,2}\s*` + TOKEN, 'g'))) targets.push(unquote(m[1]));
  for (const m of c.matchAll(new RegExp(String.raw`\btee\b((?:\s+-[a-zA-Z-]+)*)\s+` + TOKEN, 'g'))) targets.push(unquote(m[2]));

  // sed -i / perl -i: target is the last argument of that segment.
  for (const seg of c.split(/&&|\|\||[;|\n]/)) {
    const s = seg.trim();
    if (/^(sudo\s+)?(sed|perl)\b.*\s-i\b|^(sudo\s+)?(sed|perl)\s+-[a-zA-Z]*i/.test(s)) {
      const toks = [...s.matchAll(new RegExp(TOKEN, 'g'))].map((m) => unquote(m[1]));
      const last = toks[toks.length - 1];
      if (last && !last.startsWith('-')) targets.push(last); else unknown = true;
    }
    // cp / mv / Copy-Item / Move-Item: destination is the last argument.
    if (/^(sudo\s+)?(cp|mv|install|Copy-Item|Move-Item|copy|move)\b/i.test(s)) {
      const toks = [...s.matchAll(new RegExp(TOKEN, 'g'))].map((m) => unquote(m[1])).filter((t) => !t.startsWith('-'));
      const dest = /-Destination\s+("[^"]+"|'[^']+'|\S+)/i.exec(s);
      if (dest) targets.push(unquote(dest[1]));
      else if (toks.length >= 3) targets.push(toks[toks.length - 1]);
      else unknown = true;
    }
    // PowerShell writers.
    const ps = /\b(Set-Content|Add-Content|Out-File|New-Item|Clear-Content|sc|ac)\b(.*)$/i.exec(s);
    if (ps && /^(Set-Content|Add-Content|Out-File|New-Item|Clear-Content)$/i.test(ps[1])) {
      const rest = ps[2];
      const named = /-(?:LiteralPath|FilePath|Path)\s+("[^"]+"|'[^']+'|[^\s;|]+)/i.exec(rest);
      const positional = /^\s+("[^"]+"|'[^']+'|[^\s;|-][^\s;|]*)/.exec(rest);
      if (named) targets.push(unquote(named[1]));
      else if (positional) targets.push(unquote(positional[1]));
      else unknown = true;
    }
  }
  return { targets: targets.map(restore), unknown };
}

async function checkPreBash(payload) {
  const cmd = payload?.tool_input?.command || '';
  if (!cmd) process.exit(0);
  const { targets, unknown } = extractWriteTargets(cmd);
  const kinds = targets.map((t) => [t, classify(t)]);
  const prot = kinds.find(([, k]) => k === 'protected');
  if (prot) block(`Shell write to ${prot[0]} is not allowed; it is owned by the audit scripts.`);
  const writesSource = unknown || kinds.some(([, k]) => k === 'source');
  if (!writesSource) process.exit(0);
  await requireDiagnosis();
  await recordSourceEdit();
  process.exit(0);
}

async function checkClosure(payload) {
  if (payload?.stop_hook_active === true) process.exit(0); // loop guard: allow clean escalation
  const problems = await closureProblems();
  if (problems.length) block(`Closure gate: ${problems.join(' ')}`);
  process.exit(0);
}

async function main() {
  const modeIdx = process.argv.indexOf('--mode');
  const mode = modeIdx !== -1 ? process.argv[modeIdx + 1] : null;
  if (!['pre-edit', 'pre-bash', 'closure'].includes(mode)) {
    console.error('Usage: node scripts/gate-check.mjs --mode <pre-edit|pre-bash|closure>');
    process.exit(1);
  }
  const payload = await readStdinJson();
  if (!(await readSession()).active) process.exit(0); // no active audit → gate is inert

  if (mode === 'pre-edit') await checkPreEdit(payload);
  else if (mode === 'pre-bash') await checkPreBash(payload);
  else await checkClosure(payload);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
