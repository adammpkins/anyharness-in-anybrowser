// Unit tests for src/redact.mjs — the opt-in snapshot-redaction module.
// Pure module, so everything here runs in-process with no daemon, no child
// process, no fs: exact regex semantics, Luhn math, application order,
// idempotency, redactContent part handling, and a perf bound on a ~100 KB
// synthetic snapshot.

import test from 'node:test';
import assert from 'node:assert/strict';
import { luhnValid, redactText, redactContent } from '../src/redact.mjs';

// --- luhnValid ---------------------------------------------------------------

test('luhnValid: canonical 16-digit test number passes', () => {
  assert.equal(luhnValid('4242424242424242'), true);
});

test('luhnValid: last digit off by one fails', () => {
  assert.equal(luhnValid('4242424242424241'), false);
});

test('luhnValid: 13-digit form passes', () => {
  assert.equal(luhnValid('4222222222222'), true);
});

test('luhnValid: 15-digit Amex form passes', () => {
  assert.equal(luhnValid('378282246310005'), true);
});

test('luhnValid: empty string is false (total function)', () => {
  assert.equal(luhnValid(''), false);
});

test('luhnValid: non-digit input is false, never throws', () => {
  assert.equal(luhnValid('4242abc'), false);
  assert.equal(luhnValid(null), false);
  assert.equal(luhnValid(undefined), false);
});

// --- card family -------------------------------------------------------------

test('card: plain 16 digits masked', () => {
  const r = redactText('card 4242424242424242 end');
  assert.equal(r.text, 'card [REDACTED:card] end');
  assert.equal(r.hits, 1);
});

test('card: single-space grouping masked', () => {
  const r = redactText('pay 4242 4242 4242 4242 now');
  assert.equal(r.text, 'pay [REDACTED:card] now');
  assert.equal(r.hits, 1);
});

test('card: hyphen grouping masked', () => {
  const r = redactText('pay 4242-4242-4242-4242 now');
  assert.equal(r.text, 'pay [REDACTED:card] now');
  assert.equal(r.hits, 1);
});

test('card: 13-digit form masked', () => {
  const r = redactText('no 4222222222222 ok');
  assert.equal(r.text, 'no [REDACTED:card] ok');
  assert.equal(r.hits, 1);
});

test('card: 19-digit form masked', () => {
  const r = redactText('no 4242424242424242428 ok');
  assert.equal(r.text, 'no [REDACTED:card] ok');
  assert.equal(r.hits, 1);
});

test('card: invalid-Luhn 16 digits untouched', () => {
  const r = redactText('no 4242424242424241 ok');
  assert.equal(r.text, 'no 4242424242424241 ok');
  assert.equal(r.hits, 0);
});

test('card: 20-digit run never matches (trailing \\b fails at every depth)', () => {
  const r = redactText('run 12345678901234567890 end');
  assert.equal(r.text, 'run 12345678901234567890 end');
  assert.equal(r.hits, 0);
});

test('card: 12-digit run never matches (below the 13-digit floor)', () => {
  const r = redactText('run 123456789012 end');
  assert.equal(r.text, 'run 123456789012 end');
  assert.equal(r.hits, 0);
});

test('card: two cards in one line both masked, hits === 2', () => {
  const r = redactText('A 4242424242424242 B 4111111111111111');
  assert.equal(r.text, 'A [REDACTED:card] B [REDACTED:card]');
  assert.equal(r.hits, 2);
});

test('card: double-space grouping untouched (only standard single-separator formatting is covered)', () => {
  const r = redactText('no 4242  4242 4242 4242 ok');
  assert.equal(r.text, 'no 4242  4242 4242 4242 ok');
  assert.equal(r.hits, 0);
});

// --- IBAN family ---------------------------------------------------------------

test('iban: standard German IBAN masked', () => {
  const r = redactText('to DE89370400440532013000 now');
  assert.equal(r.text, 'to [REDACTED:iban] now');
  assert.equal(r.hits, 1);
});

test('iban: 15-char total (minimum) masked', () => {
  const r = redactText('to DE8937040044013 now');
  assert.equal(r.text, 'to [REDACTED:iban] now');
  assert.equal(r.hits, 1);
});

test('iban: 14-char total (one short) untouched', () => {
  const r = redactText('to DE893704004405 now');
  assert.equal(r.text, 'to DE893704004405 now');
  assert.equal(r.hits, 0);
});

