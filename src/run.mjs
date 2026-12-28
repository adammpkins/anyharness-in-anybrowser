#!/usr/bin/env node
// aha-run — run a batch of ops against the aha-daemon.
// The daemon stays alive between runs, so the SAME browser tab/window is reused.
//
// Usage: aha-run ops.json           # or: node src/run.mjs ops.json
//
// Daemon URL comes from env AHA_DAEMON_URL (default http://127.0.0.1:7788).
//
// ops.json = [ op, ... ]
//   op = { name, arguments?, retry?: { max?, delayMs?, match? } }
//   retry.max     — attempts before giving up (default 1)
//   retry.delayMs — pause between attempts (default 1500)
//   retry.match   — string that must appear in the tool's RESULT section for the
//                   attempt to count as success. Matching is done against the
//                   "### Result" section only (see extractResultSection), NOT the
//                   full output: the full output also echoes the evaluate
//                   function's SOURCE ("### Ran Playwright code"), so a sentinel
//                   literal appearing in that source would match on attempt 1
//                   regardless of the real result and silently disable retries.
//
// Prints one section per op: "### <name>" then the content (or error).
// Image content objects render as "[image <mimeType> ~<kb>KB]" (no base64 dump).
// Attempt failures go to stderr as "[op N name] attempt i/max: ...".

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

/**
 * Return only the "### Result" section of a playwright-mcp tool output:
 * everything after the line starting with "### Result", up to the next line
 * starting with "### " (or end of text), trimmed. If there is no "### Result"
 * line, the input is returned unchanged.
 *
 * Used so retry.match is tested against the real result, not against the
 * echoed source code that appears elsewhere in the same output.
 */
export function extractResultSection(text) {
  if (typeof text !== 'string') return text;
  const lines = text.split('\n');
  const start = lines.findIndex(
    (l) => l.startsWith('### Result') && (l.length === 10 || /\s/.test(l[10])),
  );
  if (start === -1) return text;
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('### ')) break;
    out.push(lines[i]);
  }
  return out.join('\n').trim();
}

const BASE = process.env.AHA_DAEMON_URL || 'http://127.0.0.1:7788';

async function call(name, args) {
  const r = await fetch(`${BASE}/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, arguments: args ?? {} }),
  });
  let body;
  try { body = await r.json(); } catch { body = { ok: false, error: `http ${r.status}: ${await r.text()}` }; }
  return { status: r.status, body };
}

function renderContent(c) {
  if (typeof c === 'string') return c;
  if (c && typeof c === 'object' && c.type === 'image') {
    const kb = Math.round(((c.data?.length ?? 0) * 3) / 4 / 1024);
    return `[image ${c.mimeType || 'unknown'} ~${kb}KB]`;
  }
  return JSON.stringify(c);
}

function printOp(name, res) {
  console.log(`### ${name}${res.body.ok ? '' : ' (CALL ERROR)'}`);
  if (res.body.ok) {
    for (const c of res.body.content ?? []) console.log(renderContent(c));
    if (res.body.isError) console.log('(tool reported isError)');
  } else {
    console.log(res.body.error ?? JSON.stringify(res.body));
  }
}

async function main() {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: aha-run ops.json');
    process.exit(2);
  }
  const ops = JSON.parse(readFileSync(file, 'utf8'));

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const max = op.retry?.max ?? 1;
    const delayMs = op.retry?.delayMs ?? 1500;
    const match = op.retry?.match;
    let res;
    for (let attempt = 1; attempt <= max; attempt++) {
      res = await call(op.name, op.arguments);
      const joined = res.body.ok ? (res.body.content ?? []).map(renderContent).join('\n') : '';
      const failed =
        res.body.ok === false ||
        res.body.isError === true ||
        (match !== undefined && !extractResultSection(joined).includes(match));
      if (!failed || attempt === max) break;
      const msg = (res.body.error || joined || '(no output)').replace(/\s+/g, ' ').slice(0, 200);
      console.error(`[op ${i + 1} ${op.name}] attempt ${attempt}/${max} failed: ${msg}`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
    printOp(op.name, res);
  }
}

// Run main only when executed directly (not when imported, e.g. by tests).
const self = fileURLToPath(import.meta.url);
const arg1 = process.argv[1] ?? '';
const norm = (p) => p.replace(/\\/g, '/').toLowerCase();
const isMain = arg1 !== '' && (process.platform === 'win32' ? norm(arg1) === norm(self) : arg1 === self);
if (isMain) main();
