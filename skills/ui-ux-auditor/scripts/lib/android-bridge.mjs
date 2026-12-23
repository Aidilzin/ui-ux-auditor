/**
 * Tier 3: real Android Chrome (USB phone or AVD emulator) over the Chrome DevTools Protocol.
 *
 *   --android [--serial <id>]  adb bridge: detect the device, `adb reverse tcp:<port> tcp:<port>` for loopback targets
 *                              (the phone keeps http://localhost:<port> as a secure context), `adb forward
 *                              tcp:<local> localabstract:chrome_devtools_remote`, verify /json/version, connectOverCDP.
 *   --cdp <url>                connect directly to a CDP endpoint (no adb). With --android, the URL's port is the
 *                              local forward port.
 *
 * Every adb rule this module creates is removed again: in close(), on setup failure, and on process exit / SIGINT /
 * SIGTERM. The external browser is never closed: only the pages/contexts we created are, then we disconnect.
 *
 * Fully dependency-injected (exec, fetchImpl, chromium.connectOverCDP, proc, sleep) so the lifecycle is unit-testable
 * without a phone.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { classifyTarget, isLoopbackHost, redactUrl, targetPort } from './target.mjs';

export const DEFAULT_CDP_PORT = 9222;
export const DEVTOOLS_SOCKET = 'localabstract:chrome_devtools_remote';

export const ANDROID_GUIDE = [
  'Install Android SDK platform-tools (adb) and put it on PATH, or set ADB=<full path to adb>: https://developer.android.com/tools/releases/platform-tools',
  'Start an emulator (Android Studio > Device Manager, or `emulator -avd <name>`), or connect a phone by USB with Developer options > USB debugging on, and accept the "Allow USB debugging" prompt',
  'Check `adb devices`: the device must be listed with state "device" (not "unauthorized"/"offline")',
  'Open Chrome on the device and keep it unlocked; it then exposes chrome_devtools_remote (verify with chrome://inspect on the desktop)',
  'Re-run with --android (add --serial <id> when several devices are attached), or --cdp <url> for an endpoint you forwarded yourself',
];

export class AndroidBridgeError extends Error {
  constructor(code, message, guidance = ANDROID_GUIDE) {
    super(message);
    this.name = 'AndroidBridgeError';
    this.code = code;
    this.guidance = guidance;
  }
}

/** Human-readable error + numbered setup steps (what the scripts print). */
export function formatBridgeError(err) {
  if (!(err instanceof AndroidBridgeError)) return String(err?.message || err);
  return `${err.message}\nAndroid setup:\n${err.guidance.map((g, i) => `  ${i + 1}. ${g}`).join('\n')}`;
}

/** adb executable: $ADB, else <ANDROID_HOME|ANDROID_SDK_ROOT>/platform-tools/adb if present, else `adb` on PATH. */
export function adbPath(env = process.env, existsSync = fs.existsSync) {
  if (env.ADB) return env.ADB;
  for (const root of [env.ANDROID_HOME, env.ANDROID_SDK_ROOT].filter(Boolean)) {
    const p = path.join(root, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
    if (existsSync(p)) return p;
  }
  return 'adb';
}

/** Default runner: synchronous execFile (sync so exit-hook cleanup can still run). Returns stdout. */
export function defaultExec(file, args, opts = {}) {
  return execFileSync(file, args, { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...opts });
}

/** Parse `adb devices [-l]` output → [{ serial, state, model?, product?, device?, transportId? }]. */
export function parseAdbDevices(stdout) {
  const out = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^List of devices/i.test(line) || line.startsWith('*') || /^adb server/i.test(line)) continue;
    const [serial, state, ...rest] = line.split(/\s+/);
    if (!serial || !state) continue;
    const d = { serial, state };
    for (const kv of rest) {
      const m = kv.match(/^(model|product|device|transport_id|usb):(.+)$/);
      if (m) d[m[1] === 'transport_id' ? 'transportId' : m[1]] = m[2];
    }
    out.push(d);
  }
  return out;
}

