// policy — static trust-layer gating for aha-mcp tool calls.
//
// Pure functions, no SDK imports: the decision is made in the proxy BEFORE
// anything is forwarded to the daemon, and these helpers stay unit-testable
// without a daemon, a child process, or a browser.
//
// Policy sources (env.AHA_POLICY):
//   unset / "" / "full"  -> { default: "allow" }
//   "readonly"           -> { default: "deny", allow: READONLY_TOOLS }
//   "interactive"        -> { default: "ask" }
//   anything else        -> a JSON file path (relative paths resolve against
//                           process.cwd()) with the shape documented below.
//
// File shape (all keys optional; defaults shown):
//   {
//     "default": "allow",                      // "allow" | "deny" | "ask"
//     "allow": ["tool_name"],                  // explicit allow list
//     "deny": ["tool_name"],                   // explicit deny list (wins over default)
//     "ask": ["tool_name"],                    // explicit ask list (human approves)
//     "urlHosts": { "block": ["*.x"], "allow": ["y"] },
//     "blockedPatterns": [{ "pattern": "<JS regex source>", "reason": "why" }]
//   }

import { readFileSync } from 'node:fs';
import path from 'node:path';

// Intentionally conservative: only pure-observation tools are safe by default
// in readonly mode. Anything not listed here is denied — extend it via a
// custom policy file if your workflow needs more.
export const READONLY_TOOLS = [
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_console_messages',
  'browser_network_requests',
  'browser_page_errors',
];

const KNOWN_KEYS = new Set(['default', 'allow', 'deny', 'ask', 'urlHosts', 'blockedPatterns']);

export function resolvePolicy(env) {
  const raw = env.AHA_POLICY;
  if (raw === undefined || raw === '' || raw === 'full') return { default: 'allow' };
  if (raw === 'readonly') return { default: 'deny', allow: [...READONLY_TOOLS] };
  if (raw === 'interactive') return { default: 'ask' };

  const file = path.resolve(process.cwd(), raw);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    throw new Error(`cannot read policy file ${file}: ${e.message}`);
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new Error(`policy file ${file} is not valid JSON: ${e.message}`);
  }
  return validatePolicyDoc(doc);
}

function validatePolicyDoc(doc) {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('policy document must be a JSON object');
  }
  for (const key of Object.keys(doc)) {
    if (!KNOWN_KEYS.has(key)) {
      throw new Error(
        `unknown policy key "${key}" (expected: default, allow, deny, ask, urlHosts, blockedPatterns)`,
      );
    }
  }
  const policy = { default: 'allow' };
  if (doc.default !== undefined) {
    if (doc.default !== 'allow' && doc.default !== 'deny' && doc.default !== 'ask') {
      throw new Error(
        `policy "default" must be "allow" or "deny" (or "ask"), got ${JSON.stringify(doc.default)}`,
      );
    }
    policy.default = doc.default;
  }
  if (doc.allow !== undefined) policy.allow = stringList(doc.allow, 'allow');
  if (doc.deny !== undefined) policy.deny = stringList(doc.deny, 'deny');
  if (doc.ask !== undefined) policy.ask = stringList(doc.ask, 'ask');
  if (doc.urlHosts !== undefined) {
    if (doc.urlHosts === null || typeof doc.urlHosts !== 'object' || Array.isArray(doc.urlHosts)) {
      throw new Error('policy "urlHosts" must be an object with optional "block" and "allow" string arrays');
    }
    const urlHosts = {};
    for (const key of Object.keys(doc.urlHosts)) {
      if (key !== 'block' && key !== 'allow') {
        throw new Error(`unknown urlHosts key "${key}" (expected: block, allow)`);
      }
      urlHosts[key] = stringList(doc.urlHosts[key], `urlHosts.${key}`);
    }
    policy.urlHosts = urlHosts;
  }
  if (doc.blockedPatterns !== undefined) {
    if (!Array.isArray(doc.blockedPatterns)) {
      throw new Error('policy "blockedPatterns" must be an array of { pattern, reason? } objects');
    }
    policy.blockedPatterns = doc.blockedPatterns.map((entry, i) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`blockedPatterns[${i}] must be an object with a string "pattern"`);
      }
      const unknown = Object.keys(entry).filter((k) => k !== 'pattern' && k !== 'reason');
      if (unknown.length > 0) {
        throw new Error(`blockedPatterns[${i}] has unknown key(s): ${unknown.join(', ')}`);
      }
      if (typeof entry.pattern !== 'string') {
        throw new Error(`blockedPatterns[${i}].pattern must be a string (a JS regex source)`);
      }
      try {
        new RegExp(entry.pattern);
      } catch (e) {
        throw new Error(`blockedPatterns[${i}].pattern is not a valid JS regex: ${e.message}`);
      }
      if (entry.reason !== undefined && typeof entry.reason !== 'string') {
        throw new Error(`blockedPatterns[${i}].reason must be a string when present`);
      }
      return { pattern: entry.pattern, reason: entry.reason };
    });
  }
  return policy;
}

