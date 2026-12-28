import test from 'node:test';
import assert from 'node:assert/strict';
import { extractResultSection } from '../src/run.mjs';

test('match literal present in the result section is found', () => {
  const text = [
    '### browser_evaluate',
    '### Result',
    'IMG_READY confirmed',
    '### Ran Playwright code',
    'async () => { return document.readyState; }',
  ].join('\n');
  const section = extractResultSection(text);
  assert.ok(section.includes('IMG_READY'));
});

test('literal present ONLY in the echoed-code section is not matched', () => {
  const text = [
    '### browser_evaluate',
    '### Result',
    'still waiting',
    '### Ran Playwright code',
    'async () => { return window.__img ? "IMG_READY" : "WAITING"; }',
  ].join('\n');
  const section = extractResultSection(text);
  assert.ok(!section.includes('IMG_READY'));
});

test('no "### Result" line: input returned unchanged', () => {
  const text =
    '### browser_navigate\n### Ran Playwright code\nawait page.goto("https://example.com");';
  assert.equal(extractResultSection(text), text);
  assert.equal(extractResultSection(''), '');
});

test('result section is cut at the next "### " heading', () => {
  const text = [
    '### browser_evaluate',
    '### Result',
    'line one',
    'line two',
    '### Page',
    '- Page URL: https://example.com/',
  ].join('\n');
  assert.equal(extractResultSection(text), 'line one\nline two');
});

test('realistic full tool output yields just the result text', () => {
  const text = [
    '### browser_evaluate',
    '### Result',
    '"WAITING:22"',
    '### Ran Playwright code',
    '```js',
    'await page.evaluate(() => {',
    '  return "WAITING:" + (window.__count ?? 0);',
    '});',
    '```',
    '### Page',
    '- Page URL: https://example.com/chat',
  ].join('\n');
  assert.equal(extractResultSection(text), '"WAITING:22"');
});