const stateHelp = (d) => (d.state === 'unauthorized'
  ? `device ${d.serial} is unauthorized: unlock it and accept the "Allow USB debugging" prompt (or run \`adb kill-server\` and reconnect)`
  : `device ${d.serial} is ${d.state}: reconnect the cable / restart the emulator, then check \`adb devices\``);

/** Choose the device: --serial must exist and be ready; otherwise exactly one ready device. Throws AndroidBridgeError. */
export function pickDevice(devices, serial = null) {
  if (serial) {
    const d = devices.find((x) => x.serial === serial);
    if (!d) throw new AndroidBridgeError('device-not-found', `adb device ${JSON.stringify(serial)} not found (attached: ${devices.map((x) => `${x.serial} [${x.state}]`).join(', ') || 'none'})`);
    if (d.state !== 'device') throw new AndroidBridgeError(`device-${d.state}`, stateHelp(d));
    return d;
  }
  const ready = devices.filter((d) => d.state === 'device');
  if (ready.length === 1) return ready[0];
  if (ready.length > 1) throw new AndroidBridgeError('multiple-devices', `${ready.length} Android devices attached (${ready.map((d) => d.serial).join(', ')}): pass --serial <id>`);
  const notReady = devices.find((d) => d.state !== 'device');
  if (notReady) throw new AndroidBridgeError(`device-${notReady.state}`, stateHelp(notReady));
  throw new AndroidBridgeError('no-device', 'no Android device or emulator attached (`adb devices` lists none)');
}

/**
 * Does the target need `adb reverse`? Only loopback hosts (localhost / 127.x / ::1 / *.localhost) the phone would
 * otherwise resolve to itself. Uses classifyTarget so UI_AUDIT_FORCE_NON_LOCAL=1 also disables it.
 * @returns {{ needed: boolean, port: number|null, reason: string }}
 */
export function reversePlan(url) {
  const t = classifyTarget(url);
  if (t.kind !== 'LOCAL') return { needed: false, port: null, reason: `NON-LOCAL target (${t.reason}): the device reaches it directly` };
  if (t.host === 'file') return { needed: false, port: null, reason: 'file: URL: not reachable from the device' };
  if (!isLoopbackHost(t.host)) return { needed: false, port: null, reason: `${t.host} is not loopback: make it resolvable from the device (adb reverse covers localhost only)` };
  const port = targetPort(url);
  return port ? { needed: true, port, reason: `loopback ${t.host}:${port}` } : { needed: false, port: null, reason: 'no TCP port' };
}

/**
 * Resolve a CDP endpoint. `cdp` may be null (→ http://127.0.0.1:<defaultPort>), an http(s) URL, a ws(s)
 * browser URL, or a bare port ("9333" / ":9333").
 * @returns {{ httpBase: string, wsUrl: string|null, port: number, host: string }}
 */
export function cdpEndpoint(cdp, defaultPort = DEFAULT_CDP_PORT) {
  if (cdp === null || cdp === undefined || cdp === '') return { httpBase: `http://127.0.0.1:${defaultPort}`, wsUrl: null, port: defaultPort, host: '127.0.0.1' };
  const bare = String(cdp).match(/^:?(\d{2,5})$/);
  if (bare) return { httpBase: `http://127.0.0.1:${bare[1]}`, wsUrl: null, port: Number(bare[1]), host: '127.0.0.1' };
  let u;
  try { u = new URL(cdp); } catch { throw new AndroidBridgeError('bad-cdp-url', `--cdp ${JSON.stringify(cdp)} is not a URL (e.g. http://127.0.0.1:9222 or ws://127.0.0.1:9222/devtools/browser/<id>)`); }
  if (!/^(https?|wss?):$/.test(u.protocol)) throw new AndroidBridgeError('bad-cdp-url', `--cdp must be http(s):// or ws(s):// (got ${u.protocol})`);
  const secure = u.protocol === 'https:' || u.protocol === 'wss:';
  const port = Number(u.port) || (secure ? 443 : 80);
  const httpBase = `${secure ? 'https' : 'http'}://${u.host}`;
  const ws = u.protocol.startsWith('ws') ? u.toString() : null;
  return { httpBase, wsUrl: ws, port, host: u.hostname };
}

