#!/usr/bin/env node
/**
 * Tier-A Static Anti-Slop Scanner (zero LLM, zero browser).
 *
 * Usage:
 *   node scripts/static-slop-scan.mjs <paths...> [--json .audit/artifacts/latest/static.json]
 *   node scripts/static-slop-scan.mjs --from-hook [--always]     (PostToolUse: hook payload on stdin)
 *
 * Hook mode is inert without an active audit session (unless --always), scans only the edited
 * file, and reports only findings that are NOT already in .audit/artifacts/baseline/static.json.
 * Exit 2 only on a *new* P0.
 *
 * SLOP-RAW-COLOR ignores black/white literals inside CSS mask declarations (mask, mask-image, -webkit-mask*, mask-border,
 * JSX maskImage/WebkitMaskImage, Tailwind [mask-image:…]): mask colours only carry alpha, so #000/#fff there are not palette.
 * Waivers: findings matching `.audit-ignore.json` (lib/waivers.mjs, never P0) stay in the report with `waived: "<reason>"`,
 * but do not count, do not set the exit code and are not reported by the hook; score-evidence.mjs turns them into DEFERRED.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PATHS, isSessionActive, projectRoot, readJson, readStdinJson } from './lib/session.mjs';
import { findWaiver, loadWaivers } from './lib/waivers.mjs';

const EXTENSIONS = new Set(['.tsx', '.jsx', '.ts', '.js', '.mjs', '.css', '.scss', '.vue', '.svelte', '.html', '.astro', '.mdx']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.svelte-kit', '.output', 'coverage', '.audit']);
const TOKEN_FILE_RE = /(tokens?|theme|variables|globals?|design|palette|colors?)\.(css|scss|ts|js|mjs)$/i;

export const RULES = [
  {
    id: 'SLOP-RAW-COLOR', severity: 'P1', weight: -2, skipTokenFiles: true,
    // `(?<![\w&#.$])` lets `color: #fff`, `'#fff'`, `bg-[#fff]` match while skipping `this.#field`,
    // `&#123;` entities and `a#b` selectors; `var(--x, #fff)` fallbacks are allowed.
    regex: /(?<!var\([^)]*)(?:(?<![\w&#.$-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])|\b(?:rgba?|hsla?)\(\s*\d)/g,
    // Defining a CSS custom property IS defining a token, wherever the file lives.
    preprocess: (s) => s.replace(/--[\w-]+\s*:[^;]*;?/g, ' ').replace(/["']--[\w-]+["']\s*:\s*(["'`])[^"'`]*\1/g, ' '),
    msg: 'Hardcoded color literal outside a token file; use semantic CSS variables from DESIGN.md.',
  },
  {
    id: 'SLOP-TRANSITION-ALL', severity: 'P1', weight: -2,
    regex: /(transition:\s*all\b|\btransition-all\b)/g,
    msg: 'Unbounded transition: all; animate explicit compositor properties (transform, opacity) only.',
  },
  {
    id: 'SLOP-LAYOUT-ANIM', severity: 'P1', weight: -2,
    regex: /transition(?:-property)?:[^;]*\b(width|height|top|left|margin|padding)\b/g,
    msg: 'Layout-thrashing animation property; animate transform/opacity instead.',
  },
  {
    id: 'SLOP-VIEWPORT-BUG', severity: 'P1', weight: -1,
    regex: /\b(h-screen|100vh|100vw)\b/g,
    // `max-width: calc(100vw - x)` caps never cause overflow; only sizing TO the viewport does.
    // `min(24rem, calc(100vw - 2rem))` is also a cap.
    preprocess: (s) => s.replace(/min\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g, ' ').replace(/max-w-\[[^\]]*\]/g, ' ').replace(/max-width\s*:[^;]*/gi, ' ').replace(/maxWidth\s*:\s*[^,}]*/g, ' '),
    msg: 'Use dvh units (h-dvh / 100dvh) and overflow-x: clip instead of 100vh/100vw.',
  },
  {
    id: 'SLOP-MOTION-PHYSICS', severity: 'P2', weight: -1,
    regex: /(scale\(0\)|\bscale-0\b|\bease-in\b(?!-out))/g,
    msg: 'Enter from scale(0.95) with a custom ease-out; avoid scale(0) and ease-in on UI interactions.',
  },
  {
    id: 'SLOP-GRADIENT-TEXT', severity: 'P2', weight: -1,
    regex: /(\bbg-clip-text\b|background-clip:\s*text)/g,
    msg: 'Gradient text cliché; use weight, scale, and luminance contrast for heading hierarchy.',
  },
  {
    id: 'SLOP-AI-LEXICON', severity: 'P2', weight: -2,
    regex: /\b(elevate|supercharge|unleash|seamless(?:ly)?|empower(?:ing)?|next-gen|game-chang(?:er|ing))\b/gi,
    msg: 'Banned AI marketing cliché; replace with concrete user verbs and domain nouns.',
  },
  {
    id: 'SLOP-SUPPRESSION', severity: 'P0', weight: -3,
    regex: /(eslint-disable|stylelint-disable|@ts-ignore)/g,
    msg: 'Linter/type suppression; fix the underlying token or contract violation instead.',
    scanComments: true,
  },
];

