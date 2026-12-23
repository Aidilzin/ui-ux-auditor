/**
 * Optional project waivers: `<project root>/.audit-ignore.json`.
 *
 *   { "waivers": [
 *       { "id": "SLOP-RAW-COLOR", "path": "src/map/**", "reason": "MapLibre paint palette; tokens mirrored in styles.css" },
 *       { "id": "CONTRAST-*", "location": "page", "reason": "Intentional chart palette, legend carries values as text" }
 *   ] }
 *
 * - `id` is an exact ID or a glob (`SLOP-*`). `path` globs static findings' file; `location` globs any finding's location.
 *   Optional `engine` (e.g. `webkit`, `chromium`, `android-cdp`) and `viewport` (e.g. `mobile`, `mobile-webkit`) scope
 *   a waiver to matching engine/viewport findings. A waiver with none of these matches the ID everywhere.
 * - `reason` is mandatory: a waiver without one is ignored (and reported), like DEFERRED without a rationale.
 * - P0 findings are never waivable by file: use set-status.mjs --status DEFERRED --rationale instead.
 * - Paths are compared POSIX-style: `\` is normalized to `/` on both sides, so Windows paths match.
 */
import path from 'node:path';
import { projectRoot, readJson } from './session.mjs';

export const WAIVER_FILE = '.audit-ignore.json';

const toPosix = (s) => String(s ?? '').replaceAll('\\', '/').replace(/^\.\//, '');

/** Minimal glob → RegExp: `**` (any depth, incl. none), `*` (within a segment), `?` (one char). Anchored. */
export function globToRegExp(glob) {
  let g = toPosix(glob);
  let tail = '';
  if (g.endsWith('/**')) { g = g.slice(0, -3); tail = '(?:/.*)?'; } // `dir/**` also matches `dir` itself
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}${tail}$`);
}

export const globMatch = (glob, value) => globToRegExp(glob).test(toPosix(value));

/**
 * @returns {Promise<{ waivers: Array<{id:string, path?:string, location?:string, engine?:string, viewport?:string, reason:string}>, invalid: string[] }>}
 */
export async function loadWaivers(root = projectRoot()) {
  const doc = await readJson(path.join(root, WAIVER_FILE));
  const out = { waivers: [], invalid: [] };
  if (!doc) return out;
  for (const [i, w] of (Array.isArray(doc.waivers) ? doc.waivers : []).entries()) {
    if (!w || typeof w.id !== 'string' || !w.id.trim()) { out.invalid.push(`waivers[${i}]: missing "id"`); continue; }
    if (typeof w.reason !== 'string' || !w.reason.trim()) { out.invalid.push(`waivers[${i}] (${w.id}): missing "reason"; ignored`); continue; }
    out.waivers.push({
      id: w.id,
      ...(w.path ? { path: toPosix(w.path) } : {}),
      ...(w.location ? { location: String(w.location) } : {}),
      ...(w.engine ? { engine: String(w.engine).trim() } : {}),
      ...(w.viewport ? { viewport: String(w.viewport).trim() } : {}),
      reason: w.reason.trim(),
    });
  }
  return out;
}

/**
 * First waiver matching a finding, or null. `finding` = { id, severity, file?, location?, engine?, viewport?, viewports? }.
 */
export function findWaiver(waivers, finding) {
  if (!finding || finding.severity === 'P0') return null;
  const file = finding.file ?? null;
  for (const w of waivers || []) {
    if (!globMatch(w.id, finding.id)) continue;
    if (w.path && !(file !== null && globMatch(w.path, file)) && !(finding.location && globMatch(w.path, String(finding.location).replace(/:\d+(?::\d+)?$/, '')))) continue;
    if (w.location && !globMatch(w.location, finding.location ?? '')) continue;
    if (w.engine && !globMatch(w.engine, finding.engine ?? '')) continue;
    if (w.viewport) {
      const vps = Array.isArray(finding.viewports) ? finding.viewports : (finding.viewport ? [finding.viewport] : []);
      if (!vps.some((vp) => globMatch(w.viewport, vp))) continue;
    }
    return w;
  }
  return null;
}

export const waiverRationale = (w) => `waiver (${WAIVER_FILE}): ${w.reason}`;
