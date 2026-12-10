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
 *   Options: --stories <file>  --inventory <file>  --out <spec path>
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

export const ACTIONS = ['goto', 'click', 'fill', 'press', 'toggle', 'open', 'dismiss', 'expect', 'expectUrl', 'back', 'ariaSnapshot'];
const TARGET_KEYS = ['role', 'label', 'text', 'testId', 'placeholder', 'css'];
const TOGGLE_ATTRS = ['aria-pressed', 'aria-checked', 'aria-expanded', 'aria-selected'];
const VIEWPORTS = {
  desktop: { viewport: { width: 1440, height: 900 } },
  mobile: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
};
export const SPEC_NAMES = { playwright: 'ui-audit.smoke.spec.ts', standalone: 'ui-audit.smoke.pw.ts', config: 'playwright.config.mjs' };

const actionOf = (step) => ACTIONS.filter((a) => Object.hasOwn(step, a));
const targetOf = (step) => {
  const a = actionOf(step)[0];
  if (['click', 'fill', 'toggle', 'open', 'expect', 'ariaSnapshot'].includes(a)) return step[a];
  if (a === 'press' || a === 'dismiss') return typeof step.target === 'object' ? step.target : typeof step[a] === 'object' ? step[a] : null;
  return null;
};
const describeTarget = (t) => (t ? (t.role ? `${t.role} "${t.name ?? ''}"` : Object.entries(t).filter(([k]) => k !== 'exact').map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ')) : '(page)');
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
    for (const [i, step] of s.steps.entries()) {
      const where = `story ${sid} step ${i + 1}`;
      const acts = actionOf(step);
      if (acts.length !== 1) { errors.push(`${where}: exactly one action of ${ACTIONS.join('|')} (found ${acts.join(',') || 'none'})`); continue; }
      const a = acts[0];
      const t = targetOf(step);
      if (['click', 'fill', 'toggle', 'open', 'expect', 'ariaSnapshot'].includes(a)) {
        if (!t || typeof t !== 'object' || !TARGET_KEYS.some((k) => k in t)) { errors.push(`${where}: ${a} needs a target with one of ${TARGET_KEYS.join('|')}`); continue; }
      }
      if (a === 'fill' && typeof step.value !== 'string') errors.push(`${where}: fill needs a string "value" (read back after filling)`);
      if (a === 'toggle' && step.attr && !TOGGLE_ATTRS.includes(step.attr)) errors.push(`${where}: toggle attr must be one of ${TOGGLE_ATTRS.join('|')}`);
      if (a === 'expect' && !['visible', 'value', 'attr', 'count', 'focused', 'text'].some((k) => k in step)) errors.push(`${where}: expect needs visible|value|attr|count|focused|text`);
      if (a === 'goto' && typeof step.goto !== 'string') errors.push(`${where}: goto needs a path or URL string`);
      if (t && ['click', 'fill', 'toggle', 'open', 'press', 'dismiss'].includes(a)) {
        const reason = destructiveReason({ name: targetName(t), role: t.role, pressed: a === 'toggle' ? 'toggle' : null });
        const inv = matchMembers(t, inventory);
        const invExcluded = inv.find((m) => m.cls.excluded);
        if (reason || invExcluded) errors.push(`${where}: ${describeTarget(t)} is ${EXCLUDED_LABEL} (${reason || invExcluded.cls.excluded})`);
        else if (inventory && !inv.length && a !== 'press' && !t.css && !t.testId) warnings.push(`${where}: ${describeTarget(t)} not in the probe inventory (fine if it only appears after an interaction)`);
      }
    }
  }
  return { errors, warnings };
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
function locatorCode(t) {
  const opts = (extra) => (extra ? `, ${extra}` : '');
  if (t.role) return `page.getByRole(${q(t.role)}${t.name !== undefined ? `, { name: ${q(t.name)}${t.exact ? ', exact: true' : ''} }` : ''})`;
  if (t.label) return `page.getByLabel(${q(t.label)}${opts(t.exact ? '{ exact: true }' : '')})`;
  if (t.placeholder) return `page.getByPlaceholder(${q(t.placeholder)})`;
  if (t.testId) return `page.getByTestId(${q(t.testId)})`;
  if (t.text) return `page.getByText(${q(t.text)}${opts(t.exact ? '{ exact: true }' : '')})`;
  return `page.locator(${q(t.css)})`;
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

export function stepCode(step, n) {
  const a = actionOf(step)[0];
  const L = targetOf(step) ? locatorCode(targetOf(step)) : null;
  switch (a) {
    case 'goto': return [`await page.goto(new URL(${q(step.goto)}, BASE_URL).href);`];
    case 'click': return [`await (await safe(${L})).click();`];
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
      const act = typeof step.dismiss === 'object' ? `await (await safe(${locatorCode(step.dismiss)})).click();` : `await page.keyboard.press(${q(step.dismiss === true ? 'Escape' : step.dismiss || 'Escape')});`;
      return [act, `await expect(${D}).toBeHidden(); // read-back`, `await expect(trigger).toBeFocused(); // focus returned to the trigger`];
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
    default: return [`// unsupported step ${q(step)}`];
  }
}

export function specSource(doc, { baseUrl, coverage, excluded }) {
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
  const body = [];
  for (const vp of Object.keys(VIEWPORTS)) {
    const stories = (doc.stories || []).filter((s) => (s.viewport || 'desktop') === vp);
    if (!stories.length) continue;
    body.push(`test.describe(${q(`ui-audit smoke (${vp})`)}, () => {`, `  test.use(${JSON.stringify(VIEWPORTS[vp])});`);
    for (const s of stories) {
      body.push('', `  test(${q(`${s.id}: ${s.title || ''}`.trim())}, async ({ page }) => {`);
      const usesTrigger = s.steps.some((st) => 'open' in st);
      if (usesTrigger) body.push('    let trigger;');
      let opened = false;
      if (!('goto' in (s.steps[0] || {}))) body.push(`    await page.goto(new URL('/', BASE_URL).href); // same start as smoke-spec --run`);
      s.steps.forEach((st, i) => {
        if ('open' in st) opened = true;
        stepCode(st, i + 1)
          .filter((line) => opened || !line.includes('toBeFocused(); // focus returned'))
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
  if (t.role) return page.getByRole(t.role, t.name !== undefined ? { name: t.name, exact: !!t.exact } : {});
  if (t.label) return page.getByLabel(t.label, { exact: !!t.exact });
  if (t.placeholder) return page.getByPlaceholder(t.placeholder);
  if (t.testId) return page.getByTestId(t.testId);
  if (t.text) return page.getByText(t.text, { exact: !!t.exact });
  return page.locator(t.css);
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
const must = (ok, msg) => { if (ok !== true) throw new ReadbackError(`${msg}${typeof ok === 'string' ? ` (${ok})` : ''}`); };

async function runStep(page, step, ctx) {
  const a = actionOf(step)[0];
  const t = targetOf(step);
  const L = t ? locate(page, t) : null;
  const T = { timeout: 5000 };
  switch (a) {
    case 'goto': await page.goto(new URL(step.goto, ctx.baseUrl).href, { waitUntil: 'load', timeout: 30000 }); await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {}); return;
    case 'click': await assertSafe(L, a); await L.click(T); return;
    case 'fill': await assertSafe(L, a); await L.fill(step.value, T);
      must(await poll(async () => (await L.inputValue()) === step.value), `value did not read back as ${JSON.stringify(step.value)} (got ${JSON.stringify(await L.inputValue().catch(() => null))})`); return;
    case 'press': if (step.target) { const P = locate(page, step.target); await assertSafe(P, a); await P.press(step.press, T); } else await page.keyboard.press(step.press); return;
    case 'toggle': {
      const attr = step.attr || 'aria-pressed';
      await assertSafe(L, a);
      const before = await L.getAttribute(attr, T);
      const want = before === 'true' ? 'false' : 'true';
      await L.click(T);
      must(await poll(async () => (await L.getAttribute(attr)) === want), `${attr} stayed ${JSON.stringify(before)} after click (expected ${want}): silent no-op`); return;
    }
    case 'open': {
      await assertSafe(L, a);
      await L.click(T);
      ctx.trigger = L;
      const D = locate(page, step.dialog || { role: 'dialog' });
      must(await poll(() => D.isVisible()), `${describeTarget(step.dialog || { role: 'dialog' })} did not become visible`);
      must(await poll(() => D.evaluate((d) => d.contains(document.activeElement))), 'focus did not move into the dialog'); return;
    }
    case 'dismiss': {
      const D = locate(page, step.dialog || { role: 'dialog' });
      if (typeof step.dismiss === 'object') { const C = locate(page, step.dismiss); await assertSafe(C, a); await C.click(T); }
      else await page.keyboard.press(step.dismiss === true ? 'Escape' : step.dismiss || 'Escape');
      must(await poll(async () => !(await D.isVisible())), 'dialog still visible after dismiss');
      if (ctx.trigger) must(await poll(() => ctx.trigger.evaluate((el) => el === document.activeElement)), 'focus did not return to the trigger');
      return;
    }
    case 'expect': {
      if ('visible' in step) return must(await poll(async () => (await L.isVisible()) === !!step.visible), `expected ${describeTarget(t)} ${step.visible ? 'visible' : 'hidden'}`);
      if ('value' in step) return must(await poll(async () => (await L.inputValue()) === step.value), `expected value ${JSON.stringify(step.value)}`);
      if ('attr' in step) {
        for (const [k, v] of Object.entries(step.attr)) must(await poll(async () => (await L.getAttribute(k)) === String(v)), `expected ${k}=${JSON.stringify(String(v))}`);
        return;
      }
      if ('count' in step) return must(await poll(async () => (await L.count()) === Number(step.count)), `expected ${step.count} match(es) for ${describeTarget(t)} (got ${await L.count()})`);
      if ('focused' in step) return must(await poll(async () => (await L.evaluate((el) => el === document.activeElement)) === !!step.focused), `expected ${describeTarget(t)} ${step.focused ? '' : 'not '}focused`);
      return must(await poll(async () => (await L.innerText()).includes(step.text)), `expected text ${JSON.stringify(step.text)}`);
    }
    case 'expectUrl': return must(await poll(async () => page.url().includes(step.expectUrl)), `URL ${redactUrl(page.url())} does not contain ${JSON.stringify(step.expectUrl)}`);
    case 'back': await page.goBack({ waitUntil: 'load', timeout: 15000 }); return;
    case 'ariaSnapshot': throw Object.assign(new Error('ariaSnapshot is only asserted in the emitted Playwright spec'), { skip: true });
    default: throw new Error(`unknown action ${a}`);
  }
}

export async function runStories(doc, { baseUrl, chromium }) {
  const browser = await chromium.launch();
  const out = [];
  try {
    for (const s of doc.stories) {
      const vp = s.viewport || 'desktop';
      const context = await browser.newContext({ ...VIEWPORTS[vp], serviceWorkers: 'block' });
      const page = await context.newPage();
      const ctx = { baseUrl, trigger: null };
      const steps = [];
      let status = 'PASS', failure = null;
      for (const [i, step] of s.steps.entries()) {
        const n = i + 1, action = actionOf(step)[0];
        try {
          if (i === 0 && action !== 'goto') await runStep(page, { goto: '/' }, ctx);
          await runStep(page, step, ctx);
          steps.push({ n, action, status: 'PASS' });
        } catch (err) {
          if (err.skip) { steps.push({ n, action, status: 'SKIPPED', detail: err.message }); continue; }
          const kind = err instanceof ReadbackError ? 'readback' : err.safety ? 'safety' : 'action';
          const message = redactUrl(String(err.message).split('\n')[0]).slice(0, 240);
          steps.push({ n, action, status: kind === 'readback' ? 'FAIL' : 'ERROR', detail: message });
          failure = { step: n, action, target: describeTarget(targetOf(step)), kind, message };
          status = kind === 'readback' ? 'FAIL' : 'INCONCLUSIVE';
          break;
        }
      }
      out.push({ id: s.id, title: s.title || '', viewport: vp, status, steps, ...(failure ? { failure } : {}) });
      await context.close();
    }
  } finally {
    await browser.close();
  }
  return out;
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

  const { errors, warnings } = validateStories(doc, inventory);
  if (!inventory) warnings.push(`no inventory at ${inventoryPath}: run probe-matrix.mjs first for coverage and inventory checks`);
  if (errors.length) {
    console.error(`[smoke-spec] REFUSED: ${errors.length} validation error(s):\n - ${errors.join('\n - ')}`);
    return 2;
  }
  const excludedList = [];
  for (const inv of Object.values(inventory?.viewports || {})) for (const c of inv.classes || []) if (c.excluded) for (const r of c.representatives) excludedList.push(`${r.selector} "${r.name}" (${c.excluded})`);
  const excluded = [...new Set(excludedList)];
  const summary = { stories: doc.stories.length, warnings, excluded: excluded.slice(0, 10) };

  let runResults = null;
  if (argv.includes('--run')) {
    const target = session.data?.target || classifyTarget(url).kind;
    if (target !== 'LOCAL' && !session.data?.allowNonLocal) {
      console.error('[smoke-spec] REFUSED --run: NON-LOCAL target. Stories click and fill controls; run them only on LOCAL targets, or after the user consents and preflight.mjs was started with --allow-non-local.');
      return 2;
    }
    const req = createRequire(path.join(SKILL_DIR, 'package.json'));
    const { chromium } = req('playwright');
    const stories = await runStories(doc, { baseUrl, chromium });
    runResults = { ranAt: new Date().toISOString(), url: redactUrl(url), stories };
  }
  const coverage = computeCoverage(doc, inventory, runResults);
  await fs.mkdir(PATHS.latest, { recursive: true });
  await fs.writeFile(path.join(PATHS.latest, 'coverage.md'), coverageMarkdown(coverage));
  summary.coverage = `${coverage.covered}/${coverage.total} patterns (${coverage.excluded} excluded)`;
  if (runResults) {
    await fs.writeFile(path.join(PATHS.latest, 'stories-run.json'), JSON.stringify({ ...runResults, coverage: { covered: coverage.covered, total: coverage.total, excluded: coverage.excluded }, excludedControls: excluded }, null, 2));
    summary.run = Object.fromEntries(runResults.stories.map((s) => [s.id, s.failure ? `${s.status} @ step ${s.failure.step} ${s.failure.action}: ${s.failure.message.slice(0, 100)}` : s.status]));
    summary.readbackFailures = runResults.stories.filter((s) => s.failure?.kind === 'readback').length;
  }

  if (argv.includes('--emit')) {
    const runners = await detectRunners(root);
    const loc = specLocation(root, runners);
    const specPath = getArg('--out', loc.spec);
    await fs.mkdir(path.dirname(specPath), { recursive: true });
    await fs.writeFile(specPath, specSource(doc, { baseUrl, coverage, excluded }));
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
