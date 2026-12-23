#!/usr/bin/env node
/**
 * Phase 0 cross-platform pre-flight + audit-session lifecycle.
 *
 * Usage:
 *   node scripts/preflight.mjs <url> [--skip-deps] [--allow-non-local] [--audience <general-public|prosumer|technical-specialist>]
 *                                    [--mobile-engine <chromium|webkit|both>] [--android] [--cdp <url>] [--serial <device-id>]
 *                                                     Start (or resume) an audit session for <url>.
 *                                                     --audience (default general-public) calibrates the CX-* comprehension
 *                                                     findings in score-evidence.mjs; it can be changed on resume.
 *                                                     --mobile-engine (default chromium) selects chromium, webkit or both;
 *                                                     persisted in .audit/session.json as mobileEngine. Missing WebKit warns only.
 *                                                     --android / --cdp <url> / --serial <id> select Tier 3 Android Chrome over CDP.
 *                                                     NON-LOCAL hosts (not loopback / *.localhost / *.test)
 *                                                     get a read-only audit unless --allow-non-local is given
 *                                                     after explicit user consent.
 *   node scripts/preflight.mjs --end                  End the session; refuses (exit 2) while P0/P1 defects
 *                                                     or required UI states remain open.
 *   node scripts/preflight.mjs --end --force          Crash recovery: end the session unconditionally.
 *
 * Starting a NEW session (none active, or the previous one expired after 12h) archives the stale
 * diagnosis.json, state-matrix.json, stories.json, artifacts/baseline/ AND the whole artifacts/latest/ folder
 * (critic-evidence.json, stories-run.json, checkpoints/, captures) into .audit/archive/<timestamp>/ so a new audit
 * never scores or diffs against an old run. Resuming an active session archives nothing.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { AUDIENCES, MOBILE_ENGINES, PATHS, SKILL_DIR, auditPath, endSession, exists, projectRoot, readJson, readSession, writeJson, writeSession } from './lib/session.mjs';
import { closureProblems } from './lib/diagnosis.mjs';
import { classifyTarget, redactUrl } from './lib/target.mjs';
import { MOBILE_VALUE_FLAGS, parseMobileFlags, webkitInstallHint, webkitStatus } from './lib/mobile-runtime.mjs';
import { cdpEndpoint, checkAndroidDevice, formatBridgeError, verifyCdp } from './lib/android-bridge.mjs';

const log = (m) => console.log(`[preflight] ${m}`);

/**
 * Is `.audit` git-ignored? Asks git itself (`git check-ignore -q`), so nested .gitignore files, .git/info/exclude and
 * core.excludesFile all count. Not a repo or no git → fall back to a root .gitignore regex.
 * @returns {Promise<boolean|null>} true ignored, false not ignored
 */
async function auditIgnored(root) {
  const r = spawnSync('git', ['check-ignore', '-q', '.audit'], { cwd: root, encoding: 'utf8', timeout: 10000 });
  if (!r.error && r.status === 0) return true;
  if (!r.error && r.status === 1) return false;
  const gi = await fs.readFile(path.join(root, '.gitignore'), 'utf-8').catch(() => '');
  return /^\/?\.audit\/?$/m.test(gi);
}

async function checkDeps() {
  const req = createRequire(path.join(SKILL_DIR, 'package.json'));
  const missing = [];
  for (const mod of ['playwright', '@axe-core/playwright']) {
    try { req.resolve(mod); } catch { missing.push(mod); }
  }
  const fix = `cd "${SKILL_DIR}" && npm install && npx playwright install chromium`;
  if (missing.length) return `Missing dependencies (${missing.join(', ')}). Install with:\n  ${fix}`;
  try {
    const { chromium } = req('playwright');
    if (!(await exists(chromium.executablePath()))) return `Chromium is not installed for Playwright. Install with:\n  ${fix}`;
  } catch (err) {
    return `Playwright failed to load (${err.message}). Reinstall with:\n  ${fix}`;
  }
  return null;
}

async function checkWebkit() {
  const req = createRequire(path.join(SKILL_DIR, 'package.json'));
  try {
    const pw = req('playwright');
    return await webkitStatus(pw);
  } catch (err) {
    return { installed: false, executablePath: null, reason: err.message };
  }
}

async function checkReachable(url) {
  for (const method of ['HEAD', 'GET']) {
    try {
      const res = await fetch(url, { method, signal: AbortSignal.timeout(5000), redirect: 'follow' });
      if (res.status < 500) return null;
      if (method === 'GET') return `HTTP ${res.status}`;
    } catch (err) {
      if (method === 'GET') return err.cause?.code || err.message;
    }
  }
  return 'unreachable';
}

