/**
 * Clock parity shared by probe-matrix.mjs and smoke-spec.mjs.
 *
 * Both scripts run on REAL time by default. `--clock <iso>` freezes Date.now()/new Date() at that instant
 * (Playwright clock.setFixedTime) in BOTH, so a probe capture and a story read-back see the same "now".
 */

/**
 * @param {string[]} argv
 * @returns {{ iso: string|null, error?: string }} iso = normalized ISO string, or null for real time
 */
export function parseClock(argv) {
  const i = argv.indexOf('--clock');
  if (i === -1) return { iso: null };
  const raw = argv[i + 1];
  if (!raw || raw.startsWith('--')) return { iso: null, error: '--clock needs an ISO date-time, e.g. --clock 2026-01-15T12:00:00Z' };
  // Require an ISO-looking value: Date.parse also accepts things like "1" or "March 7", which are ambiguous.
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(raw) || !Number.isFinite(Date.parse(raw))) {
    return { iso: null, error: `--clock ${JSON.stringify(raw)} is not an ISO date-time (e.g. 2026-01-15T12:00:00Z)` };
  }
  return { iso: new Date(raw).toISOString() };
}

/** Label recorded in probe.json / stories-run.json. */
export const clockLabel = (iso) => iso || 'real';

/** Freeze the context's clock when an ISO time is given; a no-op for real time. */
export async function applyClock(target, iso) {
  if (!iso) return;
  await target.clock.setFixedTime(new Date(iso));
}
