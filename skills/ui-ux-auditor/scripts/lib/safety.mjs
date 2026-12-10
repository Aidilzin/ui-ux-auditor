/**
 * Destructive / account-altering control classifier (SKILL.md Target Safety #2).
 *
 * Based on the control's ACTION (accessible name verbs, href patterns), never on styling: a filter pill
 * with a "danger" status class is not destructive. Toggle-type controls (tab, switch, checkbox, radio,
 * option, aria-pressed buttons) change view state, not data, and are never excluded.
 * The regex sources are plain strings so probe-matrix.mjs can pass them into page.evaluate().
 */

export const DESTRUCTIVE_NAME_SRC = String.raw`\b(delete|remove|destroy|purge|erase|wipe|discard|revoke|deactivate|terminate|cancel (?:subscription|plan|account|membership|order)|close account|log ?out|sign ?out|disable (?:2fa|two[- ]factor|mfa)|change password|reset (?:password|account|data|database|everything|all)|clear (?:all|data|history|everything)|empty trash|archive permanently|unsubscribe|pay|pay now|checkout|check out|place order|confirm order|buy|purchase|subscribe|transfer|withdraw|send|publish|deploy|submit payment)\b`;
export const DESTRUCTIVE_HREF_SRC = String.raw`(log-?out|sign-?out|logoff|/delete|/destroy|/remove|unsubscribe|/checkout|/pay(?:ment)?\b|/purchase)`;
export const TOGGLE_ROLES = ['tab', 'switch', 'checkbox', 'radio', 'option', 'menuitemcheckbox', 'menuitemradio'];

const NAME_RE = new RegExp(DESTRUCTIVE_NAME_SRC, 'i');
const HREF_RE = new RegExp(DESTRUCTIVE_HREF_SRC, 'i');

/**
 * @param {{ name?: string, href?: string, role?: string, pressed?: string|null }} c
 * @returns {string|null} reason when the control must be EXCLUDED, else null
 */
export function destructiveReason({ name = '', href = '', role = '', pressed = null } = {}) {
  if (TOGGLE_ROLES.includes(role) || (pressed !== null && pressed !== undefined && pressed !== '')) return null;
  const n = String(name).match(NAME_RE);
  if (n) return `action "${n[0].toLowerCase()}"`;
  const h = String(href).match(HREF_RE);
  if (h) return `href "${h[0].toLowerCase()}"`;
  return null;
}

export const EXCLUDED_LABEL = 'EXCLUDED (safety: destructive/account-altering control)';
