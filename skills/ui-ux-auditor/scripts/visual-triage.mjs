#!/usr/bin/env node
/**
 * Phase 5 visual triage: region diffing + native-resolution ROI crops for the verifier.
 *
 * Usage: node scripts/visual-triage.mjs [--before .audit/artifacts/baseline] [--after .audit/artifacts/latest]
 *
 * For every capture: pure-JS @blazediff/core pixel diff (anti-aliasing excluded, [data-audit-mask] areas
 * skipped) → below the noise floor (NOISE_FLOOR_PX changed pixels) it is UNCHANGED → otherwise changed
 * pixels are clustered on an 8px grid (2-cell dilation, 8-neighbour components) into ≤ MAX_REGIONS regions.
 * Each region is padded, tiled into ≤ 640×360 native-resolution tiles (busiest first), and written as a
 * side-by-side pair.png (BEFORE | AFTER, ≤ 1568px wide) under <after>/triage/. Regions are labelled with the
 * element boxes (boxes.json) and probe defect samples (probe.json, before AND after) they overlap.
 *
 * Statuses: UNCHANGED | CHANGED | RESIZED | NEW | MISSING. Output: <after>/visual-triage.json + compact stdout.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { PATHS, SKILL_DIR, exists, readJson } from './lib/session.mjs';
import { crop, decodePng, encodePng, pairImage, toRgba } from './lib/png.mjs';

export const NOISE_FLOOR_PX = 25;
export const TILE = { width: 640, height: 360 };
const CELL = 8;
const DILATE = 2;
const PAD = 24;
const MAX_REGIONS = 8;
const MAX_TILES_PER_REGION = 4;

/**
 * Cluster changed pixels. `changed` is a Uint8Array (1 byte per pixel, non-zero = changed).
 * Returns regions sorted by changed-pixel count: { x, y, width, height, pixels } (tight pixel bounds).
 */
export function findRegions(changed, width, height, { maxRegions = MAX_REGIONS, minPixels = 4 } = {}) {
  const gw = Math.ceil(width / CELL), gh = Math.ceil(height / CELL);
  const count = new Uint32Array(gw * gh);
  const minX = new Int32Array(gw * gh).fill(width), minY = new Int32Array(gw * gh).fill(height);
  const maxX = new Int32Array(gw * gh).fill(-1), maxY = new Int32Array(gw * gh).fill(-1);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!changed[y * width + x]) continue;
      const c = ((y / CELL) | 0) * gw + ((x / CELL) | 0);
      count[c]++;
      if (x < minX[c]) minX[c] = x; if (x > maxX[c]) maxX[c] = x;
      if (y < minY[c]) minY[c] = y; if (y > maxY[c]) maxY[c] = y;
    }
  }
  // Dilated occupancy: a cell is "near" if any active cell lies within DILATE cells.
  const near = new Uint8Array(gw * gh);
  for (let cy = 0; cy < gh; cy++) for (let cx = 0; cx < gw; cx++) {
    if (!count[cy * gw + cx]) continue;
    for (let dy = -DILATE; dy <= DILATE; dy++) for (let dx = -DILATE; dx <= DILATE; dx++) {
      const nx = cx + dx, ny = cy + dy;
      if (nx >= 0 && ny >= 0 && nx < gw && ny < gh) near[ny * gw + nx] = 1;
    }
  }
  const label = new Int32Array(gw * gh).fill(-1);
  const regions = [];
  for (let start = 0; start < gw * gh; start++) {
    if (!near[start] || label[start] !== -1) continue;
    const r = { x0: width, y0: height, x1: -1, y1: -1, pixels: 0 };
    const stack = [start];
    label[start] = regions.length;
    while (stack.length) {
      const c = stack.pop();
      if (count[c]) {
        r.pixels += count[c];
        r.x0 = Math.min(r.x0, minX[c]); r.y0 = Math.min(r.y0, minY[c]);
        r.x1 = Math.max(r.x1, maxX[c]); r.y1 = Math.max(r.y1, maxY[c]);
      }
      const cx = c % gw, cy = (c / gw) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
        const n = ny * gw + nx;
        if (near[n] && label[n] === -1) { label[n] = regions.length; stack.push(n); }
      }
    }
    if (r.pixels >= minPixels) regions.push(r);
    else regions.push(null);
  }
  const out = regions.filter(Boolean).map((r) => ({ x: r.x0, y: r.y0, width: r.x1 - r.x0 + 1, height: r.y1 - r.y0 + 1, pixels: r.pixels }));
  // Merge boxes that overlap after padding (two components whose padded crops would duplicate each other).
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < out.length && !merged; i++) for (let j = i + 1; j < out.length && !merged; j++) {
      const a = out[i], b = out[j];
      if (a.x - PAD < b.x + b.width + PAD && b.x - PAD < a.x + a.width + PAD && a.y - PAD < b.y + b.height + PAD && b.y - PAD < a.y + a.height + PAD) {
        const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
        out[i] = { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y, pixels: a.pixels + b.pixels };
        out.splice(j, 1);
        merged = true;
      }
    }
  }
  out.sort((a, b) => b.pixels - a.pixels);
  return { regions: out.slice(0, maxRegions), truncated: Math.max(0, out.length - maxRegions) };
}