test('iban: lowercase untouched', () => {
  const r = redactText('to de89370400440532013000 now');
  assert.equal(r.text, 'to de89370400440532013000 now');
  assert.equal(r.hits, 0);
});

test('iban: 35-char total (one over) untouched', () => {
  const r = redactText('to DE89370400440532013000ABCDEF123456789 now');
  assert.equal(r.text, 'to DE89370400440532013000ABCDEF123456789 now');
  assert.equal(r.hits, 0);
});

// --- apikey family ---------------------------------------------------------------

test('apikey: sk- prefix (20 chars) masked', () => {
  const r = redactText('key sk-abcdefghijklmnopqrst end');
  assert.equal(r.text, 'key [REDACTED:apikey] end');
  assert.equal(r.hits, 1);
});

test('apikey: AWS access key id (AKIA + 16) masked', () => {
  const r = redactText('key AKIAIOSFODNN7EXAMPLE end');
  assert.equal(r.text, 'key [REDACTED:apikey] end');
  assert.equal(r.hits, 1);
});

test('apikey: GitHub personal token (ghp_ + 36) masked', () => {
  const r = redactText('key ghp_AbCdEf1234567890AbCdEf1234567890abcd end');
  assert.equal(r.text, 'key [REDACTED:apikey] end');
  assert.equal(r.hits, 1);
});

test('apikey: GitHub OAuth token (gho_ + 36) masked', () => {
  const r = redactText('key gho_XyZ9WvU8tS7rQ6pO5nM4lK3jH2gF1dCbA9eD end');
  assert.equal(r.text, 'key [REDACTED:apikey] end');
  assert.equal(r.hits, 1);
});

test('apikey: GitHub fine-grained token (github_pat_ + 22) masked', () => {
  const r = redactText('key github_pat_abcdefghijklmnopqrstuv end');
  assert.equal(r.text, 'key [REDACTED:apikey] end');
  assert.equal(r.hits, 1);
});

test('apikey: Slack bot token (xoxb- + 12) masked', () => {
  const r = redactText('key xoxb-abcdefghijkl end');
  assert.equal(r.text, 'key [REDACTED:apikey] end');
  assert.equal(r.hits, 1);
});

test('apikey: Google API key (AIza + 35) masked', () => {
  const r = redactText('key AIzaBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 end');
  assert.equal(r.text, 'key [REDACTED:apikey] end');
  assert.equal(r.hits, 1);
});

test('apikey: GitLab PAT (glpat- + 22) masked', () => {
  const r = redactText('key glpat-abcdefghijklmnopqrstuv end');
  assert.equal(r.text, 'key [REDACTED:apikey] end');
  assert.equal(r.hits, 1);
});

test('apikey: sk- with only 15 chars untouched (too short)', () => {
  const r = redactText('key sk-abcdefghijklmno end');
  assert.equal(r.text, 'key sk-abcdefghijklmno end');
  assert.equal(r.hits, 0);
});

test('apikey: AKIA with only 15 chars untouched (too short)', () => {
  const r = redactText('key AKIAABCDEFGHIJKLMNO end');
  assert.equal(r.text, 'key AKIAABCDEFGHIJKLMNO end');
  assert.equal(r.hits, 0);
});

// --- bearer family ---------------------------------------------------------------

test('bearer: 18-char token masked, word kept', () => {
  const r = redactText('Authorization: Bearer abcdef1234567890XY');
  assert.equal(r.text, 'Authorization: Bearer [REDACTED:token]');
  assert.equal(r.hits, 1);
});

test('bearer: 15-char token untouched (below the 16-char floor)', () => {
  const r = redactText('Authorization: Bearer abcdefghijklmno');
  assert.equal(r.text, 'Authorization: Bearer abcdefghijklmno');
  assert.equal(r.hits, 0);
});

test('bearer: lowercase "bearer" masked and normalized to "Bearer"', () => {
  const r = redactText('authorization: bearer abcdef1234567890XY');
  assert.equal(r.text, 'authorization: Bearer [REDACTED:token]');
  assert.equal(r.hits, 1);
});

test('bearer: "Bearer," with no token untouched', () => {
  const r = redactText('value Bearer, nothing after');
  assert.equal(r.text, 'value Bearer, nothing after');
  assert.equal(r.hits, 0);
});

// --- private-key family ---------------------------------------------------------------