const PROGRAMMATIC_FOCUS_RE = /tab[iI]ndex\s*=\s*(\{\s*-1\s*\}|["']-1["'])/;
const OUTLINE_RE =/(outline:\s*(none|0)\b|\boutline-none\b)/;
const FOCUS_REPLACEMENT_RE = /focus/i; // :focus-visible, focus-visible:ring-*, focus:ring-*, :focus-within …

/**
 * Strip URLs first (so `https://x/#fff` and `//` inside URLs never leak), then block comments
 * (stateful across lines), then line comments.
 * @returns {{code:string, comment:string, inBlock:boolean}}
 */
export function stripLine(line, inBlock) {
  let s = line.replace(/url\([^)]*\)/gi, 'url()').replace(/https?:\/\/\S+/gi, '');
  let code = '';
  let comment = '';
  let i = 0;
  while (i < s.length) {
    if (inBlock) {
      const end = s.indexOf('*/', i);
      if (end === -1) { comment += s.slice(i); i = s.length; break; }
      comment += s.slice(i, end);
      i = end + 2;
      inBlock = false;
    } else {
      const start = s.indexOf('/*', i);
      const lineC = s.indexOf('//', i);
      if (lineC !== -1 && (start === -1 || lineC < start)) {
        code += s.slice(i, lineC);
        comment += s.slice(lineC + 2);
        i = s.length;
        break;
      }
      if (start === -1) { code += s.slice(i); break; }
      code += s.slice(i, start);
      i = start + 2;
      inBlock = true;
    }
  }
  // HTML comments on a single line
  code = code.replace(/<!--.*?-->/g, (m) => { comment += m; return ''; });
  return { code, comment, inBlock };
}

/** Hex-shaped tokens that are not colors: CSS id selectors (`#cafe {`) and JS/TS private fields (`#def = 1`). */
function isHexFalsePositive(text, index, match) {
  if (!match.startsWith('#')) return false;
  const before = text.slice(0, index);
  const after = text.slice(index + match.length);
  if (/^[^;:{}()'"`]*\{/.test(after)) return true; // CSS selector: a `{` follows before any declaration punctuation
  if (/(^|[{;])\s*((static|readonly|private|public|protected|declare|async|get|set)\s+)*$/.test(before) && /^\s*[=;(!?:]/.test(after)) return true; // private member
  return false;
}

// ---------------------------------------------------------------------------
// Mask declarations: black/white there is an alpha channel, not a palette colour.
// ---------------------------------------------------------------------------
const MASK_DECL_RE = /(?<![\w$-])(['"]?)(?:-webkit-|Webkit|webkit|Moz)?[mM]ask(?:-image|Image|-border(?:-source)?|BorderSource)?\1\s*:\s*/g;
const MASK_BW_RE = /#(?:000(?:0|000(?:[0-9a-f]{2})?)?|fff(?:f|fff(?:[0-9a-f]{2})?)?)(?![0-9a-f])|\brgba?\(\s*(?:0\s*[, ]\s*0\s*[, ]\s*0|255\s*[, ]\s*255\s*[, ]\s*255)\s*(?:[,/]\s*[\d.]+%?\s*)?\)/gi;

/**
 * Character spans of mask declaration values on one code line. `state` carries an unterminated declaration across
 * lines: { mode: 'css', depth } ends at `;`, `}` or `]` outside parentheses; { mode: 'js', quote } ends at the
 * closing quote of a quoted (JSX/style-object) value.
 * @returns {{ spans: Array<[number, number]>, state: object|null }}
 */
export function maskSpans(code, state = null) {
  const spans = [];
  let i = 0;
  const scan = (start, st) => {
    let depth = st.depth || 0;
    for (let j = start; j < code.length; j++) {
      const c = code[j];
      if (st.mode === 'js') { if (c === st.quote && code[j - 1] !== '\\') return { end: j, state: null }; continue; }
      if (c === '(') depth++;
      else if (c === ')') depth = Math.max(0, depth - 1);
      else if (depth === 0 && (c === ';' || c === '}' || c === ']')) return { end: j, state: null };
    }
    return { end: code.length, state: { ...st, depth } };
  };
  if (state) {
    const r = scan(0, state);
    spans.push([0, r.end]);
    if (r.state) return { spans, state: r.state };
    i = r.end;
  }
  MASK_DECL_RE.lastIndex = i;
  for (let m; (m = MASK_DECL_RE.exec(code));) {
    const valueStart = m.index + m[0].length;
    const q = code[valueStart];
    const st = q === '"' || q === "'" || q === '`' ? { mode: 'js', quote: q } : { mode: 'css', depth: 0 };
    const r = scan(st.mode === 'js' ? valueStart + 1 : valueStart, st);
    spans.push([valueStart, r.end]);
    if (r.state) return { spans, state: r.state };
    MASK_DECL_RE.lastIndex = Math.max(r.end, valueStart + 1);
  }
  return { spans, state: null };
}

/** Blank out (same length) black/white literals inside the given spans. */
export function exemptMaskColors(code, spans) {
  if (!spans.length) return code;
  let out = code;
  for (const [a, b] of spans) {
    const part = out.slice(a, b).replace(MASK_BW_RE, (m) => ' '.repeat(m.length));
    out = out.slice(0, a) + part + out.slice(b);
  }
  return out;
}

export function scanContent(content, relFile) {
  const findings = [];
  const lines = content.split(/\r?\n/);
  const isTokenFile = TOKEN_FILE_RE.test(path.basename(relFile));
  const codeLines = [];
  let inBlock = false;
  let maskState = null;
  for (const line of lines) {
    const r = stripLine(line, inBlock);
    inBlock = r.inBlock;
    const m = maskSpans(r.code, maskState);
    maskState = m.state;
    r.colorCode = exemptMaskColors(r.code, m.spans);
    codeLines.push(r);
  }

  codeLines.forEach(({ code, comment, colorCode }, idx) => {
    const push = (rule) => findings.push({
      id: rule.id, severity: rule.severity, weight: rule.weight,
      file: relFile, line: idx + 1, location: `${relFile}:${idx + 1}`,
      text: lines[idx].trim().slice(0, 200), detail: rule.msg,
    });

    if (OUTLINE_RE.test(code)) {
      const windowText = codeLines.slice(Math.max(0, idx - 3), Math.min(lines.length, idx + 4)).map((l) => l.code).join(' ');
      const nearText = codeLines.slice(Math.max(0, idx - 2), Math.min(lines.length, idx + 3)).map((l) => l.code).join(' ');
      // tabIndex={-1} elements are programmatic focus targets (headings/regions focused by script),
      // not keyboard-reachable controls; suppressing their outline is the standard pattern.
      if (!FOCUS_REPLACEMENT_RE.test(windowText) && !PROGRAMMATIC_FOCUS_RE.test(nearText)) {
        push({ id: 'SLOP-OUTLINE-TRAP', severity: 'P0', weight: -3, msg: 'outline: none without a :focus-visible replacement within ±3 lines.' });
      }
    }
    for (const rule of RULES) {
      if (rule.skipTokenFiles && isTokenFile) continue;
      let target = rule.scanComments ? `${code} ${comment}` : rule.id === 'SLOP-RAW-COLOR' ? colorCode : code;
      if (rule.preprocess) target = rule.preprocess(target);
      rule.regex.lastIndex = 0;
      let hit = false;
      for (const m of target.matchAll(rule.regex)) {
        if (rule.id === 'SLOP-RAW-COLOR' && isHexFalsePositive(target, m.index, m[0])) continue;
        hit = true;
        break;
      }
      if (hit) push(rule);
      rule.regex.lastIndex = 0;
    }
  });
  return findings;
}

async function collectFiles(targets) {
  const files = [];
  for (const t of targets) {
    const stat = await fs.stat(t).catch(() => null);
    if (!stat) continue;
    if (stat.isFile()) {
      if (EXTENSIONS.has(path.extname(t))) files.push(t);
    } else if (stat.isDirectory()) {
      for (const e of await fs.readdir(t, { withFileTypes: true })) {
        if (SKIP_DIRS.has(e.name)) continue;
        files.push(...(await collectFiles([path.join(t, e.name)])));
      }
    }
  }
  return files;
}

const relPath = (f) => path.relative(projectRoot(), path.resolve(f)).replaceAll('\\', '/');
export const baselineKey = (f) => `${f.id}|${f.file}|${f.text}`;

async function runHook(always) {
  const payload = await readStdinJson();
  if (!always && !(await isSessionActive())) process.exit(0);
  const ti = payload?.tool_input || {};
  const file = ti.file_path || ti.path || ti.notebook_path;
  if (!file || !EXTENSIONS.has(path.extname(file))) process.exit(0);
  const content = await fs.readFile(file, 'utf-8').catch(() => null);
  if (content === null) process.exit(0);

  const baseline = await readJson(path.join(PATHS.baseline, 'static.json'));
  const known = new Set((baseline?.findings || []).map(baselineKey));
  const { waivers } = await loadWaivers();
  const fresh = scanContent(content, relPath(file)).filter((f) => !known.has(baselineKey(f)) && !findWaiver(waivers, f));
  if (!fresh.length) process.exit(0);

  const lines = fresh.slice(0, 8).map((f) => ` - [${f.severity}] ${f.location} (${f.id}): ${f.detail}`);
  const msg = `[static-slop-scan] ${fresh.length} new issue(s) in ${relPath(file)}:\n${lines.join('\n')}`;
  if (fresh.some((f) => f.severity === 'P0')) {
    process.stderr.write(msg + '\n');
    process.exit(2);
  }
  // Non-blocking feedback (Claude Code reads additionalContext; other hosts ignore stdout JSON).
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: msg } }) + '\n');
  process.exit(0);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--from-hook')) return runHook(args.includes('--always'));

  const jsonIdx = args.indexOf('--json');
  const jsonOut = jsonIdx !== -1 ? args[jsonIdx + 1] : null;
  const targets = args.filter((a, i) => !a.startsWith('--') && !(jsonIdx !== -1 && i === jsonIdx + 1));
  if (!targets.length) {
    console.error('Usage: node scripts/static-slop-scan.mjs <paths...> [--json <out.json>] | --from-hook [--always]');
    process.exit(1);
  }

  const files = await collectFiles(targets);
  const findings = [];
  for (const file of files) findings.push(...scanContent(await fs.readFile(file, 'utf-8'), relPath(file)));

  // Context-scoped SLOP-SUPPRESSION: suppressions that predate the audit (no baseline yet = this IS the
  // baseline scan, or already in baseline/static.json) are legacy debt → P2. Ones added since the baseline
  // stay P0, as they always are in --from-hook mode, so an agent cannot silence a linter to pass a gate.
  const baseline = await readJson(path.join(PATHS.baseline, 'static.json'));
  const known = baseline ? new Set((baseline.findings || []).map(baselineKey)) : null;
  for (const f of findings) {
    if (f.id !== 'SLOP-SUPPRESSION') continue;
    if (!known || known.has(baselineKey(f))) {
      f.severity = 'P2';
      f.weight = -1;
      f.detail = `Pre-existing suppression (legacy debt); fix when touching this code. ${f.detail}`;
    }
  }

  // Waivers (.audit-ignore.json): marked, kept for transparency, excluded from counts and the exit code.
  const { waivers, invalid } = await loadWaivers();
  for (const f of findings) {
    const w = findWaiver(waivers, f);
    if (w) f.waived = w.reason;
  }
  const active = findings.filter((f) => !f.waived);
  const counts = { P0: 0, P1: 0, P2: 0 };
  for (const f of active) counts[f.severity] = (counts[f.severity] || 0) + 1;
  const waivedCount = findings.length - active.length;
  const output = { scannedFiles: files.length, totalFindings: active.length, counts, ...(waivedCount ? { waived: waivedCount } : {}),
    ...(invalid.length ? { invalidWaivers: invalid } : {}), findings };
  if (jsonOut) {
    await fs.mkdir(path.dirname(jsonOut), { recursive: true });
    await fs.writeFile(jsonOut, JSON.stringify(output, null, 2));
    // Compact stdout when the full report is on disk.
    console.log(JSON.stringify({ staticFile: jsonOut, scannedFiles: files.length, counts, ...(waivedCount ? { waived: waivedCount } : {}),
      ...(invalid.length ? { invalidWaivers: invalid } : {}), sample: active.slice(0, 5).map((f) => `${f.id} ${f.location}`) }, null, 2));
  } else {
    console.log(JSON.stringify(output, null, 2));
  }
  process.exit(active.some((f) => f.severity === 'P0') ? 2 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
