// Unit tests for the trust layer's pure helpers: policy resolution and
// validation, call decisions (tool allow/deny, URL host guards, argument
// patterns), the tool-list TTL predicate, and argument sanitization. No
// child processes, no network — just the functions in src/mcp/policy.mjs
// and src/mcp/journal.mjs.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  READONLY_TOOLS,
  resolvePolicy,
  checkCall,
  shouldRefetchTools,
  matchGrant,
} from '../src/mcp/policy.mjs';
import { sanitizeArgs } from '../src/mcp/journal.mjs';
import { TINY_PNG_BASE64 } from '../scripts/mock-daemon.mjs';

const tmpDirs = [];
function tmpFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aha-policy-test-'));
  tmpDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

test('default-allow policy (unset AHA_POLICY) allows any tool', () => {
  const policy = resolvePolicy({});
  assert.deepEqual(policy, { default: 'allow' });
  assert.deepEqual(checkCall(policy, 'browser_click', { ref: 'e1' }), { allowed: true });
  assert.deepEqual(checkCall(policy, 'totally_made_up_tool', { url: 'https://x.example/' }), {
    allowed: true,
  });
});

test('readonly policy denies unlisted tools, allows the observation set', () => {
  const policy = resolvePolicy({ AHA_POLICY: 'readonly' });
  assert.deepEqual(policy, { default: 'deny', allow: [...READONLY_TOOLS] });
  const denied = checkCall(policy, 'fake_click_tool', { ref: 'e1' });
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /allow list/);
  assert.deepEqual(checkCall(policy, 'browser_snapshot', {}), { allowed: true });
  assert.deepEqual(checkCall(policy, 'browser_take_screenshot', {}), { allowed: true });
});

test('custom policy: explicit deny beats default allow; explicit allow beats default deny', () => {
  const denyWins = checkCall({ default: 'allow', deny: ['browser_evaluate'] }, 'browser_evaluate', {});
  assert.equal(denyWins.allowed, false);
  assert.equal(denyWins.reason, 'tool is on the deny list');
  assert.deepEqual(
    checkCall({ default: 'allow', deny: ['browser_evaluate'] }, 'browser_click', {}),
    { allowed: true },
  );

  const allowWins = checkCall({ default: 'deny', allow: ['browser_navigate'] }, 'browser_navigate', {});
  assert.deepEqual(allowWins, { allowed: true });
  const restDenied = checkCall({ default: 'deny', allow: ['browser_navigate'] }, 'browser_click', {});
  assert.equal(restDenied.allowed, false);
  assert.match(restDenied.reason, /allow list/);
});

test('urlHosts.block wildcard blocks the base host and subdomains', () => {
  const policy = { default: 'allow', urlHosts: { block: ['*.bank.example'] } };
  const sub = checkCall(policy, 'browser_navigate', { url: 'https://sub.bank.example/pay' });
  assert.equal(sub.allowed, false);
  assert.match(sub.reason, /url host "sub\.bank\.example" is blocked by policy/);
  const base = checkCall(policy, 'browser_navigate', { url: 'https://bank.example/' });
  assert.equal(base.allowed, false);
  assert.match(base.reason, /url host "bank\.example" is blocked by policy/);
  // A different host with a similar suffix is NOT blocked.
  assert.deepEqual(
    checkCall(policy, 'browser_navigate', { url: 'https://notbank.example/' }),
    { allowed: true },
  );
});

test('urlHosts.allow only admits listed hosts, scanning nested args', () => {
  const policy = { default: 'allow', urlHosts: { allow: ['good.example'] } };
  // URL nested two levels deep — proves the recursive walk.
  assert.deepEqual(
    checkCall(policy, 'browser_navigate', { nav: { url: 'https://good.example/' } }),
    { allowed: true },
  );
  const denied = checkCall(policy, 'browser_navigate', { nav: { url: 'https://other.example/' } });
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /url host "other\.example" is not on the allow list/);
  // Non-URL strings are ignored entirely.
  assert.deepEqual(
    checkCall(policy, 'browser_type', { text: 'go to good.example for info' }),
    { allowed: true },
  );
});