/** Padded region → tiles of at most TILE size (native resolution), busiest first, ≤ MAX_TILES_PER_REGION. */
export function tilesFor(region, changed, width, height) {
  const x0 = Math.max(0, region.x - PAD), y0 = Math.max(0, region.y - PAD);
  const x1 = Math.min(width, region.x + region.width + PAD), y1 = Math.min(height, region.y + region.height + PAD);
  const tiles = [];
  for (let ty = y0; ty < y1; ty += TILE.height) for (let tx = x0; tx < x1; tx += TILE.width) {
    const t = { x: tx, y: ty, width: Math.min(TILE.width, x1 - tx), height: Math.min(TILE.height, y1 - ty), pixels: 0 };
    for (let y = t.y; y < t.y + t.height; y++) for (let x = t.x; x < t.x + t.width; x++) if (changed[y * width + x]) t.pixels++;
    if (t.pixels) tiles.push(t);
  }
  tiles.sort((a, b) => b.pixels - a.pixels);
  return tiles.slice(0, MAX_TILES_PER_REGION);
}

const overlap = (a, b) => Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

/** Label a region with the most specific overlapping element boxes and the probe defects whose samples it touches. */
export function labelRegion(region, boxes = [], defectSamples = []) {
  const selectors = boxes
    .map((b) => ({ b, ov: overlap(region, b) }))
    .filter(({ b, ov }) => ov > 0 && ov >= 0.25 * Math.min(b.width * b.height, region.width * region.height))
    .sort((p, q) => p.b.width * p.b.height - q.b.width * q.b.height)
    .slice(0, 3)
    .map(({ b }) => b.selector);
  const defects = [...new Set(defectSamples.filter((s) => overlap(region, s) > 0).map((s) => s.id))];
  return { selectors: [...new Set(selectors)], defects };
}

function defectSamplesFor(probe, captureName) {
  const vp = probe?.viewports?.[captureName];
  if (!vp) return [];
  return (vp.defects || []).flatMap((d) => (Array.isArray(d.samples) ? d.samples : [])
    .filter((s) => s && typeof s === 'object' && Number.isFinite(s.x) && Number.isFinite(s.y))
    .map((s) => ({ id: d.id, x: s.x, y: s.y, width: Math.max(1, s.width || 1), height: Math.max(1, s.height || 1) })));
}

function maskFor(width, height, ...maskLists) {
  const mask = new Uint8Array(width * height);
  let any = false;
  for (const m of maskLists.flat()) {
    if (!m) continue;
    any = true;
    for (let y = Math.max(0, m.y); y < Math.min(height, m.y + m.height); y++) mask.fill(1, y * width + Math.max(0, m.x), y * width + Math.min(width, m.x + m.width));
  }
  return any ? mask : undefined;
}

