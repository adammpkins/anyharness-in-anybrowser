// redact — opt-in masking of sensitive-data shapes in aha-mcp tool results.
//
// Pure module: no fs, no timers, no SDK. Compiled-once module-level regexes;
// every function is total (never throws) and idempotent by construction —
// the replacement labels match no family, so re-running redactText on its
// own output changes nothing.
//
// Scope (v1): built-in pattern set only. Five families, applied IN THIS
// ORDER (blocks before their innards):
//   1. private-key  — full PEM blocks (a BEGIN without its END is left alone)
//   2. card         — 13–19 digit runs, standard single space/hyphen
//                     separators, Luhn-checked
//   3. apikey       — sk-/AKIA/ghp_/gho_/github_pat_/xox[baprs]-/AIza/glpat-
//   4. iban         — uppercase, total length 15–34
//   5. bearer       — "Bearer <token>" with a token of 16+ chars
//
// The result is a VIEW filter: only the proxy's outgoing text is masked.
// The daemon, the journal and the page itself keep the raw values.

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const CARD_RE = /\b\d(?:[ -]?\d){12,18}\b/g;
// No trailing \b: classes ending in `_`/`-` make it misbehave; the greedy
// classes eat the full token anyway.
const APIKEY_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16}|ghp_[A-Za-z0-9]{36}|gho_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{35}|glpat-[A-Za-z0-9_-]{20,})/g;
const IBAN_RE = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi;

/**
 * Standard Luhn check over a string of digits. Total function: returns
 * false unless the input is a non-empty all-`[0-9]` string (never throws).
 * Double every second digit from the right; when the product exceeds 9,
 * subtract 9 (equivalent to summing the two digits); sum, mod 10 === 0.
 */
export function luhnValid(digits) {
  if (typeof digits !== 'string' || digits.length === 0 || !/^[0-9]+$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/**
 * Mask sensitive-data shapes in `text`. Returns { text, hits } where hits
 * is the total number of replacements across all five families. See the
 * header comment for the family order and the per-family rules.
 */
export function redactText(text) {
  let hits = 0;
  let out = String(text);
  // 1. private key blocks first — before their inner base64 can be seen by
  //    any other family. A BEGIN without its END never matches.
  out = out.replace(PRIVATE_KEY_RE, () => {
    hits++;
    return '[REDACTED:private-key]';
  });
  // 2. card numbers: candidate run of 13–19 digits (single space/hyphen
  //    separators); mask only when Luhn-valid. A 20+-digit run never
  //    matches (the trailing \b fails at every backtrack depth and mid-run
  //    starts lack \b); double spaces break the run.
  out = out.replace(CARD_RE, (m) => {
    const digits = m.replace(/[^0-9]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) {
      hits++;
      return '[REDACTED:card]';
    }
    return m;
  });
  // 3. API keys (greedy prefixes eat the full token).
  out = out.replace(APIKEY_RE, () => {
    hits++;
    return '[REDACTED:apikey]';
  });
  // 4. IBANs (uppercase only; lowercase untouched).
  out = out.replace(IBAN_RE, () => {
    hits++;
    return '[REDACTED:iban]';
  });
  // 5. bearer tokens (case-insensitive; the word is normalized to "Bearer").
  out = out.replace(BEARER_RE, () => {
    hits++;
    return 'Bearer [REDACTED:token]';
  });
  return { text: out, hits };
}

/**
 * Mask an array of MCP-shaped content parts. Text parts (type === 'text'
 * with a string `text`) go through redactText and are replaced with NEW
 * objects; every other part (images, unknown shapes) passes through BY
 * REFERENCE — the input array and non-text objects are never mutated.
 * Returns { parts, hits } with hits summed across the text parts.
 */
export function redactContent(parts) {
  let hits = 0;
  const out = [];
  for (const part of parts) {
    if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      const r = redactText(part.text);
      hits += r.hits;
      out.push({ type: 'text', text: r.text });
    } else {
      out.push(part);
    }
  }
  return { parts: out, hits };
}
