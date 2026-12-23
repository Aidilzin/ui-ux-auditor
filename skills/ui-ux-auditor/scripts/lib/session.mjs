/**
 * Shared audit-session + path helpers.
 * Used by preflight.mjs, gate-check.mjs, static-slop-scan.mjs (--from-hook), score-evidence.mjs, set-status.mjs.
 *
 * Root resolution: UI_AUDIT_ROOT > CLAUDE_PROJECT_DIR > process.cwd().
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // sessions auto-expire after 12h (crash recovery)
/** Target audiences (preflight --audience); score-evidence.mjs calibrates CX-* severities by it. */
export const AUDIENCES = ['general-public', 'prosumer', 'technical-specialist'];
/**
 * Mobile runtime engine (--mobile-engine on preflight / probe-matrix / smoke-spec; persisted as session.mobileEngine).
 *   chromium: every viewport on Chromium (default) · webkit: mobile viewports on WebKit (iPhone Safari profile)
 *   both: Chromium everywhere + an extra `mobile-webkit` viewport. Missing WebKit degrades to Chromium.
 */
export const MOBILE_ENGINES = ['chromium', 'webkit', 'both'];

export function projectRoot() {
  return path.resolve(process.env.UI_AUDIT_ROOT || process.env.CLAUDE_PROJECT_DIR || process.cwd());
}

export const auditPath = (...segs) => path.join(projectRoot(), '.audit', ...segs);

export const PATHS = {
  get session() { return auditPath('session.json'); },
  get diagnosis() { return auditPath('diagnosis.json'); },
  get stateMatrix() { return auditPath('state-matrix.json'); },
  get latest() { return auditPath('artifacts', 'latest'); },
  get baseline() { return auditPath('artifacts', 'baseline'); },
  get archive() { return auditPath('archive'); },
};

export const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Exact escape-hatch command, relative to the project root when possible. */
export function escapeHatch() {
  const script = path.join(SKILL_DIR, 'scripts', 'preflight.mjs');
  const rel = path.relative(projectRoot(), script);
  const shown = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : script;
  return `node "${shown.replaceAll('\\', '/')}" --end --force`;
}

export async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf-8'));
  } catch {
    return null;
  }
}

export async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2) + '\n');
}

export const exists = (p) => fs.access(p).then(() => true, () => false);

/**
 * @returns {Promise<{exists:boolean, active:boolean, expired:boolean, data:object|null}>}
 */
export async function readSession(now = Date.now()) {
  const data = await readJson(PATHS.session);
  if (!data) return { exists: false, active: false, expired: false, data: null };
  const started = Date.parse(data.startedAt);
  const expired = !Number.isFinite(started) || now - started > SESSION_TTL_MS;
  return { exists: true, active: !expired, expired, data };
}

export async function isSessionActive() {
  return (await readSession()).active;
}

export async function writeSession(data) {
  await writeJson(PATHS.session, data);
}

export async function endSession() {
  await fs.rm(PATHS.session, { force: true });
}

/** Increment the source-edit counter (closure is only enforced once source edits begin). */
export async function recordSourceEdit() {
  const s = await readSession();
  if (!s.active) return;
  s.data.sourceEdits = (s.data.sourceEdits || 0) + 1;
  await writeSession(s.data);
}

/** Read the full stdin payload as JSON (hook mode). Returns {} on TTY / empty / invalid. */
export async function readStdinJson() {
  if (process.stdin.isTTY) return {};
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/** Project-relative POSIX path, or null when the path lies outside the project. */
export function toProjectRelative(p) {
  if (!p) return null;
  const root = projectRoot();
  const rel = path.relative(root, path.resolve(root, p)).replaceAll('\\', '/');
  if (rel.startsWith('../') || rel === '..' || path.isAbsolute(rel)) return null;
  return rel;
}