function stringList(value, label) {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new Error(`policy "${label}" must be an array of strings`);
  }
  return value;
}

/**
 * Decide whether a tool call may be forwarded. Decision order (hard blocks
 * come BEFORE ask — never prompt a human about something policy forbids):
 *   1. name on the deny list        -> deny
 *   2. urlHosts.block match         -> deny
 *   3. blockedPatterns match        -> deny
 *   4. name on the ask list         -> ask (human approves)
 *   5. name on the allow list       -> allow
 *   6. otherwise the default decides-> allow | deny | ask
 *   7. urlHosts.allow restriction   -> deny if a URL host is not listed
 *      (only reached when steps 5/6 allowed the call)
 */
export function checkCall(policy, name, args) {
  if ((policy.deny ?? []).includes(name)) {
    return { allowed: false, reason: 'tool is on the deny list' };
  }
  const urlBlockDenial = checkUrlHostsBlock(policy.urlHosts, args);
  if (urlBlockDenial) return urlBlockDenial;
  const serialized = JSON.stringify(args ?? {});
  for (const entry of policy.blockedPatterns ?? []) {
    if (new RegExp(entry.pattern).test(serialized)) {
      return { allowed: false, reason: entry.reason || 'argument matched blocked pattern' };
    }
  }
  if ((policy.ask ?? []).includes(name)) {
    return { ask: true, reason: 'tool requires approval' };
  }
  if ((policy.allow ?? []).includes(name)) {
    return { allowed: true };
  }
  if (policy.default === 'deny') {
    return { allowed: false, reason: 'tool not on the allow list (default: deny)' };
  }
  if (policy.default === 'ask') {
    return { ask: true, reason: 'default policy requires approval' };
  }
  // Allowed by the allow list or default-allow: the URL allow-list
  // restriction still applies.
  const urlAllowDenial = checkUrlHostsAllow(policy.urlHosts, args);
  if (urlAllowDenial) return urlAllowDenial;
  return { allowed: true };
}

// --- URL host guards ---------------------------------------------------------

// "host" matches exactly; "*.host" matches the base host AND any subdomain.
function hostMatches(host, entry) {
  if (entry.startsWith('*.')) {
    const base = entry.slice(2);
    return host === base || host.endsWith('.' + base);
  }
  return host === entry;
}

// URL-looking tokens anywhere in a string (a bare "https://host/path" arg as
// well as URLs embedded in prose). Hostname parsing below rejects whatever
// doesn't actually parse.
const URL_TOKEN = /https?:\/\/[^\s"'`<>()\[\]{}|\\;,]+/gi;

// Every (string, parsedHost) pair found anywhere inside value.
function* walkUrlHosts(value) {
  for (const str of walkStrings(value ?? {})) {
    for (const candidate of str.match(URL_TOKEN) ?? []) {
      let host;
      try {
        host = new URL(candidate).hostname.toLowerCase();
      } catch {
        continue; // looks like a URL but does not parse; nothing to gate
      }
      yield [str, host];
    }
  }
}

// Hard block: deny when any argument URL hits urlHosts.block.
function checkUrlHostsBlock(urlHosts, args) {
  if (!urlHosts) return null;
  const block = (urlHosts.block ?? []).map((h) => h.toLowerCase());
  if (block.length === 0) return null;
  for (const [, host] of walkUrlHosts(args)) {
    if (block.some((entry) => hostMatches(host, entry))) {
      return { allowed: false, reason: `url host "${host}" is blocked by policy` };
    }
  }
  return null;
}

// Soft restriction: deny when an allow list exists and a URL host is off it.
function checkUrlHostsAllow(urlHosts, args) {
  if (!urlHosts) return null;
  const allow = (urlHosts.allow ?? []).map((h) => h.toLowerCase());
  if (allow.length === 0) return null;
  for (const [, host] of walkUrlHosts(args)) {
    if (!allow.some((entry) => hostMatches(host, entry))) {
      return { allowed: false, reason: `url host "${host}" is not on the allow list` };
    }
  }
  return null;
}

// Recursively yield every string anywhere inside value (objects, arrays).
function* walkStrings(value) {
  if (typeof value === 'string') {
    yield value;
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) yield* walkStrings(item);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) yield* walkStrings(item);
  }
}

/** True once the cached tool list is at least ttlMs old. Pure. */
export function shouldRefetchTools(lastFetchAt, ttlMs, now) {
  return now - lastFetchAt >= ttlMs;
}