async function archiveStale() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(PATHS.archive, stamp);
  const moved = [];
  // stories.json and the last stories-run.json belong to the old session too: a stale run would inject
  // FLOW-READBACK defects into the new diagnosis.
  // The whole artifacts/latest/ folder goes too: a stale critic-evidence.json or stories-run.json would otherwise be
  // scored into the new diagnosis (critic items, FLOW-READBACK, checkpoint findings).
  const stale = [PATHS.diagnosis, PATHS.stateMatrix, PATHS.baseline, PATHS.session, auditPath('stories.json'), PATHS.latest];
  for (const src of stale) {
    if (!(await exists(src))) continue;
    await fs.mkdir(dest, { recursive: true });
    await fs.rename(src, path.join(dest, path.basename(src)));
    moved.push(path.basename(src));
  }
  return moved.length ? { dest, moved } : null;
}

async function seedStateMatrix(url) {
  if (await exists(PATHS.stateMatrix)) return false;
  const tpl = await readJson(path.join(SKILL_DIR, 'assets', 'state-matrix.template.json'));
  if (!tpl) return false;
  let route = '/';
  try { route = new URL(url).pathname || '/'; } catch { /* keep "/" */ }
  await writeJson(PATHS.stateMatrix, { ...tpl, route });
  return true;
}

async function end(force) {
  const s = await readSession();
  if (!s.exists) { log('No audit session to end.'); return 0; }
  if (!force) {
    const problems = await closureProblems({ ignoreEditCounter: true });
    if (problems.length) {
      console.error(`[preflight] REFUSED to end session:\n - ${problems.join('\n - ')}\nResolve, DEFER with set-status.mjs --rationale, or force (crash recovery only): --end --force`);
      return 2;
    }
  }
  await endSession();
  log(`Session ended${force ? ' (forced)' : ''}. Hooks are inert again.`);
  return 0;
}

