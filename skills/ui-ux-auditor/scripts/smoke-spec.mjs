#!/usr/bin/env node
/**
 * Story-flow smoke specs: validate → run (read-back verified) → coverage matrix → runner-safe Playwright spec.
 *
 * Usage (from the target project root):
 *   node scripts/smoke-spec.mjs                 Validate .audit/stories.json against the probe inventory + safety rules
 *   node scripts/smoke-spec.mjs --run           ...and execute the stories with the skill's Playwright (LOCAL targets,
 *                                               or NON-LOCAL with --allow-non-local recorded by preflight).
 *                                               Writes .audit/artifacts/latest/stories-run.json; read-back failures
 *                                               become FLOW-READBACK (P1) in score-evidence.mjs.
 *   node scripts/smoke-spec.mjs --emit          ...and write a Playwright spec where only Playwright collects it.
 *   Options: --stories <file>  --inventory <file>  --out <spec path>  --clock <iso>
 *            --mobile-engine <chromium|webkit|both>  --android  --cdp <url>  --serial <device-id>
 *
 * Clock: real time by default; `--clock <iso>` freezes Date in --run and in the emitted spec (same flag as probe-matrix.mjs).
 * --run also measures, per story (all report-only evidence for score-evidence.mjs):
 *   - `capture` checkpoints → .audit/artifacts/latest/checkpoints/<story>-<name>.png (+ -panel.png) with
 *     TYP-CLIP / LAY-COLLIDE / IA-BURIED-SIBLINGS run on the OPEN state;
 *   - LAY-SHIFT-ON-TOGGLE (a toggle inside an open panel moves the panel ≥ 16px or makes it collide with chrome);
 *   - LAY-LOCALE-WRAP (after <html lang> changes, or a step tagged "locale": true, a 1-row bar wraps or strands a divider);
 *   - PERF-INTERACTION (worst UI-triggered Long Animation Frame per story: > 300ms P1, 150–300ms P2).
 *
 * Stories format and step vocabulary: references/06-story-flows.md.
 * Coverage (X/Y unique interactive patterns) is report-only; it never blocks preflight --end.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { PATHS, SKILL_DIR, auditPath, exists, projectRoot, readJson, readSession } from './lib/session.mjs';
import { classifyTarget, redactUrl } from './lib/target.mjs';
import { DESTRUCTIVE_HREF_SRC, DESTRUCTIVE_NAME_SRC, EXCLUDED_LABEL, TOGGLE_ROLES, destructiveReason } from './lib/safety.mjs';
import { applyClock, clockLabel, parseClock } from './lib/clock.mjs';
import * as PC from './lib/page-checks.mjs';
import { redactText } from './lib/target.mjs';
import {
  DEFAULT_FAULT_CHECKS, DEVICE_PROFILES, OVERLAY_SELECTOR, WEBKIT_SKIPPED,
  applyFaultNetwork, applyFaultRoutes, contextOptions, dynamicChromePass, loadFaultManifest,
  parseFaultFlag, parseMobileFlags, profileFor, resolveMobileOptions, softKeyboardPass,
  swipePlan, tapOrClick, touchHold, touchSwipe, webkitInstallHint, webkitStatus,
} from './lib/mobile-runtime.mjs';
import { formatBridgeError, openDeviceBridge } from './lib/android-bridge.mjs';
import { detectVolatileBadgeName } from './probe-matrix.mjs';

const { CHECKPOINT_CHECKS, pageMode, panelShift, perfSeverity, runPageChecks } = PC;
const FAULT_CHECKS = Array.isArray(PC.FAULT_CHECKS) ? PC.FAULT_CHECKS : [...DEFAULT_FAULT_CHECKS];

export const ACTIONS = ['goto', 'click', 'fill', 'press', 'toggle', 'open', 'dismiss', 'tap', 'longPress', 'mouseHold', 'swipe', 'expect', 'expectUrl', 'back', 'ariaSnapshot', 'capture'];
const INTERACTIVE = ['click', 'fill', 'press', 'toggle', 'open', 'dismiss', 'tap', 'longPress', 'mouseHold', 'swipe'];
const SWIPE_DIRECTIONS = ['left', 'right', 'up', 'down'];
const CAPTURE_NAME = /^[A-Za-z0-9_-]{1,60}$/;
const TARGET_KEYS = ['role', 'label', 'text', 'testId', 'placeholder', 'css'];
const TOGGLE_ATTRS = ['aria-pressed', 'aria-checked', 'aria-expanded', 'aria-selected'];
const VIEWPORTS = {
  desktop: contextOptions(DEVICE_PROFILES.desktop),
  mobile: contextOptions(DEVICE_PROFILES.mobile),
};
export const SPEC_NAMES = { playwright: 'ui-audit.smoke.spec.ts', standalone: 'ui-audit.smoke.pw.ts', config: 'playwright.config.mjs' };

const normalizeSwipe = (raw) => (typeof raw === 'string'
  ? { direction: raw, target: null, distance: undefined, steps: undefined }
  : (raw && typeof raw === 'object' ? { direction: raw.direction, target: raw.target || null, distance: raw.distance, steps: raw.steps } : null));

const actionOf = (step) => ACTIONS.filter((a) => Object.hasOwn(step, a));
const targetOf = (step) => {
  const a = actionOf(step)[0];
  if (['click', 'fill', 'toggle', 'open', 'tap', 'longPress', 'mouseHold', 'expect', 'ariaSnapshot'].includes(a)) return step[a];
  if (a === 'swipe') return normalizeSwipe(step.swipe)?.target || null;
  if (a === 'press' || a === 'dismiss') return typeof step.target === 'object' ? step.target : typeof step[a] === 'object' ? step[a] : null;
  return null;
};
const describeTarget = (t) => (t ? (t.role ? `${t.role} "${t.name ?? ''}"` : Object.entries(t).filter(([k]) => k !== 'exact' && k !== 'within').map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ')) +
  (t.within ? ` within ${describeTarget(t.within)}` : '') : '(page)');
const isTarget = (t) => !!t && typeof t === 'object' && TARGET_KEYS.some((k) => k in t) && (t.within === undefined || isTarget(t.within));
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const targetName = (t) => t?.name ?? t?.label ?? t?.text ?? t?.placeholder ?? '';

/** Static validation. Returns { errors, warnings }. Destructive targets are errors (never run, never emitted). */
export function validateStories(doc, inventory) {
  const errors = [], warnings = [];
  const stories = Array.isArray(doc?.stories) ? doc.stories : null;
  if (!stories) return { errors: ['stories.json must be { "stories": [ ... ] }'], warnings };
  if (stories.length < 3 || stories.length > 6) warnings.push(`${stories.length} stories (aim for 3–6 covering every unique pattern)`);
  const ids = new Set();
  for (const [si, s] of stories.entries()) {
    const sid = s.id || `#${si + 1}`;
    if (!s.id) errors.push(`story ${sid}: missing "id"`);
    else if (ids.has(s.id)) errors.push(`story ${sid}: duplicate id`);
    ids.add(s.id);
    if (s.viewport && !VIEWPORTS[s.viewport]) errors.push(`story ${sid}: viewport must be desktop or mobile`);
    if (!Array.isArray(s.steps) || !s.steps.length) { errors.push(`story ${sid}: needs a non-empty "steps" array`); continue; }
    const captures = new Set();
    for (const [i, step] of s.steps.entries()) {
      const where = `story ${sid} step ${i + 1}`;
      const acts = actionOf(step);
      if (acts.length !== 1) { errors.push(`${where}: exactly one action of ${ACTIONS.join('|')} (found ${acts.join(',') || 'none'})`); continue; }
      const a = acts[0];
      const t = targetOf(step);
      if (['click', 'fill', 'toggle', 'open', 'tap', 'longPress', 'mouseHold', 'expect', 'ariaSnapshot'].includes(a)) {
        if (!t || typeof t !== 'object' || !TARGET_KEYS.some((k) => k in t)) { errors.push(`${where}: ${a} needs a target with one of ${TARGET_KEYS.join('|')}`); continue; }
      }
      if ((a === 'longPress' || a === 'mouseHold') && step.durationMs !== undefined && (typeof step.durationMs !== 'number' || !Number.isFinite(step.durationMs) || step.durationMs <= 0)) {
        errors.push(`${where}: ${a} "durationMs" must be a positive number`);
      }
      if (a === 'mouseHold') {
        if (step.expectAbsent !== undefined && !isTarget(step.expectAbsent)) errors.push(`${where}: mouseHold "expectAbsent" must be a target with one of ${TARGET_KEYS.join('|')}`);
        if (step.assertClosed !== undefined && !isTarget(step.assertClosed)) errors.push(`${where}: mouseHold "assertClosed" must be a target with one of ${TARGET_KEYS.join('|')}`);
      }
      if (a === 'swipe') {
        const sw = normalizeSwipe(step.swipe);
        if (!sw || !SWIPE_DIRECTIONS.includes(sw.direction)) {
          errors.push(`${where}: swipe needs a direction string (${SWIPE_DIRECTIONS.join('|')}) or { direction, target?, distance?, steps? }`);
          continue;
        }
        if (sw.target !== null && !isTarget(sw.target)) {
          errors.push(`${where}: swipe.target must be a target with one of ${TARGET_KEYS.join('|')}`);
          continue;
        }
        if (sw.distance !== undefined && (typeof sw.distance !== 'number' || !Number.isFinite(sw.distance) || sw.distance <= 0)) {
          errors.push(`${where}: swipe.distance must be a positive number`);
        }
        if (sw.steps !== undefined && (typeof sw.steps !== 'number' || !Number.isInteger(sw.steps) || sw.steps <= 0)) {
          errors.push(`${where}: swipe.steps must be a positive integer`);
        }
      }
      for (const [k, v] of [['target', t], ['dialog', step.dialog], ['panel', step.panel]]) {
        if (v && typeof v === 'object' && v.within !== undefined && !isTarget(v.within)) errors.push(`${where}: ${k}.within must be a target with one of ${TARGET_KEYS.join('|')}`);
      }
      if (step.locale !== undefined && typeof step.locale !== 'boolean') errors.push(`${where}: "locale" must be true or false`);
      if (step.toggleClose !== undefined && typeof step.toggleClose !== 'boolean') errors.push(`${where}: "toggleClose" must be true or false`);
      if (step.keyboard !== undefined && typeof step.keyboard !== 'boolean') errors.push(`${where}: "keyboard" must be true or false`);
      if (step.dynamicChrome !== undefined && typeof step.dynamicChrome !== 'boolean') errors.push(`${where}: "dynamicChrome" must be true or false`);
      if (a === 'capture') {
        if (typeof step.capture !== 'string' || !CAPTURE_NAME.test(step.capture)) errors.push(`${where}: capture needs a name of 1–60 letters, digits, "-" or "_"`);
        else if (captures.has(step.capture)) errors.push(`${where}: duplicate capture name "${step.capture}" in story ${sid}`);
        else captures.add(step.capture);
        if (step.panel !== undefined && !isTarget(step.panel)) errors.push(`${where}: capture "panel" must be a target with one of ${TARGET_KEYS.join('|')}`);
      }
      if (a === 'fill' && typeof step.value !== 'string') errors.push(`${where}: fill needs a string "value" (read back after filling)`);
      if (a === 'toggle' && step.attr && !TOGGLE_ATTRS.includes(step.attr)) errors.push(`${where}: toggle attr must be one of ${TOGGLE_ATTRS.join('|')}`);
      if (a === 'expect' && !['visible', 'value', 'attr', 'count', 'focused', 'text'].some((k) => k in step)) errors.push(`${where}: expect needs visible|value|attr|count|focused|text`);
      if (a === 'goto' && typeof step.goto !== 'string') errors.push(`${where}: goto needs a path or URL string`);
      if (t && ['click', 'fill', 'toggle', 'open', 'tap', 'longPress', 'mouseHold', 'swipe', 'press', 'dismiss'].includes(a)) {
        const reason = destructiveReason({ name: targetName(t), role: t.role, pressed: a === 'toggle' ? 'toggle' : null });
        const inv = matchMembers(t, inventory);
        const invExcluded = inv.find((m) => m.cls.excluded);
        if (reason || invExcluded) errors.push(`${where}: ${describeTarget(t)} is ${EXCLUDED_LABEL} (${reason || invExcluded.cls.excluded})`);
        else if (inventory && !inv.length && a !== 'press' && !t.css && !t.testId) warnings.push(`${where}: ${describeTarget(t)} not in the probe inventory (fine if it only appears after an interaction)`);
      }
      if (t && t.exact === true) {
        const vol = detectVolatileBadgeName(targetName(t));
        if (vol.volatile) warnings.push(`${where}: ${describeTarget(t)} uses exact: true on a volatile badge name (${vol.suggestion})`);
      }
      const amb = t && !t.within && !t.css && !t.testId ? ambiguityHint(t, inventory) : null;
      if (amb) warnings.push(`${where}: ${describeTarget(t)} is ambiguous (${amb.count} controls share this accessible name under Playwright's substring match); use the inventory locator ${JSON.stringify(amb.locator)}`);
    }
  }
  return { errors, warnings };
}