test('blockedPatterns match the serialized arguments, with custom or default reason', () => {
  const policy = {
    default: 'allow',
    blockedPatterns: [{ pattern: '4111\\d{12}', reason: 'looks like a card number' }],
  };
  const denied = checkCall(policy, 'browser_fill_form', { fields: { cc: '4111111111111111' } });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'looks like a card number');
  assert.deepEqual(checkCall(policy, 'browser_fill_form', { fields: { cc: '1234' } }), {
    allowed: true,
  });

  const noReason = { default: 'allow', blockedPatterns: [{ pattern: 'secret' }] };
  const fallback = checkCall(noReason, 'browser_type', { text: 'the secret sauce' });
  assert.equal(fallback.allowed, false);
  assert.equal(fallback.reason, 'argument matched blocked pattern');
});

test('shouldRefetchTools: false just inside the TTL, true at and after it', () => {
  assert.equal(shouldRefetchTools(0, 300_000, 299_999), false);
  assert.equal(shouldRefetchTools(0, 300_000, 300_000), true);
  assert.equal(shouldRefetchTools(0, 300_000, 999_999), true);
  assert.equal(shouldRefetchTools(1000, 500, 1499), false);
  assert.equal(shouldRefetchTools(1000, 500, 1500), true);
});

test('sanitizeArgs truncates long strings with a marker', () => {
  const out = sanitizeArgs({ blob: 'x'.repeat(4500) });
  assert.ok(out.blob.startsWith('x'.repeat(2000)));
  assert.ok(out.blob.endsWith('…[truncated 2500 chars]'));
  assert.equal(out.blob.length, 2000 + '…[truncated 2500 chars]'.length);
  // Short strings pass through untouched.
  assert.equal(sanitizeArgs({ s: 'hello' }).s, 'hello');
});

test('sanitizeArgs reduces image parts to shape metadata (no base64 on disk)', () => {
  const out = sanitizeArgs({
    part: { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
  });
  assert.deepEqual(out.part, { type: 'image', mimeType: 'image/png', bytes: TINY_PNG_BASE64.length });
  assert.doesNotMatch(JSON.stringify(out), new RegExp(TINY_PNG_BASE64.slice(0, 20)));
});

test('sanitizeArgs caps long arrays at 50 elements plus a marker', () => {
  const items = Array.from({ length: 60 }, (_, i) => i);
  const out = sanitizeArgs({ items });
  assert.equal(out.items.length, 51);
  assert.deepEqual(out.items.slice(0, 50), items.slice(0, 50));
  assert.equal(out.items[50], '…[truncated 10 more]');
  // Arrays at exactly the limit are left alone.
  assert.equal(sanitizeArgs({ items: Array.from({ length: 50 }, (_, i) => i) }).items.length, 50);
});

test('resolvePolicy: unset env gives the allow-all shape', () => {
  assert.deepEqual(resolvePolicy({}), { default: 'allow' });
  assert.deepEqual(resolvePolicy({ AHA_POLICY: '' }), { default: 'allow' });
  assert.deepEqual(resolvePolicy({ AHA_POLICY: 'full' }), { default: 'allow' });
});

test('resolvePolicy: "readonly" gives the fail-safe shape', () => {
  const policy = resolvePolicy({ AHA_POLICY: 'readonly' });
  assert.equal(policy.default, 'deny');
  assert.deepEqual(policy.allow, READONLY_TOOLS);
  // The exported const must not be aliased into the policy object.
  policy.allow.push('injected');
  assert.equal(READONLY_TOOLS.includes('injected'), false);
});

test('resolvePolicy: malformed JSON file throws with a message naming the problem', () => {
  const file = tmpFile('bad.json', '{ this is not json ');
  assert.throws(() => resolvePolicy({ AHA_POLICY: file }), /not valid JSON/);
});

test('resolvePolicy: unknown top-level key throws with a message naming the key', () => {
  const file = tmpFile('unknown-key.json', JSON.stringify({ defaul: 'allow' }));
  assert.throws(() => resolvePolicy({ AHA_POLICY: file }), /unknown policy key "defaul"/);
});

test('resolvePolicy: bad "default" value and invalid regex both throw descriptively', () => {
  const badDefault = tmpFile('bad-default.json', JSON.stringify({ default: 'maybe' }));
  assert.throws(() => resolvePolicy({ AHA_POLICY: badDefault }), /"default" must be "allow" or "deny"/);
  const badRegex = tmpFile('bad-regex.json', JSON.stringify({ blockedPatterns: [{ pattern: '(unclosed' }] }));
  assert.throws(() => resolvePolicy({ AHA_POLICY: badRegex }), /not a valid JS regex/);
  const missing = tmpFile('missing.json', '');
  fs.unlinkSync(missing);
  assert.throws(() => resolvePolicy({ AHA_POLICY: missing }), /cannot read policy file/);
});

// --- ask mode ----------------------------------------------------------------

test('resolvePolicy: "interactive" gives the ask-everything shape', () => {
  assert.deepEqual(resolvePolicy({ AHA_POLICY: 'interactive' }), { default: 'ask' });
});

test('resolvePolicy: file policies accept an "ask" list and default:"ask"', () => {
  const file = tmpFile('ask-policy.json', JSON.stringify({
    default: 'ask',
    allow: ['browser_snapshot'],
    ask: ['browser_click'],
  }));
  const policy = resolvePolicy({ AHA_POLICY: file });
  assert.equal(policy.default, 'ask');
  assert.deepEqual(policy.allow, ['browser_snapshot']);
  assert.deepEqual(policy.ask, ['browser_click']);
  // "ask" is validated like the other lists.
  const badAsk = tmpFile('bad-ask.json', JSON.stringify({ ask: ['ok', 42] }));
  assert.throws(() => resolvePolicy({ AHA_POLICY: badAsk }), /policy "ask" must be an array of strings/);
});

test('checkCall: ask list beats the allow list and default-allow', () => {
  const bothLists = checkCall(
    { default: 'allow', allow: ['browser_click'], ask: ['browser_click'] },
    'browser_click',
    {},
  );
  assert.deepEqual(bothLists, { ask: true, reason: 'tool requires approval' });
  const defaultAllow = checkCall({ default: 'allow', ask: ['browser_click'] }, 'browser_click', {});
  assert.deepEqual(defaultAllow, { ask: true, reason: 'tool requires approval' });
  // A tool on neither list follows the default.
  assert.deepEqual(checkCall({ default: 'allow', ask: ['browser_click'] }, 'browser_type', {}), { allowed: true });
});

test('checkCall: default-ask catches unlisted tools; explicit allow still passes', () => {
  const interactive = resolvePolicy({ AHA_POLICY: 'interactive' });
  assert.deepEqual(checkCall(interactive, 'browser_click', {}), {
    ask: true,
    reason: 'default policy requires approval',
  });
  // An explicit allow list carves exceptions out of ask-everything.
  const withAllow = checkCall({ default: 'ask', allow: ['browser_snapshot'] }, 'browser_snapshot', {});
  assert.deepEqual(withAllow, { allowed: true });
});

test('checkCall: deny still beats ask', () => {
  const verdict = checkCall(
    { default: 'allow', deny: ['browser_evaluate'], ask: ['browser_evaluate'] },
    'browser_evaluate',
    {},
  );
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.reason, 'tool is on the deny list');
});