async function start(url, skipDeps, allowNonLocal, audienceArg, mobileFlags) {
  log(`Project root: ${projectRoot()}`);
  const target = classifyTarget(url);
  log(`Target: ${target.kind} (${target.host}: ${target.reason})`);
  if (target.kind === 'NON-LOCAL') {
    if (allowNonLocal) {
      log('WARN: NON-LOCAL target with --allow-non-local: mocked API states and DOM stress run against it. Only with the user\'s explicit consent.');
    } else {
      log('WARN: NON-LOCAL target: read-only audit. Do not submit forms, click destructive or account controls, or run flows. ' +
        'probe-matrix.mjs skips its RTL mutation and mocked empty/500 states. Pass --allow-non-local to both scripts only after the user explicitly consents.');
    }
  }
  if (mobileFlags.cdp) {
    try {
      cdpEndpoint(mobileFlags.cdp);
    } catch (err) {
      console.error(`[preflight] ERROR: ${formatBridgeError(err)}`);
      return 1;
    }
  }
  if (!skipDeps) {
    const depErr = await checkDeps();
    if (depErr) { console.error(`[preflight] ERROR: ${depErr}`); return 1; }
    if (mobileFlags.android) {
      const dev = await checkAndroidDevice({ serial: mobileFlags.serial });
      if (!dev.ok) {
        console.error(`[preflight] ERROR: ${formatBridgeError(dev.error)}`);
        return 1;
      }
      log(`Android device ready: ${dev.device.serial}${dev.device.model ? ` (${dev.device.model})` : ''}`);
    } else if (mobileFlags.cdp) {
      const ep = cdpEndpoint(mobileFlags.cdp);
      if (!ep.wsUrl) {
        try {
          await verifyCdp(ep.httpBase, { retries: 1, hint: ': is Chrome running with --remote-debugging-port, or forwarded via adb?' });
        } catch (err) {
          console.error(`[preflight] ERROR: ${formatBridgeError(err)}`);
          return 1;
        }
      }
    }
  }
  const reach = await checkReachable(url);
  if (reach) { console.error(`[preflight] ERROR: ${redactUrl(url)} is unreachable (${reach}). Start the server first.`); return 1; }

  const s = await readSession();
  let audience;
  let mobileEngine;
  if (s.active) {
    log(`Resuming active session started ${s.data.startedAt} (url: ${redactUrl(s.data.url)}).`);
    audience = audienceArg || s.data.audience || 'general-public';
    mobileEngine = mobileFlags.explicit.mobileEngine
      ? mobileFlags.mobileEngine
      : (MOBILE_ENGINES.includes(s.data.mobileEngine) ? s.data.mobileEngine : 'chromium');
    const next = { url, target: target.kind, allowNonLocal, audience, mobileEngine };
    let changed = s.data.url !== url || s.data.target !== target.kind || !!s.data.allowNonLocal !== allowNonLocal ||
      s.data.audience !== audience || s.data.mobileEngine !== mobileEngine;
    if (mobileFlags.explicit.device) {
      const prevAndroid = !!s.data.android;
      const prevCdp = s.data.cdp ?? null;
      const prevSerial = s.data.serial ?? null;
      if (prevAndroid !== mobileFlags.android || prevCdp !== mobileFlags.cdp || prevSerial !== mobileFlags.serial) changed = true;
      delete s.data.android;
      delete s.data.cdp;
      delete s.data.serial;
      if (mobileFlags.android) next.android = true;
      if (mobileFlags.cdp) next.cdp = mobileFlags.cdp;
      if (mobileFlags.serial) next.serial = mobileFlags.serial;
    }
    if (changed) {
      Object.assign(s.data, next);
      await writeSession(s.data);
    }
  } else {
    const archived = await archiveStale();
    if (archived) log(`Archived stale ${archived.moved.join(', ')} → ${path.relative(projectRoot(), archived.dest)}`);
    audience = audienceArg || 'general-public';
    mobileEngine = mobileFlags.mobileEngine;
    const sessionDoc = {
      url, target: target.kind, allowNonLocal, audience, mobileEngine,
      ...(mobileFlags.android ? { android: true } : {}),
      ...(mobileFlags.cdp ? { cdp: mobileFlags.cdp } : {}),
      ...(mobileFlags.serial ? { serial: mobileFlags.serial } : {}),
      startedAt: new Date().toISOString(), skillDir: SKILL_DIR, sourceEdits: 0,
    };
    await writeSession(sessionDoc);
    log(`Started new audit session${s.expired ? ' (previous session had expired)' : ''}.`);
  }
  log(`Audience: ${audience}${audienceArg ? '' : ' (default; pass --audience general-public|prosumer|technical-specialist to change)'}. CX-* comprehension findings are calibrated to it.`);
  log(`Mobile engine: ${mobileEngine}${mobileFlags.explicit.mobileEngine ? '' : ' (default; pass --mobile-engine chromium|webkit|both to change)'}.`);

  if (mobileEngine === 'webkit' || mobileEngine === 'both') {
    const wk = await checkWebkit();
    if (!wk.installed) {
      log(`WARN: Playwright WebKit is not installed (${wk.reason || 'binary missing'}). probe-matrix.mjs and smoke-spec.mjs will degrade gracefully to Chromium. Install with:\n  ${webkitInstallHint(SKILL_DIR)}`);
    } else {
      log(`WebKit ready: ${wk.executablePath}`);
    }
  }

  await fs.mkdir(PATHS.latest, { recursive: true });
  await fs.access(PATHS.latest, fs.constants.W_OK);
  if (await seedStateMatrix(url)) log('Seeded .audit/state-matrix.json from assets/state-matrix.template.json (set "required" per route).');

  if (/:(3000|3001|4200|4321|5173|8000|8080|8081)(\/|$)/.test(url)) {
    log('WARN: Dev-server port detected. Use a local production build for perf/Lighthouse audits.');
  }
  const root = projectRoot();
  if (!(await exists(path.join(root, 'DESIGN.md'))) && !(await exists(path.join(root, '.interface-design', 'system.md')))) {
    log(`NOTE: No DESIGN.md. Bootstrap from assets/DESIGN.md.template, or extract tokens: npx dembrandt ${redactUrl(url)} --design-md --dark-mode`);
  }
  if (!(await auditIgnored(root))) log('NOTE: .audit/ is not git-ignored. Add ".audit/" to .gitignore (or .git/info/exclude).');
  log('OK');
  return 0;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--end')) return end(args.includes('--force'));
  const ai = args.indexOf('--audience');
  const audience = ai !== -1 ? args[ai + 1] : null;
  if (ai !== -1 && !AUDIENCES.includes(audience)) {
    console.error(`[preflight] ERROR: --audience must be one of ${AUDIENCES.join(', ')} (got ${JSON.stringify(audience ?? '')}).`);
    return 1;
  }
  const mobileFlags = parseMobileFlags(args);
  if (mobileFlags.error) {
    console.error(`[preflight] ERROR: ${mobileFlags.error}.`);
    return 1;
  }
  const valueFlags = ['--audience', ...MOBILE_VALUE_FLAGS];
  const url = args.find((a, i) => !a.startsWith('--') && !valueFlags.includes(args[i - 1]));
  if (!url) {
    console.error('Usage: node scripts/preflight.mjs <url> [--skip-deps] [--allow-non-local] [--audience general-public|prosumer|technical-specialist] [--mobile-engine chromium|webkit|both] [--android] [--cdp <url>] [--serial <device-id>] | --end [--force]');
    return 1;
  }
  return start(url, args.includes('--skip-deps'), args.includes('--allow-non-local'), audience, mobileFlags);
}

main().then((code) => process.exit(code ?? 0), (err) => {
  console.error(`[preflight] ERROR: ${err.message}`);
  process.exit(1);
});