/** GET <httpBase>/json/version with retries. Throws AndroidBridgeError('cdp-unreachable'). */
export async function verifyCdp(httpBase, { fetchImpl = globalThis.fetch, retries = 4, delayMs = 500, timeoutMs = 3000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), hint = '' } = {}) {
  let last = 'no response';
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetchImpl(`${httpBase}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) {
        const json = await res.json();
        if (json && (json.webSocketDebuggerUrl || json.Browser)) return json;
        last = 'unexpected /json/version payload';
      } else last = `HTTP ${res.status}`;
    } catch (err) {
      last = err.cause?.code || err.message;
    }
    if (i < retries - 1) await sleep(delayMs);
  }
  throw new AndroidBridgeError('cdp-unreachable', `Chrome DevTools endpoint ${httpBase}/json/version is unreachable (${last})${hint}`);
}

/**
 * Open the device bridge.
 * @param {object} o
 * @param {string} o.url            audit target (decides adb reverse)
 * @param {boolean} [o.android]     use adb
 * @param {string|null} [o.cdp]     CDP URL (standalone, or local forward port with --android)
 * @param {string|null} [o.serial]  adb serial
 * @param {{ connectOverCDP: Function }} o.chromium
 * @param {Function} [o.exec]       (file, args) => stdout (sync or async)
 * @param {Function} [o.fetchImpl]
 * @param {string} [o.adb]          adb executable
 * @param {Function} [o.log]
 * @param {object|false} [o.proc]   process-like EventEmitter for exit/SIGINT/SIGTERM hooks; false = no hooks
 * @returns {Promise<object>} bridge: { engine, mode, serial, device, cdpUrl, httpBase, version, browser, context,
 *   rules, reverse, newPage(), close(), cleanup() }
 */
export async function openDeviceBridge({
  url, android = false, cdp = null, serial = null, chromium, exec = defaultExec, fetchImpl = globalThis.fetch,
  adb = adbPath(), log = () => {}, proc = process, verify = {},
} = {}) {
  if (!android && !cdp) throw new AndroidBridgeError('no-device-mode', 'device bridge needs --android or --cdp <url>');
  if (!chromium?.connectOverCDP) throw new AndroidBridgeError('no-chromium', 'playwright chromium.connectOverCDP is unavailable');
  const rules = []; // { kind: 'forward'|'reverse', spec }
  const pending = [];
  let cleaned = false;
  const hooks = [];

  const runAdb = (args) => exec(adb, serial && !args.includes('-s') ? ['-s', serial, ...args] : args);
  const cleanup = () => {
    if (cleaned) return Promise.all(pending);
    cleaned = true;
    for (const [ev, fn] of hooks) proc?.removeListener?.(ev, fn);
    for (const r of rules.splice(0).reverse()) {
      try {
        const res = runAdb([r.kind, '--remove', r.spec]);
        if (res && typeof res.then === 'function') pending.push(res.catch(() => {}));
      } catch { /* rule already gone / device unplugged */ }
    }
    return Promise.all(pending);
  };
  if (proc && typeof proc.on === 'function') {
    const onExit = () => { cleanup(); };
    const onSignal = (sig) => { cleanup(); proc.exit?.(sig === 'SIGTERM' ? 143 : 130); };
    for (const [ev, fn] of [['exit', onExit], ['SIGINT', onSignal], ['SIGTERM', onSignal]]) { proc.on(ev, fn); hooks.push([ev, fn]); }
  }

  const ep = cdpEndpoint(cdp, DEFAULT_CDP_PORT);
  let device = null, reverse = null, cdpUrl, httpBase;
  try {
    if (android) {
      try {
        await exec(adb, ['version']);
      } catch (err) {
        const missing = err?.code === 'ENOENT' || /ENOENT|not recognized|not found/i.test(String(err?.message));
        throw new AndroidBridgeError(missing ? 'adb-missing' : 'adb-failed', missing ? `adb not found (${adb})` : `adb failed: ${String(err?.message).split('\n')[0]}`);
      }
      const list = parseAdbDevices(await exec(adb, ['devices', '-l']));
      device = pickDevice(list, serial);
      serial = device.serial;
      log(`Android device ${serial}${device.model ? ` (${device.model})` : ''}`);
      const rp = reversePlan(url);
      if (rp.needed) {
        try {
          await runAdb(['reverse', `tcp:${rp.port}`, `tcp:${rp.port}`]);
        } catch (err) {
          throw new AndroidBridgeError('adb-reverse-failed', `adb reverse tcp:${rp.port} tcp:${rp.port} failed: ${String(err?.message).split('\n')[0]}`);
        }
        rules.push({ kind: 'reverse', spec: `tcp:${rp.port}` });
        reverse = { port: rp.port };
        log(`adb reverse tcp:${rp.port} tcp:${rp.port} (device localhost:${rp.port} → this machine)`);
      } else {
        log(`adb reverse not needed: ${rp.reason}`);
      }
      const localPort = ep.port;
      try {
        await runAdb(['forward', `tcp:${localPort}`, DEVTOOLS_SOCKET]);
      } catch (err) {
        throw new AndroidBridgeError('adb-forward-failed', `adb forward tcp:${localPort} ${DEVTOOLS_SOCKET} failed (port in use? pass --cdp http://127.0.0.1:<free port>): ${String(err?.message).split('\n')[0]}`);
      }
      rules.push({ kind: 'forward', spec: `tcp:${localPort}` });
      log(`adb forward tcp:${localPort} ${DEVTOOLS_SOCKET}`);
      httpBase = `http://127.0.0.1:${localPort}`;
      cdpUrl = httpBase;
    } else {
      httpBase = ep.httpBase;
      cdpUrl = ep.wsUrl || ep.httpBase;
    }
    const version = ep.wsUrl && !android ? null : await verifyCdp(httpBase, {
      fetchImpl, ...verify,
      hint: android ? ': open Chrome on the device (unlocked, in the foreground) and retry' : ': is Chrome running with --remote-debugging-port, or the port forwarded?',
    });
    let browser;
    try {
      browser = await chromium.connectOverCDP(cdpUrl);
    } catch (err) {
      throw new AndroidBridgeError('cdp-connect-failed', `connectOverCDP(${redactUrl(cdpUrl)}) failed: ${String(err?.message).split('\n')[0]}`);
    }
    const createdContexts = [];
    let context = browser.contexts()[0];
    if (!context) { context = await browser.newContext(); createdContexts.push(context); }
    const pages = new Set();
    let closed = false;
    return {
      engine: 'android-cdp', mode: android ? 'adb' : 'cdp', serial, device, cdpUrl, httpBase, version, browser, context, reverse,
      get rules() { return rules.map((r) => `${r.kind} ${r.spec}`); },
      /** New tab in the device's browser context; tracked so close() only closes what we opened. */
      async newPage() {
        const page = await context.newPage();
        pages.add(page);
        page.once('close', () => pages.delete(page));
        return page;
      },
      async closePage(page) { pages.delete(page); await page.close().catch(() => {}); },
      /** Close our pages/contexts, disconnect (never kills the external Chrome), remove adb rules. Idempotent. */
      async close() {
        if (closed) return cleanup();
        closed = true;
        try {
          for (const p of [...pages]) await p.close().catch(() => {});
          for (const c of createdContexts) await c.close().catch(() => {});
          // For a connectOverCDP browser, close() only disconnects this client (Playwright docs: "connected to").
          await browser.close().catch(() => {});
        } finally {
          await cleanup();
        }
      },
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/** Preflight probe: adb + one ready device (no rules created). Returns { ok, device?, error? }. */
export async function checkAndroidDevice({ serial = null, exec = defaultExec, adb = adbPath() } = {}) {
  try {
    try { await exec(adb, ['version']); } catch (err) {
      const missing = err?.code === 'ENOENT' || /ENOENT|not recognized|not found/i.test(String(err?.message));
      throw new AndroidBridgeError(missing ? 'adb-missing' : 'adb-failed', missing ? `adb not found (${adb})` : `adb failed: ${String(err?.message).split('\n')[0]}`);
    }
    const device = pickDevice(parseAdbDevices(await exec(adb, ['devices', '-l'])), serial);
    return { ok: true, device };
  } catch (err) {
    return { ok: false, error: err };
  }
}
