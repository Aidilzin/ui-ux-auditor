import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SKILL = path.join(REPO, 'skills', 'ui-ux-auditor');
export const SCRIPTS = path.join(SKILL, 'scripts');
export const FIXTURES = path.join(REPO, 'test', 'fixtures');

/** Fresh temp "target project" directory. */
export async function tmpProject() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'uiaudit-'));
}

/** Run a skill script with cwd + UI_AUDIT_ROOT = project. Returns {code, stdout, stderr, json}. */
export function run(script, args = [], { cwd, input, env = {}, timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, UI_AUDIT_ROOT: cwd, ...env };
    delete childEnv.CLAUDE_PROJECT_DIR;
    const child = spawn(process.execPath, [path.join(SCRIPTS, script), ...args], { cwd, env: childEnv });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${script} timed out`)); }, timeout);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => {
      clearTimeout(timer);
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* not JSON */ }
      resolve({ code, stdout, stderr, json });
    });
    if (input !== undefined) child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
    else child.stdin.end();
  });
}

export async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2));
}

export const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf-8'));
export const exists = (p) => fs.access(p).then(() => true, () => false);

export async function startSession(dir, { hoursAgo = 0, sourceEdits = 0 } = {}) {
  const startedAt = new Date(Date.now() - hoursAgo * 3600_000).toISOString();
  await writeJson(path.join(dir, '.audit', 'session.json'), { url: 'http://localhost:1', startedAt, sourceEdits });
}

export function minimalDiagnosis(defects = []) {
  return {
    generatedAt: new Date().toISOString(),
    inputs: { probe: '.audit/artifacts/latest/probe.json', static: null, critic: null },
    baselineScore: 50,
    scoreDelta: 0,
    unifiedScore: { score100: 50, score4: 2, evidenceCount: defects.length, confidence: 0.75 },
    counts: {},
    defects,
  };
}

/** Static file server for fixtures. `/api/geo` and `/api/list` return objects; other `/api/*` a JSON list. */
export function serveFixtures() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://x');
      const OBJECT_APIS = {
        '/api/geo': { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { name: 'Alpha' } }] },
        '/api/list': { meta: { total: 2, tags: ['x'] }, items: [{ name: 'Alpha' }, { name: 'Beta' }] },
      };
      if (OBJECT_APIS[url.pathname]) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(OBJECT_APIS[url.pathname]));
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ name: 'Alpha' }, { name: 'Beta' }]));
        return;
      }
      const file = path.join(FIXTURES, path.basename(url.pathname) || 'good-page.html');
      try {
        const body = await fs.readFile(file);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(body);
      } catch {
        res.writeHead(404); res.end('not found');
      }
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}