/** Scale factor from CSS pixels (boxes.json / probe context) to PNG pixel dimensions. */
export function coordScale(imgW, imgH, meta) {
  const cw = meta?.cssWidth;
  const ch = meta?.cssHeight;
  if (!(Number.isFinite(imgW) && imgW > 0 && Number.isFinite(imgH) && imgH > 0)) return { sx: 1, sy: 1 };
  const sx = Number.isFinite(cw) && cw > 0 ? imgW / cw : 1;
  const sy = Number.isFinite(ch) && ch > 0 ? imgH / ch : 1;
  return { sx, sy };
}

/** Scale a box/mask/sample from CSS pixels into PNG pixel space. */
export function scaleBox(box, sx, sy) {
  if (!box || (sx === 1 && sy === 1)) return box;
  return {
    ...box,
    x: Math.round(box.x * sx),
    y: Math.round(box.y * sy),
    width: box.width > 0 ? Math.max(1, Math.round(box.width * sx)) : 0,
    height: box.height > 0 ? Math.max(1, Math.round(box.height * sy)) : 0,
  };
}

export async function triage({ beforeDir, afterDir, diff }) {
  const outRoot = path.join(afterDir, 'triage');
  await fs.rm(outRoot, { recursive: true, force: true });
  const [beforeProbe, afterProbe, beforeBoxes, afterBoxes] = await Promise.all([
    readJson(path.join(beforeDir, 'probe.json')), readJson(path.join(afterDir, 'probe.json')),
    readJson(path.join(beforeDir, 'boxes.json')), readJson(path.join(afterDir, 'boxes.json'))]);
  const afterFiles = (await fs.readdir(afterDir).catch(() => [])).filter((f) => f.endsWith('.png'));
  const beforeFiles = new Set((await fs.readdir(beforeDir).catch(() => [])).filter((f) => f.endsWith('.png')));
  const results = [];
  for (const file of afterFiles.sort()) {
    const name = file.replace(/\.png$/, '');
    const afterPath = path.join(afterDir, file);
    const beforePath = path.join(beforeDir, file);
    beforeFiles.delete(file);
    if (!(await exists(beforePath))) { results.push({ file, status: 'NEW', afterPath }); continue; }
    const [bRaw, aRaw] = await Promise.all([fs.readFile(beforePath), fs.readFile(afterPath)]);
    const bDec = decodePng(bRaw), aDec = decodePng(aRaw);
    if (!bDec || !aDec) { results.push({ file, status: bRaw.equals(aRaw) ? 'UNCHANGED' : 'CHANGED', note: 'unsupported PNG format; compared bytes only', beforePath, afterPath }); continue; }
    const before = toRgba(bDec), after = toRgba(aDec);
    if (before.width !== after.width || before.height !== after.height) {
      results.push({ file, status: 'RESIZED', before: { width: before.width, height: before.height }, after: { width: after.width, height: after.height }, beforePath, afterPath });
      continue;
    }
    const { width, height } = after;
    const metaFor = (boxEntry, probeEntry) => {
      if (boxEntry?.cssWidth > 0 && boxEntry?.cssHeight > 0) return boxEntry;
      const c = probeEntry?.viewports?.[name]?.context;
      if (c?.width > 0 && c?.height > 0) return { cssWidth: c.width, cssHeight: c.height, deviceScaleFactor: c.deviceScaleFactor };
      return null;
    };
    const bScale = coordScale(width, height, metaFor(beforeBoxes?.[name], beforeProbe));
    const aScale = coordScale(width, height, metaFor(afterBoxes?.[name], afterProbe));
    const beforeMasks = (beforeBoxes?.[name]?.masks || []).map((m) => scaleBox(m, bScale.sx, bScale.sy));
    const afterMasks = (afterBoxes?.[name]?.masks || []).map((m) => scaleBox(m, aScale.sx, aScale.sy));
    const mask = maskFor(width, height, beforeMasks, afterMasks);
    const output = { data: new Uint8Array(width * height * 4), width, height };
    const res = diff(before, after, { threshold: 0.1, antialiasing: true, ...(mask ? { mask } : {}), output, render: { background: 'transparent' } });
    if (res.count < NOISE_FLOOR_PX) {
      results.push({ file, status: 'UNCHANGED', diffPixels: res.count, ...(res.count ? { note: `below ${NOISE_FLOOR_PX}px noise floor` } : {}) });
      continue;
    }
    // Changed pixels are drawn pure red (diffColor) on a transparent background; AA pixels are yellow (excluded).
    const changed = new Uint8Array(width * height);
    for (let i = 0, p = 0; p < changed.length; i += 4, p++) changed[p] = output.data[i + 3] && output.data[i] === 255 && output.data[i + 1] === 0 ? 1 : 0;
    const { regions, truncated } = findRegions(changed, width, height);
    const boxes = [
      ...(afterBoxes?.[name]?.boxes || []).map((b) => scaleBox(b, aScale.sx, aScale.sy)),
      ...(beforeBoxes?.[name]?.boxes || []).map((b) => scaleBox(b, bScale.sx, bScale.sy)),
    ];
    const samples = [
      ...defectSamplesFor(afterProbe, name).map((s) => scaleBox(s, aScale.sx, aScale.sy)),
      ...defectSamplesFor(beforeProbe, name).map((s) => scaleBox(s, bScale.sx, bScale.sy)),
    ];
    const dir = path.join(outRoot, name);
    await fs.mkdir(dir, { recursive: true });
    const outRegions = [];
    for (const [ri, region] of regions.entries()) {
      const tiles = tilesFor(region, changed, width, height);
      const crops = [];
      for (const [ti, t] of tiles.entries()) {
        const pairPath = path.join(dir, `r${ri + 1}-t${ti + 1}.pair.png`);
        await fs.writeFile(pairPath, encodePng(pairImage(crop(before, t), crop(after, t))));
        crops.push({ x: t.x, y: t.y, width: t.width, height: t.height, pixels: t.pixels, pair: pairPath });
      }
      outRegions.push({ id: `r${ri + 1}`, ...region, ...labelRegion(region, boxes, samples), crops });
    }
    results.push({ file, status: 'CHANGED', diffPixels: res.count, diffPct: Number(res.percentage.toFixed(3)), regions: outRegions,
      ...(truncated ? { regionsTruncated: truncated } : {}), beforePath, afterPath });
  }
  for (const file of [...beforeFiles].sort()) results.push({ file, status: 'MISSING', beforePath: path.join(beforeDir, file) });
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag, fallback) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : fallback; };
  const beforeDir = getArg('--before', PATHS.baseline);
  const afterDir = getArg('--after', PATHS.latest);
  if (!(await exists(beforeDir))) {
    console.error(`[visual-triage] ERROR: no baseline at ${beforeDir}. It is created by the first score-evidence.mjs run of a session.`);
    process.exit(1);
  }
  const req = createRequire(path.join(SKILL_DIR, 'package.json'));
  let diff;
  try { ({ diff } = req('@blazediff/core')); } catch {
    console.error(`[visual-triage] ERROR: @blazediff/core is not installed. Run: cd "${SKILL_DIR}" && npm install`);
    process.exit(1);
  }
  const results = await triage({ beforeDir, afterDir, diff });
  const outPath = path.join(afterDir, 'visual-triage.json');
  await fs.writeFile(outPath, JSON.stringify({ method: 'blazediff', noiseFloorPx: NOISE_FLOOR_PX, tile: TILE, beforeDir, afterDir, results }, null, 2));
  const pick = (s) => results.filter((r) => r.status === s);
  console.log(JSON.stringify({
    outPath,
    changed: pick('CHANGED').map((r) => ({ file: r.file, regions: r.regions.length, pairs: r.regions.reduce((n, g) => n + g.crops.length, 0),
      labels: [...new Set(r.regions.flatMap((g) => [...g.defects, ...g.selectors.slice(0, 1)]))].slice(0, 6) })),
    unchanged: pick('UNCHANGED').length, new: pick('NEW').map((r) => r.file), resized: pick('RESIZED').map((r) => r.file), missing: pick('MISSING').map((r) => r.file),
  }, null, 2));
}

const IS_MAIN = !!process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (IS_MAIN) main().catch((err) => { console.error(err); process.exit(1); });