const PEM_BLOCK = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEpAIBAAKCAQEA7v5x',
  '-----END RSA PRIVATE KEY-----',
].join('\n');

test('private-key: full PEM block becomes ONE label; inner base64 not double-matched', () => {
  const r = redactText(`secret:\n${PEM_BLOCK}\ndone`);
  assert.equal(r.text, 'secret:\n[REDACTED:private-key]\ndone');
  assert.equal(r.hits, 1);
  assert.ok(!r.text.includes('MIIEpAIBAAKCAQEA7v5x'), 'inner base64 must be gone');
});

test('private-key: BEGIN without its END left alone (no partial match)', () => {
  const r = redactText('-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7v5x');
  assert.equal(r.text, '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7v5x');
  assert.equal(r.hits, 0);
});

// --- cross-family behavior ---------------------------------------------------------------

test('interaction: card + IBAN in one text both masked, hits === 2', () => {
  const r = redactText('pay 4242424242424242 to DE89370400440532013000 now');
  assert.equal(r.text, 'pay [REDACTED:card] to [REDACTED:iban] now');
  assert.equal(r.hits, 2);
});

test('idempotency: re-running redactText on its own output changes nothing', () => {
  const mixed = [
    'card 4242424242424242',
    'iban DE89370400440532013000',
    'key sk-abcdefghijklmnopqrst',
    'Authorization: Bearer abcdef1234567890XY',
    PEM_BLOCK,
  ].join('\n');
  const once = redactText(mixed);
  assert.equal(once.hits, 5, 'all five families fire on the mixed sample');
  const twice = redactText(once.text);
  assert.equal(twice.text, once.text);
  assert.equal(twice.hits, 0);
});

test('non-match sanity: emails, phones, dates, prose and a tokenless URL pass byte-identical', () => {
  const s =
    'Contact user@example.com or call +1 555 123 4567 about the 2026-12-29 ' +
    'shipment at https://example.com/page?x=1 — plain prose, nothing sensitive.';
  const r = redactText(s);
  assert.equal(r.text, s);
  assert.equal(r.hits, 0);
});

// --- redactContent ---------------------------------------------------------------

test('redactContent: text parts masked into NEW objects; input never mutated', () => {
  const input = [{ type: 'text', text: 'card 4242424242424242' }];
  const r = redactContent(input);
  assert.equal(r.parts[0].text, 'card [REDACTED:card]');
  assert.equal(r.hits, 1);
  assert.notEqual(r.parts[0], input[0], 'text part must be replaced, not mutated in place');
  assert.equal(input[0].text, 'card 4242424242424242', 'input part keeps its raw text');
});

test('redactContent: image parts pass through BY REFERENCE', () => {
  const img = { type: 'image', data: 'aW1hZ2UtYnl0ZXM=', mimeType: 'image/png' };
  const r = redactContent([img]);
  assert.equal(r.parts[0], img, 'non-text parts must be the same object');
  assert.equal(r.hits, 0);
});

test('redactContent: mixed array — hits summed, unknown shapes by reference', () => {
  const img = { type: 'image', data: 'aW1hZ2UtYnl0ZXM=', mimeType: 'image/png' };
  const odd = { foo: 1 };
  const r = redactContent([
    { type: 'text', text: 'key sk-abcdefghijklmnopqrst and DE89370400440532013000' },
    img,
    odd,
  ]);
  assert.equal(r.parts[0].text, 'key [REDACTED:apikey] and [REDACTED:iban]');
  assert.equal(r.parts[1], img);
  assert.equal(r.parts[2], odd);
  assert.equal(r.hits, 2);
});

// --- performance ---------------------------------------------------------------

test('perf: ~100 KB synthetic snapshot redacts in under 500 ms', () => {
  const line = '- generic [ref=e42] "row amount 1,234.56"\n';
  let big = '';
  for (let i = 0; i < 2500; i++) big += line;
  big +=
    'card 4242424242424242\n' +
    'iban DE89370400440532013000\n' +
    'key sk-abcdefghijklmnopqrst\n' +
    'Authorization: Bearer abcdef1234567890XY\n';
  assert.ok(big.length >= 100_000, `fixture is ~100 KB (got ${big.length})`);
  const t0 = Date.now();
  const r = redactText(big);
  const elapsed = Date.now() - t0;
  assert.equal(r.hits, 4);
  assert.ok(elapsed < 500, `redaction took ${elapsed} ms (want < 500)`);
});