test('checkCall: hard blocks fire BEFORE ask (never prompt about what policy forbids)', () => {
  const askTool = { default: 'allow', ask: ['browser_navigate'] };
  // Blocked URL host wins over the ask list.
  const blockedUrl = checkCall(
    { ...askTool, urlHosts: { block: ['evil.example'] } },
    'browser_navigate',
    { url: 'https://evil.example/x' },
  );
  assert.equal(blockedUrl.allowed, false);
  assert.match(blockedUrl.reason, /url host "evil\.example" is blocked by policy/);
  assert.equal(blockedUrl.ask, undefined);
  // A blocked argument pattern wins over the ask list too.
  const blockedPattern = checkCall(
    { ...askTool, blockedPatterns: [{ pattern: 'secret', reason: 'no secrets' }] },
    'browser_navigate',
    { url: 'https://ok.example/?key=secret' },
  );
  assert.equal(blockedPattern.allowed, false);
  assert.equal(blockedPattern.reason, 'no secrets');
  assert.equal(blockedPattern.ask, undefined);
  // And a clean call from the same policy still asks.
  assert.deepEqual(checkCall(askTool, 'browser_navigate', { url: 'https://ok.example/' }), {
    ask: true,
    reason: 'tool requires approval',
  });
});

test('checkCall: urlHosts.allow restriction applies after allow/default, not to ask-list tools', () => {
  const policy = { default: 'allow', ask: ['browser_click'], urlHosts: { allow: ['good.example'] } };
  // default-allowed tool with an off-list URL host: denied as before.
  const denied = checkCall(policy, 'browser_navigate', { url: 'https://other.example/' });
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /url host "other\.example" is not on the allow list/);
  // ask-list tool with the same URL: held for a human instead (they can see
  // the URL in the preview) — the allow-list restriction does not pre-empt ask.
  const asked = checkCall(policy, 'browser_click', { url: 'https://other.example/' });
  assert.deepEqual(asked, { ask: true, reason: 'tool requires approval' });
});

