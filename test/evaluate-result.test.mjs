// Unit tests for src/evaluate-result.mjs — the pure parser for playwright-mcp's
// wrapped browser_evaluate output, extracted from the daemon's /page-state
// route. The first fixture is the EXACT live-probed wire format (2026-12-28):
// if upstream changes the wrapping convention, this test goes red first.

import test from 'node:test';
import assert from 'node:assert/strict';
import { extractEvaluateResult, parseEvaluateResult } from '../src/evaluate-result.mjs';

// Live-probed evaluate result, verbatim. Note the trailing ``` fence line
// after the js block — the text part ends there.
const LIVE_FIXTURE = [
  '### Result',
  '{',
  '  "url": "https://nostalgica.lol/@xXAdamXx",',
  '  "title": "@xXAdamXx - Nostalgica"',
  '}',
  '### Ran Playwright code',
  '```js',
  "await page.evaluate('() => ({ url: location.href, title: document.title })');",
  '```',
].join('\n');

test('live-probed fixture parses to { url, title }', () => {
  assert.deepEqual(parseEvaluateResult(LIVE_FIXTURE), {
    url: 'https://nostalgica.lol/@xXAdamXx',
    title: '@xXAdamXx - Nostalgica',
  });
});

test('extractEvaluateResult takes the marker section, ignoring the echoed code', () => {
  const section = extractEvaluateResult(LIVE_FIXTURE);
  assert.equal(
    section,
    '{\n  "url": "https://nostalgica.lol/@xXAdamXx",\n  "title": "@xXAdamXx - Nostalgica"\n}',
  );
});

test('marker-less text: balanced-brace fallback handles braces and escaped quotes in strings', () => {
  const text =
    'noise before { "url": "https://example.com/a}", "title": "has } brace and \\" quote" } noise after';
  assert.equal(
    extractEvaluateResult(text),
    '{ "url": "https://example.com/a}", "title": "has } brace and \\" quote" }',
  );
  assert.deepEqual(parseEvaluateResult(text), {
    url: 'https://example.com/a}',
    title: 'has } brace and " quote',
  });
});

test('empty section between markers falls back to the brace scan', () => {
  const text = [
    '### Result',
    '',
    '### Ran Playwright code',
    '{"url":"https://e.example/","title":"t"}',
  ].join('\n');
  assert.equal(extractEvaluateResult(text), '{"url":"https://e.example/","title":"t"}');
  assert.deepEqual(parseEvaluateResult(text), { url: 'https://e.example/', title: 't' });
});

test('missing title parses with title: null', () => {
  assert.deepEqual(parseEvaluateResult('{"url":"https://e.example/"}'), {
    url: 'https://e.example/',
    title: null,
  });
});

test('non-object JSON values are rejected', () => {
  // No braces at all -> nothing to extract.
  assert.equal(parseEvaluateResult('"str"'), null);
  assert.equal(parseEvaluateResult('42'), null);
  assert.equal(parseEvaluateResult('[1,2]'), null);
  // Braces present but no string url.
  assert.equal(parseEvaluateResult('{"a":1}'), null);
  assert.equal(parseEvaluateResult('{"url":42}'), null);
  // Unparseable garbage.
  assert.equal(parseEvaluateResult('{{{'), null);
  assert.equal(parseEvaluateResult('not json at all'), null);
});

test('non-string input is rejected', () => {
  assert.equal(extractEvaluateResult(undefined), null);
  assert.equal(extractEvaluateResult(null), null);
  assert.equal(extractEvaluateResult(42), null);
  assert.equal(parseEvaluateResult(undefined), null);
});