/**
 * Inventory says a target's name is shared (getByRole/getByText would hit several controls) and the target does not
 * already carry the disambiguation the inventory computed (exact and/or within). Returns { count, locator } or null.
 */
export function ambiguityHint(t, inventory) {
  const name = norm(targetName(t));
  if (!name) return null;
  for (const hit of matchMembers(t, inventory)) {
    const m = hit.member;
    if (!(m.ambiguous > 1) || norm(m.name) !== name || !m.locator) continue;
    if (t.role && !m.locator.within && !m.locator.unresolved && t.exact) continue; // already exact, which is enough
    return { count: m.ambiguous, locator: m.locator };
  }
  return null;
}

/** Inventory members a target refers to (role + accessible name, or label/text/placeholder = name). */
export function matchMembers(t, inventory) {
  if (!t || !inventory?.viewports) return [];
  const name = norm(targetName(t));
  if (!name) return [];
  const out = [];
  for (const [vp, inv] of Object.entries(inventory.viewports)) {
    for (const cls of inv.classes || []) {
      if (t.role && cls.role !== t.role) continue;
      for (const m of cls.members || []) {
        const mn = norm(m.name);
        if (mn && (t.exact ? mn === name : mn === name || mn.includes(name))) out.push({ vp, cls, member: m });
      }
    }
  }
  return out;
}

/**
 * X/Y unique interactive patterns exercised (excluded classes reported separately). Report-only.
 * A row's status comes from the steps that touched it: FAIL only if one of THOSE steps failed.
 */
export function computeCoverage(doc, inventory, runResults = null) {
  const rowsByKey = new Map();
  const keyOf = (cls) => `${cls.signature}|${cls.excluded ? 'X' : ''}`;
  for (const [vp, inv] of Object.entries(inventory?.viewports || {})) {
    for (const cls of inv.classes || []) {
      const k = keyOf(cls);
      const row = rowsByKey.get(k) || { signature: cls.signature, role: cls.role, viewports: [], statesAvailable: new Set(), statesTested: new Set(),
        stories: new Set(), stepStatuses: [], excluded: cls.excluded || null, example: cls.representatives?.[0]?.name || '' };
      row.viewports.push(vp);
      Object.keys(cls.states || {}).forEach((st) => row.statesAvailable.add(st));
      rowsByKey.set(k, row);
    }
  }
  const stepStatus = new Map();
  for (const st of runResults?.stories || []) for (const step of st.steps || []) stepStatus.set(`${st.id}#${step.n}`, step.status);
  for (const story of doc?.stories || []) {
    (story.steps || []).forEach((step, i) => {
      const seen = new Set();
      for (const hit of matchMembers(targetOf(step), inventory)) {
        const row = rowsByKey.get(keyOf(hit.cls));
        if (!row) continue;
        row.statesTested.add(hit.member.state);
        row.stories.add(story.id);
        if (!seen.has(row)) { seen.add(row); row.stepStatuses.push(stepStatus.get(`${story.id}#${i + 1}`) || 'NOT RUN'); }
      }
    });
  }
  const rows = [...rowsByKey.values()].map((r) => {
    const st = r.stepStatuses;
    const status = r.excluded ? EXCLUDED_LABEL : !r.stories.size ? 'NOT COVERED'
      : st.includes('FAIL') ? 'FAIL' : st.length && st.every((x) => x === 'PASS') ? 'PASS' : 'COVERED';
    return { signature: r.signature, role: r.role, example: r.example, viewports: r.viewports, statesAvailable: [...r.statesAvailable],
      statesTested: [...r.statesTested], stories: [...r.stories], status, ...(r.excluded ? { excluded: r.excluded } : {}) };
  });
  const eligible = rows.filter((r) => !r.excluded);
  return { covered: eligible.filter((r) => r.stories.length).length, total: eligible.length, excluded: rows.length - eligible.length, rows };
}