// --- per-origin grants --------------------------------------------------------

test('resolvePolicy: accepts a valid grants array', () => {
  const file = tmpFile('grants.json', JSON.stringify({
    default: 'allow',
    ask: ['browser_click'],
    grants: [
      { host: 'good.example', allow: ['browser_click'] },
      { host: '*.trusted.com', allow: ['browser_navigate'] },
    ],
  }));
  const policy = resolvePolicy({ AHA_POLICY: file });
  assert.deepEqual(policy.grants, [
    { host: 'good.example', allow: ['browser_click'] },
    { host: '*.trusted.com', allow: ['browser_navigate'] },
  ]);
});

test('resolvePolicy: rejects malformed grants descriptively', () => {
  const bad = (doc, re) => {
    const file = tmpFile('bad-grants.json', JSON.stringify(doc));
    assert.throws(() => resolvePolicy({ AHA_POLICY: file }), re);
  };
  bad({ grants: 'nope' }, /"grants" must be an array/);
  bad({ grants: [{ allow: ['x'] }] }, /grants\[0\]\.host must be a non-empty string/);
  bad({ grants: [{ host: '', allow: ['x'] }] }, /grants\[0\]\.host must be a non-empty string/);
  bad({ grants: [{ host: 'a.b', allow: ['x'], extra: 1 }] }, /grants\[0\] has unknown key\(s\): extra/);
  bad({ grants: [{ host: 'a.b', allow: [] }] }, /grants\[0\]\.allow must be a non-empty array of non-empty strings/);
  bad({ grants: [{ host: 'a.b', allow: ['x', 42] }] }, /grants\[0\]\.allow must be a non-empty array of non-empty strings/);
  bad({ grants: [{ host: 'a.b', allow: [''] }] }, /grants\[0\]\.allow must be a non-empty array of non-empty strings/);
  bad({ grants: [null] }, /grants\[0\] must be an object/);
});

test('matchGrant: exact host and tool must both match', () => {
  const grants = [{ host: 'good.example', allow: ['browser_click', 'browser_type'] }];
  assert.deepEqual(matchGrant(grants, 'good.example', 'browser_click'), {
    matched: true,
    pattern: 'good.example',
  });
  assert.deepEqual(matchGrant(grants, 'good.example', 'browser_navigate'), { matched: false });
  assert.deepEqual(matchGrant(grants, 'other.example', 'browser_click'), { matched: false });
});

test('matchGrant: wildcard mirrors the urlHosts semantics (base host AND subdomains)', () => {
  const grants = [{ host: '*.example.com', allow: ['browser_click'] }];
  // Mirrors hostMatches as used by checkUrlHostsBlock: "*.x" matches the base
  // host x AND any subdomain (see "urlHosts.block wildcard blocks the base
  // host and subdomains" above).
  assert.equal(matchGrant(grants, 'a.b.example.com', 'browser_click').matched, true);
  assert.equal(matchGrant(grants, 'example.com', 'browser_click').matched, true);
  assert.equal(matchGrant(grants, 'notexample.com', 'browser_click').matched, false);
  assert.equal(matchGrant(grants, 'aexample.com', 'browser_click').matched, false);
});

test('matchGrant: first matching grant wins; empty/absent grants never match', () => {
  const grants = [
    { host: 'good.example', allow: ['browser_click'] },
    { host: 'good.example', allow: ['browser_type'] },
  ];
  // Host matches both; only the second allows the tool.
  assert.deepEqual(matchGrant(grants, 'good.example', 'browser_type'), {
    matched: true,
    pattern: 'good.example',
  });
  assert.deepEqual(matchGrant([], 'good.example', 'browser_click'), { matched: false });
  assert.deepEqual(matchGrant(undefined, 'good.example', 'browser_click'), { matched: false });
});

test('checkCall ignores grants (grant resolution is the proxy\'s job)', () => {
  const policy = {
    default: 'allow',
    ask: ['browser_click'],
    grants: [{ host: 'good.example', allow: ['browser_click'] }],
  };
  // An ask verdict stays an ask verdict — checkCall never consults grants.
  assert.deepEqual(checkCall(policy, 'browser_click', {}), {
    ask: true,
    reason: 'tool requires approval',
  });
  // And grants can never loosen a hard block either.
  const blocked = checkCall(
    { ...policy, urlHosts: { block: ['evil.example'] } },
    'browser_click',
    { url: 'https://evil.example/x' },
  );
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason, /blocked by policy/);
});
