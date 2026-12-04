#!/usr/bin/env node
/**
 * ui-ux-auditor: Standalone Playwright CLI inspector.
 *
 * - Real per-profile mobile/tablet/desktop browser contexts (never bare setViewportSize)
 * - Symlink-safe module resolution (CWD -> realpath repo root -> global npm root)
 * - Strict CSP-safe primary context (bypassCSP: false); page.evaluate() for in-page checks
 * - Optional axe-core WCAG 2.2 AA scan (isolated bypassCSP fallback only if CSP blocks eval)
 * - Optional --flow <steps.json> runner with read-back verification
 * - Compact JSON stdout summary + full <out>/audit-data.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';

const DEFAULT_VIEWPORTS = '360x800,375x667,390x844,667x375,768x1024,1440x900';

const HELP_TEXT = `ui-ux-auditor dom-inspector.mjs

Usage:
  node dom-inspector.mjs --url <url> [options]

Options:
  --url <url>                  Target URL to inspect (required)
  --out <dir>                  Output directory (default: .audit-artifacts/<timestamp>)
  --viewports <list>           Comma-separated WxH list
                               (default: ${DEFAULT_VIEWPORTS})
  --mode <inventory|audit>     inventory = fast single-viewport extraction;
                               audit = full multi-viewport + axe + screenshots (default: audit)
  --engine <chromium|webkit>   Playwright browser engine (default: chromium)
  --flow <steps.json>          Optional JSON story-flow action sequence to execute per viewport
  --allow-non-local-flow       Required to run --flow on NON-LOCAL targets (after user consent)
  --headed                     Launch visible browser window instead of headless
  --wait <ms>                  Post-load settle wait in ms (default: 800)
  --timeout <ms>               Navigation timeout in ms (default: 30000)
  --help, -h                   Show this help message

Exit Codes:
  0  Completed successfully
  1  Invalid arguments or runtime failure
  2  Playwright or requested browser engine unavailable (SKIPPED; see JSON output)
`;

function parseArgs(argv) {
  const opts = {
    url: null,
    out: null,
    viewports: DEFAULT_VIEWPORTS,
    mode: 'audit',
    engine: 'chromium',
    flow: null,
    allowNonLocalFlow: false,
    headed: false,
    wait: 800,
    timeout: 30000,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--headed') {
      opts.headed = true;
    } else if (arg === '--allow-non-local-flow') {
      opts.allowNonLocalFlow = true;
    } else if (arg === '--url') {
      opts.url = argv[++i] || null;
    } else if (arg === '--out') {
      opts.out = argv[++i] || null;
    } else if (arg === '--viewports') {
      opts.viewports = argv[++i] || DEFAULT_VIEWPORTS;
    } else if (arg === '--mode') {
      opts.mode = argv[++i] || 'audit';
    } else if (arg === '--engine') {
      opts.engine = argv[++i] || 'chromium';
    } else if (arg === '--flow') {
      opts.flow = argv[++i] || null;
    } else if (arg === '--wait') {
      opts.wait = Math.max(0, parseInt(argv[++i] || '800', 10) || 800);
    } else if (arg === '--timeout') {
      opts.timeout = Math.max(1000, parseInt(argv[++i] || '30000', 10) || 30000);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function classifyTarget(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid --url: "${rawUrl}"`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}" (expected http: or https:)`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.endsWith('.localhost');
  return {
    parsed,
    targetClass: isLocal ? 'LOCAL' : 'NON-LOCAL',
  };
}

function redactUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    for (const k of Array.from(u.searchParams.keys())) {
      if (/(token|key|secret|auth|password|sig|jwt|session|cookie)/i.test(k)) {
        u.searchParams.set(k, '[REDACTED]');
      }
    }
    return u.toString();
  } catch {
    return String(rawUrl || '');
  }
}

function parseViewports(spec, mode) {
  const parts = spec.split(',').map((s) => s.trim()).filter(Boolean);
  const parsed = parts.map((p) => {
    const m = p.match(/^(\d+)x(\d+)$/i);
    if (!m) throw new Error(`Invalid viewport "${p}" (expected WxH like 390x844)`);
    return { width: parseInt(m[1], 10), height: parseInt(m[2], 10), label: `${m[1]}x${m[2]}` };
  });
  if (!parsed.length) throw new Error('No valid viewports provided');
  if (mode === 'inventory' && spec === DEFAULT_VIEWPORTS) {
    return [{ width: 1440, height: 900, label: '1440x900' }];
  }
  return parsed;
}

function getRealPaths() {
  const realScriptPath = fs.realpathSync(fileURLToPath(import.meta.url));
  const scriptDir = path.dirname(realScriptPath);
  const skillDir = path.resolve(scriptDir, '..');
  const repoRoot = path.resolve(skillDir, '..', '..');
  return { realScriptPath, scriptDir, skillDir, repoRoot };
}

function candidateNodeModulesDirs(repoRoot) {
  const dirs = [];
  const addIfExists = (d) => {
    if (d && fs.existsSync(d) && !dirs.includes(d)) dirs.push(d);
  };
  addIfExists(path.join(process.cwd(), 'node_modules'));
  addIfExists(path.join(repoRoot, 'node_modules'));
  if (process.env.NODE_PATH) {
    for (const p of process.env.NODE_PATH.split(path.delimiter)) addIfExists(p);
  }
  try {
    const globalRoot = execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    addIfExists(globalRoot);
  } catch {
    // ignore if npm is unavailable
  }
  return dirs;
}

async function resolvePackage(pkgName, repoRoot) {
  for (const nmDir of candidateNodeModulesDirs(repoRoot)) {
    const pkgJson = path.join(nmDir, pkgName, 'package.json');
    if (fs.existsSync(pkgJson)) {
      const req = createRequire(pkgJson);
      try {
        const entry = req.resolve(pkgName);
        const mod = await import(pathToFileURL(entry).href);
        return { mod: mod.default ?? mod, pkgDir: path.join(nmDir, pkgName), from: nmDir };
      } catch {
        // try next search root
      }
    }
  }
  try {
    const mod = await import(pkgName);
    return { mod: mod.default ?? mod, pkgDir: null, from: 'node-resolution' };
  } catch {
    return null;
  }
}

function resolveAxeSource(repoRoot) {
  for (const nmDir of candidateNodeModulesDirs(repoRoot)) {
    const minPath = path.join(nmDir, 'axe-core', 'axe.min.js');
    if (fs.existsSync(minPath)) {
      return { source: fs.readFileSync(minPath, 'utf8'), path: minPath };
    }
  }
  return null;
}

function buildContextOptions(vp, devices) {
  const { width, height } = vp;
  let profileName = 'desktop';
  let base = {};

  if (width === 360 && height === 800) {
    profileName = 'compact-mobile-android';
    base = devices?.['Pixel 7'] || {};
  } else if (width === 375 && height === 667) {
    profileName = 'compact-mobile-ios';
    base = devices?.['iPhone SE'] || {};
  } else if (width === 390 && height === 844) {
    profileName = 'standard-mobile-ios';
    base = devices?.['iPhone 14'] || {};
  } else if (width === 667 && height === 375) {
    profileName = 'mobile-landscape-ios';
    base = devices?.['iPhone SE landscape'] || devices?.['iPhone SE'] || {};
  } else if (width <= 480) {
    profileName = 'mobile-custom';
    base = devices?.['iPhone 14'] || {};
  } else if (width <= 1024 && height >= width) {
    profileName = 'tablet';
    base = devices?.['iPad (gen 7)'] || {};
  } else if (height <= 480 && width <= 932) {
    profileName = 'mobile-landscape-custom';
    base = devices?.['iPhone SE landscape'] || devices?.['iPhone SE'] || {};
  } else {
    profileName = 'desktop';
    base = devices?.['Desktop Chrome'] || {};
  }

  const { defaultBrowserType, ...safeBase } = base;
  const isTouchProfile = profileName !== 'desktop';
  const isMobileProfile = profileName.includes('mobile');

  return {
    profileName,
    isTouchProfile,
    contextOptions: {
      ...safeBase,
      viewport: { width, height },
      hasTouch: isTouchProfile ? true : Boolean(safeBase.hasTouch),
      isMobile: isMobileProfile ? true : Boolean(safeBase.isMobile),
      deviceScaleFactor: isMobileProfile ? (safeBase.deviceScaleFactor || 2) : (safeBase.deviceScaleFactor || 1),
      bypassCSP: false,
    },
  };
}

const INIT_TELEMETRY_SCRIPT = `
(() => {
  window.__uiUxVitals = { lcpMs: null, lcpElement: null, cls: 0 };
  window.__uiUxCspViolations = [];
  try {
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      const last = entries[entries.length - 1];
      if (last) {
        window.__uiUxVitals.lcpMs = Math.round(last.startTime);
        window.__uiUxVitals.lcpElement = last.element ? last.element.tagName.toLowerCase() : null;
      }
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.hadRecentInput) {
          window.__uiUxVitals.cls = Math.round((window.__uiUxVitals.cls + e.value) * 10000) / 10000;
        }
      }
    }).observe({ type: 'layout-shift', buffered: true });
  } catch {}
  document.addEventListener('securitypolicyviolation', (ev) => {
    window.__uiUxCspViolations.push({
      violatedDirective: ev.violatedDirective,
      effectiveDirective: ev.effectiveDirective,
      blockedURI: ev.blockedURI,
      sourceFile: ev.sourceFile,
      lineNumber: ev.lineNumber,
    });
  });
})();
`;

async function runAxeOnPage(page, axeSource, browser, contextOptions, url, timeout, waitMs) {
  if (!axeSource) {
    return {
      status: 'SKIPPED',
      reason: 'axe-core not installed',
      setupCommand: 'npm install -D axe-core',
      violations: [],
      incompleteCount: 0,
    };
  }

  const runEval = async (targetPage) => {
    const hasAxe = await targetPage.evaluate(() => Boolean(window.axe));
    if (!hasAxe) {
      await targetPage.evaluate(axeSource);
    }
    return targetPage.evaluate(async () => {
      const res = await window.axe.run(document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
      });
      return {
        violations: res.violations.map((v) => ({
          id: v.id,
          impact: v.impact,
          description: v.description,
          helpUrl: v.helpUrl,
          nodeCount: v.nodes.length,
          sampleTargets: v.nodes.slice(0, 3).map((n) => n.target.join(' ')),
        })),
        incompleteCount: res.incomplete.length,
      };
    });
  };

  try {
    const res = await runEval(page);
    return { status: 'OK', cspBypassUsed: false, ...res };
  } catch (err) {
    // Likely blocked by strict CSP (no unsafe-eval). Run in an isolated bypassCSP context
    // without touching or masking CSP telemetry on the primary audit context.
    let isoCtx = null;
    try {
      isoCtx = await browser.newContext({ ...contextOptions, bypassCSP: true });
      const isoPage = await isoCtx.newPage();
      await isoPage.goto(url, { waitUntil: 'domcontentloaded', timeout });
      await isoPage.waitForTimeout(Math.min(waitMs, 600));
      const res = await runEval(isoPage);
      return {
        status: 'OK',
        cspBypassUsed: true,
        note: 'Primary page CSP blocked eval; axe-core ran in an isolated bypassCSP context.',
        ...res,
      };
    } catch (isoErr) {
      return {
        status: 'INCONCLUSIVE',
        reason: `axe-core execution failed: ${isoErr.message || err.message}`,
        violations: [],
        incompleteCount: 0,
      };
    } finally {
      if (isoCtx) await isoCtx.close();
    }
  }
}

async function runKeyboardProbe(page) {
  const visited = [];
  let visibleFocusCount = 0;
  try {
    for (let i = 0; i < 8; i += 1) {
      await page.keyboard.press('Tab');
      const info = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body || el === document.documentElement) return null;
        const st = window.getComputedStyle(el);
        const outlineVisible = st.outlineStyle !== 'none' && parseFloat(st.outlineWidth) > 0;
        const shadowVisible = Boolean(st.boxShadow && st.boxShadow !== 'none');
        return {
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 40),
          hasFocusIndicator: outlineVisible || shadowVisible,
        };
      });
      if (!info) break;
      visited.push(info);
      if (info.hasFocusIndicator) visibleFocusCount += 1;
    }
    return {
      status: 'OK',
      tabStopsSampled: visited.length,
      visibleFocusCount,
      samples: visited,
    };
  } catch (err) {
    return { status: 'INCONCLUSIVE', reason: err.message, tabStopsSampled: visited.length, samples: visited };
  }
}

async function runFlowSteps(page, steps, { isTouchProfile, screenshotDir, vpLabel, expectedWidth, inPageScript }) {
  const results = [];
  for (let idx = 0; idx < steps.length; idx += 1) {
    const step = steps[idx];
    const entry = { index: idx, action: step.action, selector: step.selector || null, status: 'PASS' };
    try {
      if (step.action === 'tap' || step.action === 'click') {
        const loc = page.locator(step.selector).first();
        if (step.action === 'tap' && isTouchProfile) {
          await loc.tap({ timeout: step.timeout || 5000 });
        } else {
          await loc.click({ timeout: step.timeout || 5000 });
        }
      } else if (step.action === 'fill') {
        const loc = page.locator(step.selector).first();
        await loc.fill(String(step.value ?? ''), { timeout: step.timeout || 5000 });
        if (step.readBack !== false) {
          const actual = await loc.inputValue();
          entry.readBack = { expected: String(step.value ?? ''), actual, matched: actual === String(step.value ?? '') };
          if (!entry.readBack.matched) {
            entry.status = 'FAIL';
            entry.error = `Read-back mismatch: expected "${entry.readBack.expected}", got "${actual}"`;
          }
        }
      } else if (step.action === 'press') {
        if (step.selector) {
          await page.locator(step.selector).first().press(step.key, { timeout: step.timeout || 5000 });
        } else {
          await page.keyboard.press(step.key);
        }
      } else if (step.action === 'wait') {
        await page.waitForTimeout(Number(step.ms || 300));
      } else if (step.action === 'assertVisible') {
        await page.locator(step.selector).first().waitFor({ state: 'visible', timeout: step.timeout || 5000 });
      } else if (step.action === 'runChecks') {
        const hasFn = await page.evaluate(() => typeof window.__uiUxAuditRun === 'function');
        if (!hasFn) {
          await page.evaluate(inPageScript);
        }
        const checks = await page.evaluate((ew) => window.__uiUxAuditRun({ expectedWidth: ew }), expectedWidth);
        entry.label = step.label || `step-${idx}`;
        entry.checkSummary = {
          overflowPx: checks.overflow.overflowPx,
          smallTouchTargets: checks.smallTouchTargets.count,
          tightTapSpacing: checks.smallTouchTargets.tightSpacingCount,
          floatingOverlaps: checks.floatingOverlaps.count,
          clippedText: checks.clippedText.count,
          modalScrollTraps: checks.mobileCssGuardrails.modalScrollTraps.length,
        };
      } else if (step.action === 'screenshot') {
        const safeName = String(step.name || `step-${idx}`).replace(/[^a-zA-Z0-9_-]/g, '-');
        const shotPath = path.join(screenshotDir, `${vpLabel}-${safeName}.jpg`);
        await page.screenshot({ path: shotPath, type: 'jpeg', quality: 65 });
        entry.screenshot = shotPath;
      } else {
        entry.status = 'SKIPPED';
        entry.error = `Unknown flow action: ${step.action}`;
      }
    } catch (err) {
      entry.status = step.optional ? 'SKIPPED' : 'FAIL';
      entry.error = err.message;
    }
    results.push(entry);
  }
  return results;
}

function emitSkipped(payload) {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(2);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}\n\nRun with --help for usage.`);
    process.exit(1);
  }

  if (opts.help) {
    console.log(HELP_TEXT);
    process.exit(0);
  }

  if (!opts.url) {
    console.error('Error: --url <url> is required.\n\nRun with --help for usage.');
    process.exit(1);
  }

  if (!['inventory', 'audit'].includes(opts.mode)) {
    console.error(`Error: Invalid --mode "${opts.mode}" (expected inventory or audit).`);
    process.exit(1);
  }

  if (!['chromium', 'webkit'].includes(opts.engine)) {
    console.error(`Error: Invalid --engine "${opts.engine}" (expected chromium or webkit).`);
    process.exit(1);
  }

  const { targetClass } = classifyTarget(opts.url);
  if (opts.flow && targetClass === 'NON-LOCAL' && !opts.allowNonLocalFlow) {
    console.error('Safety gate: --flow on a NON-LOCAL URL requires explicit user consent and --allow-non-local-flow.');
    process.exit(1);
  }

  let flowSteps = null;
  if (opts.flow) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(opts.flow), 'utf8'));
    flowSteps = Array.isArray(raw) ? raw : raw.steps;
    if (!Array.isArray(flowSteps)) {
      console.error('Error: --flow JSON must be an array of steps or an object with a "steps" array.');
      process.exit(1);
    }
  }

  const viewports = parseViewports(opts.viewports, opts.mode);
  const { scriptDir, repoRoot } = getRealPaths();
  const inPageScriptPath = path.join(scriptDir, 'in-page-checks.js');
  const inPageScript = fs.readFileSync(inPageScriptPath, 'utf8');

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.resolve(opts.out || path.join('.audit-artifacts', timestamp));
  const screenshotDir = path.join(outDir, 'screenshots');

  const pwPkg = (await resolvePackage('playwright', repoRoot)) || (await resolvePackage('playwright-core', repoRoot));
  if (!pwPkg) {
    emitSkipped({
      status: 'SKIPPED',
      reason: 'Playwright is not installed in CWD, skill repo root, or global node_modules.',
      installCommands: [
        'npm install -D playwright axe-core',
        'npx playwright install chromium',
      ],
      fallbackDriver: `Use playwright-cli or a connected Browser MCP and evaluate ${inPageScriptPath}`,
    });
  }

  const pw = pwPkg.mod;
  const browserType = pw[opts.engine];
  if (!browserType) {
    emitSkipped({
      status: 'SKIPPED',
      reason: `Playwright engine "${opts.engine}" is not exposed by installed playwright package.`,
      installCommands: [`npx playwright install ${opts.engine}`],
    });
  }

  let browser;
  try {
    browser = await browserType.launch({ headless: !opts.headed });
  } catch (err) {
    const msg = String(err?.message || err);
    if (/Executable doesn't exist|Failed to launch|Please run the following command/i.test(msg)) {
      emitSkipped({
        status: 'SKIPPED',
        engine: opts.engine,
        reason: `Playwright ${opts.engine} browser binary is missing or cannot launch.`,
        detail: msg.split('\n')[0],
        installCommands: [`npx playwright install ${opts.engine}`],
        fallbackDriver: `Use --engine chromium or a connected Browser MCP with ${inPageScriptPath}`,
      });
    }
    throw err;
  }

  fs.mkdirSync(screenshotDir, { recursive: true });
  const axeResolved = resolveAxeSource(repoRoot);

  const report = {
    meta: {
      tool: 'ui-ux-auditor/dom-inspector',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
      url: redactUrl(opts.url),
      targetClass,
      mode: opts.mode,
      engine: opts.engine,
      playwrightFrom: pwPkg.from,
      axeStatus: axeResolved ? 'AVAILABLE' : 'SKIPPED',
      outDir,
    },
    viewports: [],
  };

  try {
    for (const vp of viewports) {
      const { profileName, isTouchProfile, contextOptions } = buildContextOptions(vp, pw.devices);
      const context = await browser.newContext(contextOptions);
      await context.addInitScript(INIT_TELEMETRY_SCRIPT);
      const page = await context.newPage();

      const consoleErrors = [];
      const consoleWarnings = [];
      const pageErrors = [];
      const failedRequests = [];

      page.on('console', (msg) => {
        const type = msg.type();
        const text = msg.text().slice(0, 300);
        if (type === 'error' && consoleErrors.length < 30) consoleErrors.push(text);
        if (type === 'warning' && consoleWarnings.length < 20) consoleWarnings.push(text);
      });
      page.on('pageerror', (err) => {
        if (pageErrors.length < 20) pageErrors.push(String(err?.message || err).slice(0, 300));
      });
      page.on('response', (res) => {
        if (res.status() >= 400 && failedRequests.length < 30) {
          failedRequests.push({ status: res.status(), method: res.request().method(), url: redactUrl(res.url()) });
        }
      });
      page.on('requestfailed', (req) => {
        if (failedRequests.length < 30) {
          failedRequests.push({
            status: 'FAILED',
            method: req.method(),
            url: redactUrl(req.url()),
            reason: req.failure()?.errorText || 'network error',
          });
        }
      });

      let navigationError = null;
      let httpStatus = null;
      try {
        const resp = await page.goto(opts.url, { waitUntil: 'domcontentloaded', timeout: opts.timeout });
        httpStatus = resp ? resp.status() : null;
        await page.waitForLoadState('networkidle', { timeout: Math.min(opts.timeout, 5000) }).catch(() => {});
        await page.waitForTimeout(opts.wait);
      } catch (err) {
        navigationError = err.message;
      }

      if (navigationError) {
        report.viewports.push({
          label: vp.label,
          profileName,
          status: 'FAIL',
          navigationError,
        });
        await context.close();
        continue;
      }

      await page.evaluate(inPageScript);
      const checks = await page.evaluate((ew) => window.__uiUxAuditRun({ expectedWidth: ew }), vp.width);

      const cspViolations = await page.evaluate(() => window.__uiUxCspViolations || []);

      let screenshotPath = null;
      if (opts.mode === 'audit') {
        screenshotPath = path.join(screenshotDir, `${vp.label}.jpg`);
        await page.screenshot({ path: screenshotPath, type: 'jpeg', quality: 65 });
      }

      let axe = { status: 'SKIPPED', reason: 'Skipped in inventory mode', violations: [], incompleteCount: 0 };
      if (opts.mode === 'audit') {
        axe = await runAxeOnPage(page, axeResolved?.source || null, browser, contextOptions, opts.url, opts.timeout, opts.wait);
      }

      let keyboardProbe = null;
      if (opts.mode === 'audit' && profileName === 'desktop') {
        keyboardProbe = await runKeyboardProbe(page);
      }

      let flowResults = null;
      if (flowSteps) {
        flowResults = await runFlowSteps(page, flowSteps, {
          isTouchProfile,
          screenshotDir,
          vpLabel: vp.label,
          expectedWidth: vp.width,
          inPageScript,
        });
      }

      report.viewports.push({
        label: vp.label,
        profileName,
        status: 'OK',
        httpStatus,
        emulation: {
          viewport: contextOptions.viewport,
          isMobile: contextOptions.isMobile,
          hasTouch: contextOptions.hasTouch,
          deviceScaleFactor: contextOptions.deviceScaleFactor,
        },
        screenshot: screenshotPath,
        telemetry: {
          consoleErrors,
          consoleWarnings,
          pageErrors,
          cspViolations,
          failedRequests,
        },
        checks,
        axe,
        keyboardProbe,
        flowResults,
      });

      await context.close();
    }
  } finally {
    await browser.close();
  }

  const auditDataPath = path.join(outDir, 'audit-data.json');
  fs.writeFileSync(auditDataPath, JSON.stringify(report, null, 2), 'utf8');

  // Compact stdout summary for low-token agent consumption
  const summary = {
    status: 'OK',
    targetClass,
    mode: opts.mode,
    engine: opts.engine,
    auditDataPath,
    viewports: report.viewports.map((v) => {
      if (v.status !== 'OK') {
        return { label: v.label, profileName: v.profileName, status: v.status, error: v.navigationError };
      }
      return {
        label: v.label,
        profileName: v.profileName,
        httpStatus: v.httpStatus,
        screenshot: v.screenshot,
        overflowPx: v.checks.overflow.overflowPx,
        interactiveVisible: v.checks.interactiveInventory.totalVisible,
        interactiveClasses: v.checks.interactiveInventory.uniqueClassCount,
        smallTouchTargets: v.checks.smallTouchTargets.count,
        tightTapSpacing: v.checks.smallTouchTargets.tightSpacingCount,
        floatingOverlaps: v.checks.floatingOverlaps.count,
        clippedText: v.checks.clippedText.count,
        smallInputs: v.checks.smallInputs.count,
        mobileGuardrails: {
          viewportHeightTraps: v.checks.mobileCssGuardrails.viewportHeightTraps.length,
          safeAreaGaps: v.checks.mobileCssGuardrails.safeAreaGaps.length,
          modalScrollTraps: v.checks.mobileCssGuardrails.modalScrollTraps.length,
          hoverOnlyDisclosures: v.checks.mobileCssGuardrails.hoverOnlyDisclosures.length,
        },
        a11yBasics: {
          missingNames: v.checks.a11yBasics.missingAccessibleNames.length,
          brokenLabels: v.checks.a11yBasics.brokenFormLabels.length,
          headingIssues: v.checks.a11yBasics.headingIssues.length,
          contrastFlags: v.checks.a11yBasics.contrastFlags.length,
          colorSchemeMismatch: Boolean(v.checks.a11yBasics.colorSchemeMismatch),
        },
        axe: {
          status: v.axe.status,
          violations: v.axe.violations.length,
          cspBypassUsed: Boolean(v.axe.cspBypassUsed),
        },
        telemetry: {
          consoleErrors: v.telemetry.consoleErrors.length,
          pageErrors: v.telemetry.pageErrors.length,
          cspViolations: v.telemetry.cspViolations.length,
          failedRequests: v.telemetry.failedRequests.length,
        },
        webVitals: {
          lcpMs: v.checks.webVitals.lcpMs,
          cls: v.checks.webVitals.cls,
        },
        flowFailures: v.flowResults ? v.flowResults.filter((s) => s.status === 'FAIL').length : 0,
      };
    }),
  };

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(`Fatal error: ${err?.message || err}`);
  process.exit(1);
});