export function coverageMarkdown(cov) {
  const lines = ['## Coverage Matrix', '', `Unique interactive patterns exercised: **${cov.covered} / ${cov.total}** (${cov.excluded} excluded for safety)`, '',
    '| Pattern / Equivalence Class | Example | States available | States tested | Story Flow | Status |', '| :--- | :--- | :--- | :--- | :--- | :--- |'];
  const order = { FAIL: 0, 'NOT COVERED': 1, COVERED: 2, PASS: 3 };
  for (const r of [...cov.rows].sort((a, b) => (order[a.status] ?? 4) - (order[b.status] ?? 4)).slice(0, 60)) {
    lines.push(`| \`${r.signature}\` | ${r.example.replace(/\|/g, '/').slice(0, 30)} | ${r.statesAvailable.join(', ')} | ${r.statesTested.join(', ') || '—'} | ${r.stories.join(', ') || '—'} | ${r.status} |`);
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Runner detection + safe spec location
// ---------------------------------------------------------------------------
export async function detectRunners(root) {
  const pkg = (await readJson(path.join(root, 'package.json'))) || {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const files = await fs.readdir(root).catch(() => []);
  const pwConfig = files.find((f) => /^playwright\.config\.(ts|js|mjs|cjs|mts|cts)$/.test(f));
  let testDir = null, customTestMatch = false;
  if (pwConfig) {
    const src = await fs.readFile(path.join(root, pwConfig), 'utf8');
    testDir = src.match(/testDir\s*:\s*['"`]([^'"`]+)['"`]/)?.[1] ?? '.';
    customTestMatch = /testMatch\s*:/.test(src);
  }
  const viteCfg = files.find((f) => /^vite\.config\.(ts|js|mjs|cjs|mts)$/.test(f));
  const hasVitest = !!deps.vitest || files.some((f) => /^vitest\.(config|workspace)\./.test(f)) ||
    (viteCfg ? /\btest\s*:/.test(await fs.readFile(path.join(root, viteCfg), 'utf8')) : false);
  const hasJest = !!deps.jest || !!pkg.jest || files.some((f) => /^jest\.config\./.test(f));
  return { pwConfig: pwConfig || null, testDir, customTestMatch, hasVitest, hasJest, hasPlaywrightTest: !!deps['@playwright/test'] };
}

export function specLocation(root, runners) {
  if (runners.pwConfig) {
    return { spec: path.join(root, runners.testDir, SPEC_NAMES.playwright), config: null,
      command: `npx playwright test ${path.posix.join(runners.testDir.replaceAll('\\', '/'), SPEC_NAMES.playwright)}` };
  }
  // No Playwright config: a *.pw.ts name that neither Vitest's nor Jest's default patterns (*.spec/*.test) match,
  // plus a dedicated config whose testMatch is exactly that name.
  return { spec: path.join(root, 'e2e', SPEC_NAMES.standalone), config: path.join(root, 'e2e', SPEC_NAMES.config),
    command: `npx playwright test -c e2e/${SPEC_NAMES.config}` };
}

const binExists = async (root, name) => (await exists(path.join(root, 'node_modules', '.bin', name))) || (await exists(path.join(root, 'node_modules', '.bin', `${name}.cmd`)));

/** Ask Vitest/Jest whether they would collect the spec. Only if the binary is installed locally: never downloads, never hangs. */
export async function runnerCheck(root, runners, specPath, { timeoutMs = 30000 } = {}) {
  const base = path.basename(specPath);
  const out = {};
  for (const [tool, args, present] of [['vitest', ['list', '--filesOnly'], runners.hasVitest], ['jest', ['--listTests'], runners.hasJest]]) {
    if (!present) continue;
    if (!(await binExists(root, tool))) { out[tool] = `SKIPPED (${tool} binary not in node_modules/.bin; run npm install, then re-run --emit)`; continue; }
    const r = spawnSync(['npx', '--no-install', tool, ...args].join(' '), { cwd: root, shell: true, encoding: 'utf8', timeout: timeoutMs, env: { ...process.env, CI: '1' } });
    const text = `${r.stdout || ''}\n${r.stderr || ''}`;
    if (r.error || r.signal) out[tool] = `INCONCLUSIVE (${r.error?.code || r.signal})`;
    else if (text.includes(base)) out[tool] = `FAIL (${tool} collects ${base}; add it to ${tool === 'vitest' ? 'test.exclude' : 'testPathIgnorePatterns'})`;
    else if (r.status !== 0) out[tool] = `INCONCLUSIVE (${tool} exited ${r.status})`;
    else out[tool] = `PASS (${tool} does not collect ${base})`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Spec generation
// ---------------------------------------------------------------------------
const q = (v) => JSON.stringify(v);
function locatorCode(t, base = 'page') {
  const b = t.within ? locatorCode(t.within, base) : base;
  const opts = (extra) => (extra ? `, ${extra}` : '');
  if (t.role) return `${b}.getByRole(${q(t.role)}${t.name !== undefined ? `, { name: ${q(t.name)}${t.exact ? ', exact: true' : ''} }` : ''})`;
  if (t.label) return `${b}.getByLabel(${q(t.label)}${opts(t.exact ? '{ exact: true }' : '')})`;
  if (t.placeholder) return `${b}.getByPlaceholder(${q(t.placeholder)})`;
  if (t.testId) return `${b}.getByTestId(${q(t.testId)})`;
  if (t.text) return `${b}.getByText(${q(t.text)}${opts(t.exact ? '{ exact: true }' : '')})`;
  return `${b}.locator(${q(t.css)})`;
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

export function stepCode(step, n, { touch = false } = {}) {
  const a = actionOf(step)[0];
  const L = targetOf(step) ? locatorCode(targetOf(step)) : null;
  const tapMethod = touch ? 'tap' : 'click';
  switch (a) {
    case 'goto': return [`await page.goto(new URL(${q(step.goto)}, BASE_URL).href);`];
    case 'click': return [`await (await safe(${L})).click();`];
    case 'tap': return [`await (await safe(${L})).${tapMethod}();`];
    case 'longPress': {
      const ms = Number.isFinite(step.durationMs) && step.durationMs > 0 ? step.durationMs : 600;
      return [`await touchHold(page, await safe(${L}), ${ms});`];
    }
    case 'mouseHold': {
      const ms = Number.isFinite(step.durationMs) && step.durationMs > 0 ? step.durationMs : 600;
      const lines = [
        `const mhTarget${n} = await safe(${L});`,
        `await mhTarget${n}.scrollIntoViewIfNeeded();`,
        `const mhBox${n} = await mhTarget${n}.boundingBox();`,
        `if (!mhBox${n}) throw new Error('mouseHold target has no bounding box (hidden or detached)');`,
        `await page.mouse.move(mhBox${n}.x + mhBox${n}.width / 2, mhBox${n}.y + mhBox${n}.height / 2);`,
        `await page.mouse.down();`,
        `await page.waitForTimeout(${ms});`,
        `await page.mouse.up();`,
      ];
      for (const absent of [step.expectAbsent, step.assertClosed].filter(Boolean)) {
        lines.push(`await expect(${locatorCode(absent)}).toBeHidden();`);
      }
      return lines;
    }
    case 'swipe': {
      const sw = normalizeSwipe(step.swipe);
      const parts = [];
      if (sw.target) parts.push(`locator: await safe(${locatorCode(sw.target)})`);
      parts.push(`direction: ${q(sw.direction)}`);
      if (sw.distance !== undefined) parts.push(`distance: ${Number(sw.distance)}`);
      if (sw.steps !== undefined) parts.push(`steps: ${Number(sw.steps)}`);
      return [`await touchSwipe(page, { ${parts.join(', ')} });`];
    }
    case 'fill': return [`await (await safe(${L})).fill(${q(step.value)});`, `await expect(${L}).toHaveValue(${q(step.value)}); // read-back`];
    case 'press': return [step.target ? `await (await safe(${locatorCode(step.target)})).press(${q(step.press)});` : `await page.keyboard.press(${q(step.press)});`];
    case 'toggle': {
      const attr = step.attr || 'aria-pressed';
      return [`const before${n} = await ${L}.getAttribute(${q(attr)});`, `await (await safe(${L}, true)).click();`,
        `await expect(${L}).toHaveAttribute(${q(attr)}, before${n} === 'true' ? 'false' : 'true'); // read-back`];
    }
    case 'open': {
      const D = locatorCode(step.dialog || { role: 'dialog' });
      return [`const trigger = ${L};`, `await (await safe(trigger)).click();`, `await expect(${D}).toBeVisible(); // read-back`,
        `await expect.poll(() => ${D}.evaluate((d) => d.contains(document.activeElement))).toBe(true); // focus moved into the dialog`];
    }
    case 'dismiss': {
      const D = locatorCode(step.dialog || { role: 'dialog' });
      const act = step.dismiss === 'trigger'
        ? 'await (await safe(trigger)).click();'
        : typeof step.dismiss === 'object'
          ? `await (await safe(${locatorCode(step.dismiss)})).click();`
          : `await page.keyboard.press(${q(step.dismiss === true ? 'Escape' : step.dismiss || 'Escape')});`;
      return [act, `await expect(${D}).toBeHidden(); // read-back`,
        `await expect(trigger, 'the open trigger was unmounted, so focus cannot return to it').toBeAttached({ timeout: 1000 }); // trigger still mounted`,
        `await expect(trigger).toBeFocused(); // focus returned to the trigger`];
    }
    case 'expect': {
      if ('visible' in step) return [`await expect(${L}).${step.visible ? 'toBeVisible' : 'toBeHidden'}();`];
      if ('value' in step) return [`await expect(${L}).toHaveValue(${q(step.value)});`];
      if ('attr' in step) return Object.entries(step.attr).map(([k, v]) => `await expect(${L}).toHaveAttribute(${q(k)}, ${q(String(v))});`);
      if ('count' in step) return [`await expect(${L}).toHaveCount(${Number(step.count)});`];
      if ('focused' in step) return [`await expect(${L})${step.focused ? '' : '.not'}.toBeFocused();`];
      return [`await expect(${L}).toContainText(${q(step.text)});`];
    }
    case 'expectUrl': return [`await expect(page).toHaveURL(/${escapeRe(step.expectUrl)}/);`];
    case 'back': return [`await page.goBack();`];
    case 'ariaSnapshot': return [`await expect(${L}).toMatchAriaSnapshot(${q(step.snapshot || '')});`];
    case 'capture': return [`// checkpoint ${q(step.capture)}: captured and layout-checked by smoke-spec.mjs --run (checkpoints/), not asserted here`];
    default: return [`// unsupported step ${q(step)}`];
  }
}

export function specSource(doc, { baseUrl, coverage, excluded, clock = null }) {
  const head = [
    '// Generated by ui-ux-auditor scripts/smoke-spec.mjs from .audit/stories.json. Regenerate instead of hand-editing.',
    `// Coverage: ${coverage.covered}/${coverage.total} unique interactive patterns (${coverage.excluded} excluded for safety).`,
    ...excluded.slice(0, 20).map((e) => `// ${EXCLUDED_LABEL}: ${e}`),
    "import { test, expect } from '@playwright/test';",
    '',
    `const BASE_URL = process.env.UI_AUDIT_BASE_URL ?? ${q(baseUrl)};`,
    '',
    '// Safety guard (SKILL.md Target Safety #2): refuse to act on a destructive/account-altering control,',
    '// whatever locator reached it. Same rule as smoke-spec.mjs --run: action verbs/hrefs, never styling; toggles exempt.',
    `const DESTRUCTIVE_NAME = new RegExp(${q(DESTRUCTIVE_NAME_SRC)}, 'i');`,
    `const DESTRUCTIVE_HREF = new RegExp(${q(DESTRUCTIVE_HREF_SRC)}, 'i');`,
    `const TOGGLE_ROLES = ${JSON.stringify(TOGGLE_ROLES)};`,
    'async function safe(locator, isToggle = false) {',
    "  const i = await locator.evaluate((el) => ({ name: (el.getAttribute('aria-label') || el.textContent || el.value || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim(),",
    "    href: el.getAttribute('href') || '', role: el.getAttribute('role') || '', pressed: el.getAttribute('aria-pressed') }));",
    '  if (isToggle || TOGGLE_ROLES.includes(i.role) || (i.pressed !== null && i.pressed !== \'\')) return locator;',
    `  if (DESTRUCTIVE_NAME.test(i.name) || DESTRUCTIVE_HREF.test(i.href)) throw new Error(\`${EXCLUDED_LABEL}: "\${i.name}"\`);`,
    '  return locator;',
    '}',
    '',
  ];
  const usesTouchHelpers = (doc.stories || []).some((s) => (s.steps || []).some((st) => 'longPress' in st || 'swipe' in st));
  if (usesTouchHelpers) {
    head.push(
      '// Touch gesture helpers (same implementation as smoke-spec.mjs --run).',
      swipePlan.toString(),
      touchHold.toString(),
      touchSwipe.toString(),
      '',
    );
  }
  const body = [];
  for (const vp of Object.keys(VIEWPORTS)) {
    const stories = (doc.stories || []).filter((s) => (s.viewport || 'desktop') === vp);
    if (!stories.length) continue;
    const isTouchVp = !!VIEWPORTS[vp].hasTouch;
    const baseUse = { viewport: VIEWPORTS[vp].viewport, isMobile: VIEWPORTS[vp].isMobile, hasTouch: VIEWPORTS[vp].hasTouch };
    const extraUse = {};
    if (VIEWPORTS[vp].deviceScaleFactor) extraUse.deviceScaleFactor = VIEWPORTS[vp].deviceScaleFactor;
    if (VIEWPORTS[vp].userAgent) extraUse.userAgent = VIEWPORTS[vp].userAgent;
    body.push(`test.describe(${q(`ui-audit smoke (${vp})`)}, () => {`, `  test.use(${JSON.stringify(baseUse)});`);
    if (Object.keys(extraUse).length) body.push(`  test.use(${JSON.stringify(extraUse)});`);
    if (clock) body.push(`  test.beforeEach(async ({ page }) => { await page.clock.setFixedTime(new Date(${q(clock)})); }); // --clock parity with probe-matrix/--run`);
    for (const s of stories) {
      body.push('', `  test(${q(`${s.id}: ${s.title || ''}`.trim())}, async ({ page }) => {`);
      const usesTrigger = s.steps.some((st) => 'open' in st);
      if (usesTrigger) body.push('    let trigger;');
      let opened = false;
      if (!('goto' in (s.steps[0] || {}))) body.push(`    await page.goto(new URL('/', BASE_URL).href); // same start as smoke-spec --run`);
      s.steps.forEach((st, i) => {
        if ('open' in st) opened = true;
        stepCode(st, i + 1, { touch: isTouchVp })
          .filter((line) => opened || !/\/\/ (focus returned|trigger still mounted)/.test(line))
          .forEach((line) => body.push(`    ${line.replace(/^const trigger = /, usesTrigger ? 'trigger = ' : 'const trigger = ')}`));
      });
      body.push('  });');
    }
    body.push('});', '');
  }
  return [...head, ...body].join('\n');
}

// ---------------------------------------------------------------------------
// In-session runner (skill's own `playwright`; no @playwright/test needed)
// ---------------------------------------------------------------------------
class ReadbackError extends Error {}
async function poll(fn, { timeout = 3000, interval = 100 } = {}) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try { last = await fn(); if (last === true) return true; } catch (e) { last = e.message; }
    if (Date.now() > end) return last;
    await new Promise((r) => setTimeout(r, interval));
  }
}
function locate(page, t) {
  const b = t.within ? locate(page, t.within) : page;
  if (t.role) return b.getByRole(t.role, t.name !== undefined ? { name: t.name, exact: !!t.exact } : {});
  if (t.label) return b.getByLabel(t.label, { exact: !!t.exact });
  if (t.placeholder) return b.getByPlaceholder(t.placeholder);
  if (t.testId) return b.getByTestId(t.testId);
  if (t.text) return b.getByText(t.text, { exact: !!t.exact });
  return b.locator(t.css);
}
/** Runtime guard: whatever the story says, never act on a destructive control (covers css/testId targets). */
async function assertSafe(loc, action) {
  const info = await loc.evaluate((el) => ({
    name: (el.getAttribute('aria-label') || el.textContent || el.value || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim(),
    href: el.getAttribute('href') || '', role: el.getAttribute('role') || '', pressed: el.getAttribute('aria-pressed'),
  }), undefined, { timeout: 5000 });
  const reason = destructiveReason({ ...info, pressed: action === 'toggle' ? 'toggle' : info.pressed });
  if (reason) throw Object.assign(new Error(`${EXCLUDED_LABEL}: "${info.name}" (${reason})`), { safety: true });
}
const must = (ok, msg) => { if (ok !== true) throw new ReadbackError(`${msg}${typeof ok === 'string' ? ` (${ok.split('\n')[0].slice(0, 120)})` : ''}`); };
const Q = { timeout: 1000 }; // per-call timeout inside polls: a vanished element must not stall a poll for 30s

/** LoAF observer installed before any page script (Chrome 123+). window.__auditLoaf = null when unsupported. */
const LOAF_INIT = `(() => {
  try {
    if (!PerformanceObserver.supportedEntryTypes || !PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) { window.__auditLoaf = null; return; }
    window.__auditLoaf = [];
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        window.__auditLoaf.push({ startTime: e.startTime, duration: e.duration, firstUIEventTimestamp: e.firstUIEventTimestamp || 0,
          scripts: (e.scripts || []).map((s) => ({ duration: s.duration, sourceURL: s.sourceURL || '', fn: s.sourceFunctionName || '', invoker: s.invoker || '', invokerType: s.invokerType || '' })) });
      }
      if (window.__auditLoaf.length > 400) window.__auditLoaf.splice(0, 200);
    }).observe({ type: 'long-animation-frame', buffered: true });
  } catch { window.__auditLoaf = null; }
})();`;

/** Worst UI-triggered long animation frame that ended at/after t0. Waits 2 rAF + 200ms for LoAF delivery. */
async function collectLoaf(page, t0) {
  return page.evaluate(async (since) => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise((r) => setTimeout(r, 200));
    const all = window.__auditLoaf;
    if (all === null || all === undefined) return { unsupported: true };
    let worst = null;
    for (const e of all) {
      if (!(e.firstUIEventTimestamp > 0) || e.startTime + e.duration < since) continue;
      if (!worst || e.duration > worst.duration) worst = e;
    }
    return { worst };
  }, t0, { timeout: 5000 }).catch(() => ({ worst: null }));
}
function culpritOf(entry) {
  const s = [...(entry.scripts || [])].sort((a, b) => b.duration - a.duration)[0];
  if (!s) return '(layout/paint — no script attribution)';
  const src = s.sourceURL ? s.sourceURL.split(/[?#]/)[0] : '(inline)';
  return redactText(`${src}${s.fn ? `:${s.fn}` : ''}${s.invoker ? ` (${s.invoker})` : s.invokerType ? ` (${s.invokerType})` : ''}`).slice(0, 160);
}

const TOGGLEISH = (el) => ['switch', 'checkbox', 'radio', 'menuitemcheckbox', 'menuitemradio'].includes(el.getAttribute('role')) || el.hasAttribute('aria-pressed') ||
  (el.tagName === 'INPUT' && /^(checkbox|radio)$/i.test(el.type)) || (el.tagName === 'LABEL' && !!el.control && /^(checkbox|radio)$/i.test(el.control.type));

/** LAY-SHIFT-ON-TOGGLE, part 1: tag the open container of a toggle and measure it. */
async function shiftBefore(page, L, action) {
  try {
    const toggle = action === 'toggle' || (await L.evaluate(TOGGLEISH, undefined, Q));
    if (!toggle) return null;
    await L.evaluate((el) => el.setAttribute('data-audit-target', '1'), undefined, Q);
    const panel = await pageMode(page, 'panel-tag');
    if (!panel) return null;
    const before = await pageMode(page, 'panel-measure');
    return before ? { panel, before } : null;
  } catch { return null; }
}
/** LAY-SHIFT-ON-TOGGLE, part 2: settle, re-measure, record a jump ≥ 16px or a new collision with fixed chrome. */
async function shiftAfter(page, probe, ctx, n) {
  if (!probe) return;
  try {
    await pageMode(page, 'settle');
    const after = await pageMode(page, 'panel-measure');
    if (!after) return; // panel closed or re-rendered: nothing comparable
    const shift = Math.round(panelShift(probe.before.box, after.box));
    const fresh = after.collisions.filter((c) => !probe.before.collisions.includes(c));
    if (shift >= 16 || fresh.length) {
      ctx.checks.push({ id: 'LAY-SHIFT-ON-TOGGLE', severity: 'P2', selector: probe.panel, step: n,
        detail: `Toggling inside ${probe.panel} ${shift >= 16 ? `moved the panel ${shift}px` : ''}${shift >= 16 && fresh.length ? ' and ' : ''}${fresh.length ? `made it collide with ${fresh.slice(0, 2).join(', ')}` : ''} (story ${ctx.storyId} step ${n})` });
    }
  } catch { /* measurement is best-effort; never fails the story */ }
}
/** LAY-LOCALE-WRAP: compare bar rows before/after a step that changed <html lang> (or is tagged "locale": true). */
function localeWrap(before, after, ctx, n, tagged) {
  if (!before || !after || (before.lang === after.lang && !tagged)) return;
  for (const b of before.bars) {
    if (b.rows !== 1) continue;
    const a = after.bars.find((x) => x.key === b.key) || after.bars.find((x) => x.selector === b.selector);
    if (!a) continue;
    const wrapped = a.rows > 1;
    const stranded = a.stranded > b.stranded;
    if (!wrapped && !stranded) continue;
    ctx.checks.push({ id: 'LAY-LOCALE-WRAP', severity: 'P2', selector: b.selector, step: n,
      detail: `After the locale switch${after.lang !== before.lang ? ` (lang "${before.lang}" → "${after.lang}")` : ''}, ${b.selector} ${wrapped ? `wrapped from 1 row to ${a.rows}` : ''}${wrapped && stranded ? ' and ' : ''}${stranded ? 'left a divider stranded at a row edge' : ''} (story ${ctx.storyId} step ${n})` });
  }
}

async function withMobilePassCdp(page, ctx, fn) {
  let cdp = null;
  if (ctx.engine === 'android-cdp') {
    cdp = await page.context().newCDPSession(page).catch(() => null);
  }
  try {
    const vpCtx = await page.evaluate(() => ({ width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) })).catch(() => ({ width: ctx.touch ? 390 : 1440, height: ctx.touch ? 844 : 900 }));
    return await fn(vpCtx, cdp);
  } finally {
    if (cdp) await cdp.detach().catch(() => {});
  }
}

async function runStep(page, step, ctx, n) {
  const a = actionOf(step)[0];
  const t = targetOf(step);
  const L = t ? locate(page, t) : null;
  const T = { timeout: 5000 };
  switch (a) {
    case 'goto': await page.goto(new URL(step.goto, ctx.baseUrl).href, { waitUntil: 'load', timeout: 30000 }); await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {}); return;
    case 'click': {
      await assertSafe(L, a);
      const probe = await shiftBefore(page, L, a);
      await tapOrClick(L, T, ctx.touch);
      await shiftAfter(page, probe, ctx, n);
      return;
    }
    case 'tap': {
      await assertSafe(L, a);
      const probe = await shiftBefore(page, L, a);
      await tapOrClick(L, T, ctx.touch);
      await shiftAfter(page, probe, ctx, n);
      return;
    }
    case 'longPress': {
      await assertSafe(L, a);
      await touchHold(page, L, step.durationMs ?? 600);
      return;
    }
    case 'mouseHold': {
      await assertSafe(L, a);
      await L.scrollIntoViewIfNeeded(T);
      const box = await L.boundingBox(T);
      if (!box) throw new Error('mouseHold target has no bounding box (hidden or detached)');
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.waitForTimeout(Number.isFinite(step.durationMs) && step.durationMs > 0 ? step.durationMs : 600);
      await page.mouse.up();
      for (const [key, target] of [['expectAbsent', step.expectAbsent], ['assertClosed', step.assertClosed]]) {
        if (!target) continue;
        const A = locate(page, target);
        must(await poll(async () => !(await A.isVisible().catch(() => false))), `expected ${key} ${describeTarget(target)} to be hidden/absent after mouseHold`);
      }
      return;
    }
    case 'swipe': {
      const sw = normalizeSwipe(step.swipe);
      if (L) await assertSafe(L, a);
      await touchSwipe(page, { locator: L, direction: sw.direction, distance: sw.distance, steps: sw.steps });
      return;
    }
    case 'fill': {
      await assertSafe(L, a);
      await L.fill(step.value, T);
      must(await poll(async () => (await L.inputValue(Q)) === step.value), `value did not read back as ${JSON.stringify(step.value)} (got ${JSON.stringify(await L.inputValue(Q).catch(() => null))})`);
      if (ctx.touch === true && step.keyboard !== false) {
        const inOverlay = await L.evaluate((el, sel) => !!el.closest(sel), OVERLAY_SELECTOR, Q).catch(() => false);
        if (inOverlay) {
          const kbd = await withMobilePassCdp(page, ctx, (vpCtx, cdp) =>
            softKeyboardPass(page, vpCtx, runPageChecks, { cdp, engine: ctx.engine, maxInputs: 1, checkOverlayCollapse: true }));
          for (const d of kbd.defects) ctx.checks.push({ ...d, step: n });
        }
      }
      return;
    }
    case 'press': if (step.target) { const P = locate(page, step.target); await assertSafe(P, a); await P.press(step.press, T); } else await page.keyboard.press(step.press); return;
    case 'toggle': {
      const attr = step.attr || 'aria-pressed';
      await assertSafe(L, a);
      const before = await L.getAttribute(attr, T);
      const want = before === 'true' ? 'false' : 'true';
      const probe = await shiftBefore(page, L, a);
      await tapOrClick(L, T, ctx.touch);
      await shiftAfter(page, probe, ctx, n);
      must(await poll(async () => (await L.getAttribute(attr, Q)) === want), `${attr} stayed ${JSON.stringify(before)} after click (expected ${want}): silent no-op`); return;
    }
    case 'open': {
      await assertSafe(L, a);
      await tapOrClick(L, T, ctx.touch);
      ctx.trigger = L;
      ctx.triggerDesc = describeTarget(t);
      const D = locate(page, step.dialog || { role: 'dialog' });
      must(await poll(() => D.isVisible()), `${describeTarget(step.dialog || { role: 'dialog' })} did not become visible`);
      must(await poll(() => D.evaluate((d) => d.contains(document.activeElement), undefined, Q)), 'focus did not move into the dialog');
      // IA-TOGGLE-CLOSE: verify clicking an active panel/tab trigger while its panel is open closes it.
      if (step.toggleClose !== false) {
        const triggerAlive = (await L.count().catch(() => 0)) === 1 && (await L.isVisible().catch(() => false));
        const attrs = triggerAlive
          ? await L.evaluate((el) => ({
            expanded: el.getAttribute('aria-expanded'),
            pressed: el.getAttribute('aria-pressed'),
            role: el.getAttribute('role') || '',
            selected: el.getAttribute('aria-selected'),
          }), undefined, Q).catch(() => null)
          : null;
        const shouldProbe = step.toggleClose === true || (attrs && (attrs.expanded === 'true' || attrs.pressed === 'true' || (attrs.role === 'tab' && attrs.selected === 'true')));
        if (shouldProbe && triggerAlive) {
          await tapOrClick(L, T, ctx.touch);
          const closed = await poll(async () => !(await D.isVisible().catch(() => false)) || (await L.getAttribute('aria-expanded', Q).catch(() => null)) === 'false', { timeout: 800, interval: 80 });
          if (closed === true) {
            await tapOrClick(L, T, ctx.touch);
            await poll(() => D.isVisible(), { timeout: 1500, interval: 80 });
          } else {
            ctx.checks.push({
              id: 'IA-TOGGLE-CLOSE', domain: 'IA', severity: 'P2', selector: describeTarget(t), step: n,
              detail: `Re-clicking active trigger ${describeTarget(t)} did not close ${describeTarget(step.dialog || { role: 'dialog' })} (story ${ctx.storyId} step ${n})`,
            });
          }
        }
      }
      return;
    }
    case 'dismiss': {
      const D = locate(page, step.dialog || { role: 'dialog' });
      if (step.dismiss === 'trigger' && ctx.trigger) {
        await assertSafe(ctx.trigger, a);
        await tapOrClick(ctx.trigger, T, ctx.touch);
        const closed = await poll(async () => !(await D.isVisible()), { timeout: 1500, interval: 80 });
        if (closed !== true) {
          ctx.checks.push({
            id: 'IA-TOGGLE-CLOSE', domain: 'IA', severity: 'P2', selector: ctx.triggerDesc || 'trigger', step: n,
            detail: `Re-clicking active trigger ${ctx.triggerDesc} did not close ${describeTarget(step.dialog || { role: 'dialog' })} (story ${ctx.storyId} step ${n})`,
          });
          throw new ReadbackError(`re-clicking trigger ${ctx.triggerDesc} left dialog open`);
        }
        return;
      }
      if (typeof step.dismiss === 'object') { const C = locate(page, step.dismiss); await assertSafe(C, a); await tapOrClick(C, T, ctx.touch); }
      else await page.keyboard.press(step.dismiss === true ? 'Escape' : step.dismiss || 'Escape');
      must(await poll(async () => !(await D.isVisible())), 'dialog still visible after dismiss');
      if (ctx.trigger) {
        // Fast-fail: an unmounted trigger can never receive focus; say so (and where focus went) instead of timing out.
        const mounted = await poll(async () => (await ctx.trigger.count()) > 0, { timeout: 1000 });
        if (mounted !== true) {
          const active = await pageMode(page, 'active').catch(() => '(unknown)');
          throw new ReadbackError(`focus did not return: the open trigger ${ctx.triggerDesc} is no longer in the DOM (unmounted); focus is on ${active}`);
        }
        const ok = await poll(() => ctx.trigger.evaluate((el) => el === document.activeElement, undefined, Q));
        if (ok !== true) {
          const active = await pageMode(page, 'active').catch(() => '(unknown)');
          must(ok, `focus did not return to the trigger ${ctx.triggerDesc}; focus is on ${active}`);
        }
      }
      return;
    }
    case 'expect': {
      if ('visible' in step) return must(await poll(async () => (await L.isVisible()) === !!step.visible), `expected ${describeTarget(t)} ${step.visible ? 'visible' : 'hidden'}`);
      if ('value' in step) return must(await poll(async () => (await L.inputValue(Q)) === step.value), `expected value ${JSON.stringify(step.value)}`);
      if ('attr' in step) {
        for (const [k, v] of Object.entries(step.attr)) must(await poll(async () => (await L.getAttribute(k, Q)) === String(v)), `expected ${k}=${JSON.stringify(String(v))}`);
        return;
      }
      if ('count' in step) return must(await poll(async () => (await L.count()) === Number(step.count)), `expected ${step.count} match(es) for ${describeTarget(t)} (got ${await L.count()})`);
      if ('focused' in step) return must(await poll(async () => (await L.evaluate((el) => el === document.activeElement, undefined, Q)) === !!step.focused), `expected ${describeTarget(t)} ${step.focused ? '' : 'not '}focused`);
      return must(await poll(async () => (await L.innerText(Q)).includes(step.text)), `expected text ${JSON.stringify(step.text)}`);
    }
    case 'expectUrl': return must(await poll(async () => page.url().includes(step.expectUrl)), `URL ${redactUrl(page.url())} does not contain ${JSON.stringify(step.expectUrl)}`);
    case 'back': await page.goBack({ waitUntil: 'load', timeout: 15000 }); return;
    case 'ariaSnapshot': throw Object.assign(new Error('ariaSnapshot is only asserted in the emitted Playwright spec'), { skip: true });
    case 'capture': {
      await fs.mkdir(ctx.checkpointDir, { recursive: true });
      await pageMode(page, 'settle');
      const base = `${ctx.storyId}-${step.capture}`.replace(/[^A-Za-z0-9_-]/g, '_');
      const shot = path.join(ctx.checkpointDir, `${base}.png`);
      await page.screenshot({ path: shot, animations: 'disabled', caret: 'hide', ...(ctx.deviceScaleFactor > 1 ? { scale: 'css' } : {}) });
      const cp = { name: step.capture, story: ctx.storyId, viewport: ctx.viewport, step: n, screenshot: path.basename(shot) };
      if (step.panel) {
        const P = locate(page, step.panel);
        if ((await P.count()) === 1 && (await P.isVisible())) {
          const panelShot = path.join(ctx.checkpointDir, `${base}-panel.png`);
          await P.screenshot({ path: panelShot, animations: 'disabled', caret: 'hide', timeout: 5000 });
          cp.panel = path.basename(panelShot);
        } else cp.panelMissing = `${describeTarget(step.panel)} not found or not visible: viewport capture only`;
      }
      cp.defects = (await runPageChecks(page, { checks: CHECKPOINT_CHECKS })).defects;
      for (const d of cp.defects) ctx.checks.push({ ...d, checkpoint: `${ctx.storyId}/${step.capture}`, step: n });
      if (step.dynamicChrome === true) {
        const dyn = await withMobilePassCdp(page, ctx, (vpCtx, cdp) =>
          dynamicChromePass(page, vpCtx, runPageChecks, { cdp, engine: ctx.engine }));
        cp.dynamicChrome = { height: dyn.height, defects: dyn.defects.length, ...(dyn.error ? { error: dyn.error } : {}) };
        cp.defects.push(...dyn.defects);
        for (const d of dyn.defects) ctx.checks.push({ ...d, checkpoint: `${ctx.storyId}/${step.capture}`, step: n });
      }
      if (step.keyboard === true) {
        const kbd = await withMobilePassCdp(page, ctx, (vpCtx, cdp) =>
          softKeyboardPass(page, vpCtx, runPageChecks, { cdp, engine: ctx.engine, checkOverlayCollapse: true }));
        cp.keyboard = { ran: kbd.ran, ...(kbd.height ? { height: kbd.height } : {}), ...(kbd.inputs !== undefined ? { inputs: kbd.inputs } : {}), defects: kbd.defects.length, ...(kbd.error ? { error: kbd.error } : {}) };
        cp.defects.push(...kbd.defects);
        for (const d of kbd.defects) ctx.checks.push({ ...d, checkpoint: `${ctx.storyId}/${step.capture}`, step: n });
      }
      ctx.checkpoints.push(cp);
      return;
    }
    default: throw new Error(`unknown action ${a}`);
  }
}

export async function runStories(doc, { baseUrl, chromium, webkit = null, mobileEngine = 'chromium', device = null, clock = null, checkpointDir = path.join(PATHS.latest, 'checkpoints') }) {
  let browser = null;
  let webkitBrowser = null;
  const out = [];
  try {
    for (const s of doc.stories) {
      const vp = s.viewport || 'desktop';
      const isAndroidStory = !!device && vp === 'mobile';
      const useWebkit = !isAndroidStory && vp === 'mobile' && !!webkit && (mobileEngine === 'webkit' || mobileEngine === 'both');
      const engine = isAndroidStory ? 'android-cdp' : (useWebkit ? 'webkit' : 'chromium');
      const vpProfile = isAndroidStory ? profileFor('mobile', 'android-cdp') : profileFor(vp, engine);
      let context = null;
      let page = null;
      try {
        if (isAndroidStory) {
          page = await device.newPage();
          await applyClock(page, clock);
          await page.addInitScript(LOAF_INIT);
        } else {
          if (useWebkit) {
            if (!webkitBrowser) webkitBrowser = await webkit.launch();
            context = await webkitBrowser.newContext({ ...contextOptions(vpProfile), serviceWorkers: 'block' });
          } else {
            if (!browser) browser = await chromium.launch();
            context = await browser.newContext({ ...contextOptions(vpProfile), serviceWorkers: 'block' });
          }
          await applyClock(context, clock);
          await context.addInitScript(LOAF_INIT);
          page = await context.newPage();
        }
        const ctx = {
          baseUrl, trigger: null, triggerDesc: '', storyId: s.id, viewport: vp, engine,
          touch: !!(vpProfile.hasTouch || vpProfile.isMobile),
          deviceScaleFactor: vpProfile.deviceScaleFactor || 1,
          checkpointDir, checks: [], checkpoints: [],
        };
        const steps = [];
        const started = Date.now();
        let status = 'PASS', failure = null, perf = null, perfUnsupported = false;
        for (const [i, step] of s.steps.entries()) {
          const n = i + 1, action = actionOf(step)[0];
          try {
            if (i === 0 && action !== 'goto') await runStep(page, { goto: '/' }, ctx, 0);
            const interactive = INTERACTIVE.includes(action);
            const t0 = interactive ? await page.evaluate(() => performance.now()).catch(() => null) : null;
            const bars = ['click', 'tap', 'toggle', 'press'].includes(action) ? await pageMode(page, 'bars').catch(() => null) : null;
            await runStep(page, step, ctx, n);
            steps.push({ n, action, status: 'PASS' });
            if (interactive && t0 !== null) {
              const loaf = await collectLoaf(page, t0);
              if (loaf.unsupported) perfUnsupported = true;
              else if (loaf.worst && (!perf || loaf.worst.duration > perf.durationMs)) {
                perf = { step: n, action, target: describeTarget(targetOf(step) || step.target), durationMs: Math.round(loaf.worst.duration), culprit: culpritOf(loaf.worst) };
              }
            }
            if (bars) localeWrap(bars, await pageMode(page, 'bars').catch(() => null), ctx, n, step.locale === true);
          } catch (err) {
            if (err.skip) { steps.push({ n, action, status: 'SKIPPED', detail: err.message }); continue; }
            const kind = err instanceof ReadbackError ? 'readback' : err.safety ? 'safety' : 'action';
            let message = redactUrl(String(err.message).split('\n')[0]).slice(0, 240);
            if (/strict mode violation/i.test(err.message)) {
              const count = err.message.match(/resolved to (\d+) elements/)?.[1];
              message = `ambiguous target ${describeTarget(targetOf(step))}${count ? ` matches ${count} elements` : ''}; use the inventory locator (exact / within) from inventory.json`;
            }
            steps.push({ n, action, status: kind === 'readback' ? 'FAIL' : 'ERROR', detail: message });
            failure = { step: n, action, target: describeTarget(targetOf(step)), kind, message };
            status = kind === 'readback' ? 'FAIL' : 'INCONCLUSIVE';
            break;
          }
        }
        if (perf) perf.severity = perfSeverity(perf.durationMs);
        out.push({ id: s.id, title: s.title || '', viewport: vp, engine, status, ms: Date.now() - started, steps, ...(failure ? { failure } : {}),
          perf: perf || (perfUnsupported ? 'UNSUPPORTED' : null), checks: ctx.checks, checkpoints: ctx.checkpoints });
      } finally {
        if (isAndroidStory && page) await device.closePage(page);
        else if (context) await context.close();
      }
    }
  } finally {
    if (webkitBrowser) await webkitBrowser.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
  return out;
}

export async function runFaultScenarios(scenarios, { baseUrl, chromium, webkit = null, mobileEngine = 'chromium', device = null, clock = null, outDir = PATHS.latest }) {
  let browser = null;
  let webkitBrowser = null;
  const results = [];
  await fs.mkdir(outDir, { recursive: true });
  try {
    for (const sc of scenarios) {
      const vp = sc.viewport === 'mobile' ? 'mobile' : 'desktop';
      const isAndroid = !!device && vp === 'mobile';
      const useWebkit = !isAndroid && vp === 'mobile' && !!webkit && (mobileEngine === 'webkit' || mobileEngine === 'both');
      const engine = isAndroid ? 'android-cdp' : (useWebkit ? 'webkit' : 'chromium');
      const vpProfile = isAndroid ? profileFor('mobile', 'android-cdp') : profileFor(vp, engine);
      const safeId = sc.id.replace(/[^A-Za-z0-9_-]/g, '_');
      let context = null;
      let page = null;
      let routeHandle = null;
      let netHandle = null;
      try {
        if (isAndroid) {
          page = await device.newPage();
          context = device.context;
          await applyClock(page, clock);
        } else {
          if (useWebkit) {
            if (!webkitBrowser) webkitBrowser = await webkit.launch();
            context = await webkitBrowser.newContext({ ...contextOptions(vpProfile), serviceWorkers: 'block' });
          } else {
            if (!browser) browser = await chromium.launch();
            context = await browser.newContext({ ...contextOptions(vpProfile), serviceWorkers: 'block' });
          }
          await applyClock(context, clock);
          page = await context.newPage();
        }
        const pageErrors = [], consoleErrors = [];
        page.on('pageerror', (e) => pageErrors.push(e.message));
        page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

        const urlToVisit = sc.url ? new URL(sc.url, baseUrl).href : baseUrl;
        routeHandle = await applyFaultRoutes(page, sc.routes);
        if (sc.network === 'slow-3g') netHandle = await applyFaultNetwork(page, context, sc.network);
        await page.goto(urlToVisit, { waitUntil: 'load', timeout: 30000 }).catch((e) => pageErrors.push(`goto: ${e.message}`));
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

        const defects = [];
        if (sc.formSubmit) {
          const fills = Array.isArray(sc.formSubmit.fill) ? sc.formSubmit.fill : [];
          const filled = [];
          for (const f of fills) {
            const { value, ...target } = f;
            const L = locate(page, target);
            await assertSafe(L, 'fill');
            await L.fill(String(value ?? ''), { timeout: 5000 });
            const got = await L.inputValue({ timeout: 2000 }).catch(() => null);
            if (got === String(value ?? '')) filled.push({ target, value: String(value ?? ''), desc: describeTarget(target) });
          }
          if (sc.network === 'offline') netHandle = await applyFaultNetwork(page, context, sc.network);
          if (sc.formSubmit.submit) {
            const S = locate(page, sc.formSubmit.submit);
            await assertSafe(S, 'click');
            await tapOrClick(S, { timeout: 5000 }, !!vpProfile.hasTouch);
          }
          if (sc.settleMs > 0) await page.waitForTimeout(sc.settleMs);
          for (const item of filled) {
            const L = locate(page, item.target);
            const stillVisible = await L.isVisible().catch(() => false);
            if (!stillVisible) continue;
            const afterVal = await L.inputValue({ timeout: 2000 }).catch(() => null);
            if (item.value !== '' && afterVal === '') {
              defects.push({
                id: 'ERR-FORM-WIPE',
                domain: 'STATES',
                severity: 'P1',
                selector: item.desc,
                detail: `Form input ${item.desc} was wiped from ${JSON.stringify(item.value)} to "" after submit under fault "${sc.id}"`,
              });
            }
          }
        } else {
          if (sc.network === 'offline') netHandle = await applyFaultNetwork(page, context, sc.network);
          if (sc.settleMs > 0) await page.waitForTimeout(sc.settleMs);
        }

        const shotPath = path.join(outDir, `fault-${safeId}.png`);
        await page.screenshot({ path: shotPath, animations: 'disabled', caret: 'hide', ...(vpProfile.deviceScaleFactor > 1 ? { scale: 'css' } : {}) }).catch(() => {});
        const checkRes = await runPageChecks(page, {
          checks: FAULT_CHECKS,
          isMobile: !!vpProfile.isMobile,
          hasTouch: !!vpProfile.hasTouch,
          engine,
        }).catch(() => ({ defects: [] }));
        for (const d of checkRes?.defects || []) {
          defects.push({ ...d, domain: d.domain || 'STATES' });
        }
        results.push({
          id: sc.id,
          label: sc.label,
          viewport: vp,
          engine,
          network: sc.network,
          routeHits: routeHandle.totalHits,
          screenshot: path.basename(shotPath),
          pageErrors: pageErrors.slice(0, 5),
          consoleErrors: consoleErrors.slice(0, 5),
          defects,
        });
      } finally {
        if (netHandle) await netHandle.cleanup();
        if (routeHandle) await routeHandle.cleanup();
        if (isAndroid && page) await device.closePage(page);
        else if (context) await context.close().catch(() => {});
      }
    }
  } finally {
    if (webkitBrowser) await webkitBrowser.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
  return results;
}

// ---------------------------------------------------------------------------
async function main(argv = process.argv.slice(2)) {
  const getArg = (flag, fallback) => { const i = argv.indexOf(flag); return i !== -1 ? argv[i + 1] : fallback; };
  const root = projectRoot();
  const storiesPath = getArg('--stories', auditPath('stories.json'));
  const inventoryPath = getArg('--inventory', path.join(PATHS.latest, 'inventory.json'));
  const doc = await readJson(storiesPath);
  if (!doc) { console.error(`[smoke-spec] ERROR: ${storiesPath} not found or invalid JSON. Write it first (references/06-story-flows.md).`); return 1; }
  const inventory = await readJson(inventoryPath);
  const session = await readSession();
  const url = session.data?.url || doc.url;
  if (!url) { console.error('[smoke-spec] ERROR: no target URL (start a session with preflight.mjs or set "url" in stories.json).'); return 1; }
  const baseUrl = new URL(url).origin + '/';
  const clock = parseClock(argv);
  if (clock.error) { console.error(`[smoke-spec] ERROR: ${clock.error}`); return 1; }
  const mobileFlags = parseMobileFlags(argv);
  if (mobileFlags.error) { console.error(`[smoke-spec] ERROR: ${mobileFlags.error}`); return 1; }
  const faultFlag = parseFaultFlag(argv);
  if (faultFlag.error) { console.error(`[smoke-spec] ERROR: ${faultFlag.error}`); return 1; }
  const mobileOpts = resolveMobileOptions(mobileFlags, session.data);

  const { errors, warnings } = validateStories(doc, inventory);
  if (!inventory) warnings.push(`no inventory at ${inventoryPath}: run probe-matrix.mjs first for coverage and inventory checks`);
  if (errors.length) {
    console.error(`[smoke-spec] REFUSED: ${errors.length} validation error(s):\n - ${errors.join('\n - ')}`);
    return 2;
  }
  const excludedList = [];
  for (const inv of Object.values(inventory?.viewports || {})) for (const c of inv.classes || []) if (c.excluded) for (const r of c.representatives) excludedList.push(`${r.selector} "${r.name}" (${c.excluded})`);
  const excluded = [...new Set(excludedList)];
  const toolStatus = {};
  const effectiveEngine = mobileOpts.device ? 'android-cdp' : mobileOpts.mobileEngine;
  const summary = { stories: doc.stories.length, clock: clockLabel(clock.iso), mobileEngine: effectiveEngine, warnings, excluded: excluded.slice(0, 10) };
  // Clock parity: the probe's captures and the stories should see the same "now".
  const probeClock = (await readJson(path.join(PATHS.latest, 'probe.json')))?.clock;
  if (probeClock && probeClock !== clockLabel(clock.iso)) {
    warnings.push(`clock mismatch: probe-matrix ran with clock ${probeClock}, smoke-spec with ${clockLabel(clock.iso)}; pass ${probeClock === 'real' ? 'no --clock' : `--clock ${probeClock}`} for parity`);
  }

  let runResults = null;
  if (argv.includes('--run')) {
    const target = session.data?.target || classifyTarget(url).kind;
    if (target !== 'LOCAL' && !session.data?.allowNonLocal) {
      console.error('[smoke-spec] REFUSED --run: NON-LOCAL target. Stories click and fill controls; run them only on LOCAL targets, or after the user consents and preflight.mjs was started with --allow-non-local.');
      return 2;
    }
    const req = createRequire(path.join(SKILL_DIR, 'package.json'));
    const pw = req('playwright');
    const { chromium } = pw;
    let webkit = null;
    if (!mobileOpts.device && (mobileOpts.mobileEngine === 'webkit' || mobileOpts.mobileEngine === 'both')) {
      const wk = await webkitStatus(pw);
      if (wk.installed) webkit = pw.webkit;
      else {
        console.error(`[smoke-spec] WARN: WebKit is not installed (${wk.reason || 'binary missing'}); degrading gracefully to Chromium. Install with:\n  ${webkitInstallHint(SKILL_DIR)}`);
        toolStatus['mobile-webkit'] = WEBKIT_SKIPPED;
      }
    }
    let bridge = null;
    try {
      if (mobileOpts.device) {
        try {
          bridge = await openDeviceBridge({
            url,
            android: mobileOpts.android,
            cdp: mobileOpts.cdp,
            serial: mobileOpts.serial,
            chromium,
            log: (m) => console.error(`[smoke-spec] ${m}`),
          });
          toolStatus['android-cdp'] = `CONNECTED (${bridge.serial || redactUrl(bridge.cdpUrl)})`;
        } catch (err) {
          console.error(`[smoke-spec] ERROR: ${formatBridgeError(err)}`);
          return 1;
        }
      }
      const checkpointDir = path.join(PATHS.latest, 'checkpoints');
      await fs.rm(checkpointDir, { recursive: true, force: true }); // checkpoints belong to this run only
      const stories = await runStories(doc, {
        baseUrl, chromium, webkit, mobileEngine: mobileOpts.mobileEngine, device: bridge, clock: clock.iso, checkpointDir,
      });
      let faults = null;
      if (faultFlag.faults) {
        const scenarios = await loadFaultManifest(faultFlag.faults);
        faults = await runFaultScenarios(scenarios, {
          baseUrl, chromium, webkit, mobileEngine: mobileOpts.mobileEngine, device: bridge, clock: clock.iso, outDir: PATHS.latest,
        });
      }
      runResults = {
        ranAt: new Date().toISOString(),
        url: redactUrl(url),
        clock: clockLabel(clock.iso),
        mobileEngine: effectiveEngine,
        ...(Object.keys(toolStatus).length ? { toolStatus } : {}),
        stories,
        ...(faults ? { faults } : {}),
      };
      const cps = stories.flatMap((st) => st.checkpoints);
      if (cps.length) await fs.writeFile(path.join(checkpointDir, 'index.json'), JSON.stringify(cps, null, 2));
    } finally {
      if (bridge) await bridge.close();
    }
  }
  if (Object.keys(toolStatus).length) summary.toolStatus = toolStatus;
  const coverage = computeCoverage(doc, inventory, runResults);
  await fs.mkdir(PATHS.latest, { recursive: true });
  await fs.writeFile(path.join(PATHS.latest, 'coverage.md'), coverageMarkdown(coverage));
  summary.coverage = `${coverage.covered}/${coverage.total} patterns (${coverage.excluded} excluded)`;
  if (runResults) {
    await fs.writeFile(path.join(PATHS.latest, 'stories-run.json'), JSON.stringify({ ...runResults, coverage: { covered: coverage.covered, total: coverage.total, excluded: coverage.excluded }, excludedControls: excluded }, null, 2));
    summary.run = Object.fromEntries(runResults.stories.map((s) => [s.id, s.failure ? `${s.status} @ step ${s.failure.step} ${s.failure.action}: ${s.failure.message.slice(0, 100)}` : s.status]));
    summary.readbackFailures = runResults.stories.filter((s) => s.failure?.kind === 'readback').length;
    const checks = runResults.stories.flatMap((s) => s.checks.map((c) => `${c.id} @ ${c.checkpoint ? `checkpoint ${c.checkpoint}` : `story ${s.id} step ${c.step}`}`));
    if (checks.length) summary.layoutChecks = checks.slice(0, 12);
    const cps = runResults.stories.flatMap((s) => s.checkpoints.map((c) => `checkpoints/${c.screenshot}${c.panelMissing ? ' (panel missing)' : ''}`));
    if (cps.length) summary.checkpoints = cps;
    const perf = runResults.stories.filter((s) => s.perf && typeof s.perf === 'object' && s.perf.severity).map((s) => `${s.perf.severity} ${s.id} step ${s.perf.step}: ${s.perf.durationMs}ms (${s.perf.culprit})`);
    if (perf.length) summary.perf = perf;
    if (runResults.stories.some((s) => s.perf === 'UNSUPPORTED')) summary.perfStatus = 'UNSUPPORTED (no long-animation-frame in this Chromium)';
    if (runResults.faults) summary.faults = runResults.faults.map((f) => ({ id: f.id, network: f.network, routeHits: f.routeHits, defects: f.defects.map((d) => d.id) }));
  }

  if (argv.includes('--emit')) {
    const runners = await detectRunners(root);
    const loc = specLocation(root, runners);
    const specPath = getArg('--out', loc.spec);
    await fs.mkdir(path.dirname(specPath), { recursive: true });
    await fs.writeFile(specPath, specSource(doc, { baseUrl, coverage, excluded, clock: clock.iso }));
    let wroteConfig = false;
    if (loc.config && !(await exists(loc.config))) {
      await fs.writeFile(loc.config, [
        '// Generated by ui-ux-auditor: runs only the audit smoke spec, which Vitest/Jest default patterns do not collect.',
        "import { defineConfig } from '@playwright/test';",
        `export default defineConfig({ testDir: '.', testMatch: ${q(SPEC_NAMES.standalone)}, use: { baseURL: process.env.UI_AUDIT_BASE_URL ?? ${q(baseUrl)} } });`, ''].join('\n'));
      wroteConfig = true;
    }
    const check = await runnerCheck(root, runners, specPath);
    summary.emit = {
      spec: path.relative(root, specPath).replaceAll('\\', '/'), ...(wroteConfig ? { config: path.relative(root, loc.config).replaceAll('\\', '/') } : {}),
      command: `UI_AUDIT_BASE_URL=${baseUrl} ${loc.command}`, runners: { playwrightConfig: runners.pwConfig, vitest: runners.hasVitest, jest: runners.hasJest },
      runnerCheck: check, ...(runners.customTestMatch ? { note: 'playwright.config has a custom testMatch: confirm it matches ' + SPEC_NAMES.playwright } : {}),
      ...(!runners.hasPlaywrightTest ? { install: 'This repo has no @playwright/test. To run the spec: npm i -D @playwright/test && npx playwright install chromium' } : {}),
    };
  }
  console.log(JSON.stringify(summary, null, 2));
  return 0;
}

const IS_MAIN = !!process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (IS_MAIN) main().then((c) => process.exit(c ?? 0), (err) => { console.error(`[smoke-spec] ERROR: ${err.stack || err.message}`); process.exit(1); });
