/**
 * Target safety helpers shared by preflight.mjs and probe-matrix.mjs.
 *
 * - classifyTarget(url): LOCAL (loopback, *.localhost, *.test, file:) vs NON-LOCAL (everything else,
 *   including LAN IPs, staging and preview hosts). On NON-LOCAL targets the probe stays read-only
 *   unless the user explicitly consented and --allow-non-local was passed.
 * - redactUrl / redactText / redactDeep: scrub credentials (sensitive query params, URL userinfo,
 *   JWTs, bearer tokens) from anything written to probe.json or printed.
 */

const LOOPBACK_V4 = /^127(?:\.\d{1,3}){3}$/;

/** @returns {{ kind: 'LOCAL'|'NON-LOCAL', host: string, reason: string }} */
export function classifyTarget(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return { kind: 'NON-LOCAL', host: '(unparseable)', reason: 'unparseable URL (treated as non-local)' }; }
  // Test/CI switch that can only make classification stricter (never forces LOCAL).
  if (process.env.UI_AUDIT_FORCE_NON_LOCAL === '1') return { kind: 'NON-LOCAL', host: u.hostname || u.protocol, reason: 'UI_AUDIT_FORCE_NON_LOCAL=1' };
  if (u.protocol === 'file:') return { kind: 'LOCAL', host: 'file', reason: 'file: URL' };
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return { kind: 'LOCAL', host, reason: 'localhost' };
  const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/);
  if (mapped && parseInt(mapped[1], 16) >> 8 === 127) return { kind: 'LOCAL', host, reason: 'IPv4-mapped loopback' };
  if (LOOPBACK_V4.test(host) || host === '::1' || host === '0.0.0.0') return { kind: 'LOCAL', host, reason: 'loopback address' };
  if (host.endsWith('.test')) return { kind: 'LOCAL', host, reason: '.test development host' };
  return { kind: 'NON-LOCAL', host, reason: 'not a loopback / *.localhost / *.test host' };
}

/**
 * Loopback host (the machine itself): localhost, *.localhost, 127.0.0.0/8, ::1, 0.0.0.0, IPv4-mapped loopback.
 * Narrower than classifyTarget's LOCAL (which also admits *.test and file:), because a phone tunnelled with
 * `adb reverse` can only reach the host through its own localhost.
 */
export function isLoopbackHost(rawHost) {
  const host = String(rawHost || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0' || LOOPBACK_V4.test(host)) return true;
  const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/);
  return !!(mapped && parseInt(mapped[1], 16) >> 8 === 127);
}

/** TCP port of an http(s)/ws(s) URL (explicit, else 80/443). null for file:, unparseable or other schemes. */
export function targetPort(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return null; }
  if (u.port) return Number(u.port);
  if (u.protocol === 'http:' || u.protocol === 'ws:') return 80;
  if (u.protocol === 'https:' || u.protocol === 'wss:') return 443;
  return null;
}

/** Query/fragment parameter names whose values are secrets. Matched as a substring of the name. */
const SENSITIVE = /(token|secret|passw|pwd|auth|session|sess_?id|cookie|jwt|bearer|signature|^sig$|api[_-]?key|access[_-]?key|private[_-]?key|^key$|^code$|credential|^otp)/i;
const R = 'REDACTED';

/** Redact sensitive params + userinfo from one URL string. Returns the input unchanged if it is not a URL. */
export function redactUrl(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return rawUrl; }
  if (u.username) u.username = R;
  if (u.password) u.password = R;
  for (const k of [...u.searchParams.keys()]) if (SENSITIVE.test(k)) u.searchParams.set(k, R);
  if (u.hash.includes('=')) {
    const h = new URLSearchParams(u.hash.slice(1));
    let changed = false;
    for (const k of [...h.keys()]) if (SENSITIVE.test(k)) { h.set(k, R); changed = true; }
    if (changed) u.hash = h.toString();
  }
  return u.toString();
}

const URL_RE = /\b(?:https?|wss?):\/\/[^\s"'<>`]+/gi;
// Relative or partial query strings inside free text: "GET /api?token=abc 401", "...&api_key=xyz".
const PARAM_RE = /([?&;#]([\w.-]+)=)([^&\s"'#<>`]+)/g;
const JWT_RE = /\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}\b/g;
const BEARER_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g;

/** Redact secrets anywhere in a free-text string (console messages, exception text, URLs). */
export function redactText(text) {
  if (typeof text !== 'string' || !text) return text;
  return text
    .replace(URL_RE, (m) => {
      const trail = m.match(/[.,;:)\]]+$/)?.[0] || '';
      return redactUrl(trail ? m.slice(0, -trail.length) : m) + trail;
    })
    .replace(PARAM_RE, (m, prefix, name, value) => (SENSITIVE.test(name) && value !== R ? `${prefix}${R}` : m))
    .replace(JWT_RE, '[REDACTED_JWT]')
    .replace(BEARER_RE, (m, scheme) => `${scheme} [${R}]`);
}

/** Deep-copy a JSON-able value with every string passed through redactText. */
export function redactDeep(value) {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]));
  return value;
}
