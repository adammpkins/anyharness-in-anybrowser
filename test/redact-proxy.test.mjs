// Integration tests for opt-in snapshot redaction (AHA_REDACT) in aha-mcp:
// the identity no-op when unset, masking on the forward path (text results
// and daemon error text), masking on the observation tools, image-part
// passthrough, the additive `redacted` journal field, and the banner
// segment. Mirrors the harness from test/tasks-proxy.test.mjs — one shared
// in-process mock daemon on an ephemeral port (listen 0), each test spawns
// its OWN aha-mcp child with the waitForReady() poller; secret-bearing text
// round-trips through the real forward path via fake_echo_tool (which echoes
// its arguments), and the mock's nextCallError knob stands in for a
// daemon-side tool failure.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockDaemon, TINY_PNG_BASE64 } from '../scripts/mock-daemon.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'src', 'mcp', 'server.mjs');
const RPC_TIMEOUT_MS = 10_000;

let mock; // in-process mock daemon http.Server (shared by all tests here)
let base; // http://127.0.0.1:<ephemeral port>
const tmpDirs = [];

before(async () => {
  mock = createMockDaemon();
  await new Promise((res) => mock.listen(0, '127.0.0.1', res));
  base = `http://127.0.0.1:${mock.address().port}`;
});

after(async () => {
  if (mock) await new Promise((res) => mock.close(res));
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aha-redact-proxy-'));
  tmpDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/** Spawn aha-mcp against the shared mock with extra env; speak JSON-RPC to it. */
function spawnProxy(extraEnv) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: { ...process.env, AHA_DAEMON_URL: base, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdoutBuf = '';
  let stderrBuf = '';
  let nextId = 0;
  const pending = new Map();
  child.stderr.on('data', (d) => (stderrBuf += d.toString()));
  child.stdout.on('data', (d) => {
    stdoutBuf += d.toString();
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.method) continue; // server->client frames/notifications: ignore here
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(`jsonrpc error: ${JSON.stringify(msg.error)}`));
        else p.resolve(msg.result);
      }
    }
  });
  function rpc(method, params) {
    const id = ++nextId;
    const msg = { jsonrpc: '2.0', id, method };
    if (params !== undefined) msg.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method} (child stderr: ${stderrBuf.trim() || '<empty>'})`));
      }, RPC_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify(msg) + '\n');
    });
  }
  async function initialize(capabilities = {}) {
    const result = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities,
      clientInfo: { name: 'aha-redact-test', version: '0.0.0' },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return result;
  }
  // The ready banner is printed after server.connect; poll until it lands
  // (or the child dies) so banner assertions are deterministic.
  async function waitForReady(timeoutMs = RPC_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    while (!/\[aha-mcp\] ready/.test(stderrBuf)) {
      if (child.exitCode !== null) {
        throw new Error(`child exited ${child.exitCode} before ready (stderr: ${stderrBuf.trim()})`);
      }
      if (Date.now() > deadline) {
        throw new Error(`timeout waiting for ready banner (stderr: ${stderrBuf.trim() || '<empty>'})`);
      }
      await sleep(50);
    }
  }
  async function kill() {
    const exited = new Promise((res) => {
      if (child.exitCode !== null) return res();
      child.once('exit', res);
    });
    child.kill();
    await Promise.race([exited, sleep(5000)]);
  }
  return { child, rpc, initialize, kill, waitForReady, getStderr: () => stderrBuf };
}

// Reset the mock's knobs between tests (default: no forced error, scheduler
// disabled — like a stock daemon).
function resetMock() {
  mock.nextCallError = null;
  mock.tasksEnabled = false;
  mock.tasks = [];
  mock.taskRuns = [];
}

test('default off: raw digits pass through, banner says redact: off, journal has no redacted field', async () => {
  const journalFile = tmpFile('session.jsonl', '');
  const p = spawnProxy({ AHA_JOURNAL: journalFile });
  try {
    await p.waitForReady();
    assert.match(p.getStderr(), /redact: off/, 'banner must pin the default-off state');
    await p.initialize({});
    const result = await p.rpc('tools/call', {
      name: 'fake_echo_tool',
      arguments: { message: 'card 4242 4242 4242 4242' },
    });
    assert.notEqual(result.isError, true);
    assert.equal(result.content[0].text, 'echo: {"message":"card 4242 4242 4242 4242"}',
      'with AHA_REDACT unset the result is byte-identical to the raw daemon text');

    const lines = fs.readFileSync(journalFile, 'utf8').split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 1);
    const line = JSON.parse(lines[0]);
    assert.equal(line.tool, 'fake_echo_tool');
    assert.ok(!('redacted' in line), 'the additive redacted field must be absent when nothing was masked');
  } finally {
    await p.kill();
  }
});

test('on, forward path: card masked in the client text, journal carries redacted: 1', async () => {
  const journalFile = tmpFile('session.jsonl', '');
  const p = spawnProxy({ AHA_REDACT: 'on', AHA_JOURNAL: journalFile });
  try {
    await p.waitForReady();
    assert.match(p.getStderr(), /redact: on/);
    await p.initialize({});
    const result = await p.rpc('tools/call', {
      name: 'fake_echo_tool',
      arguments: { message: 'card 4242 4242 4242 4242' },
    });
    assert.notEqual(result.isError, true);
    assert.equal(result.content[0].text, 'echo: {"message":"card [REDACTED:card]"}');
    assert.doesNotMatch(result.content[0].text, /4242 4242 4242 4242/);
    assert.doesNotMatch(result.content[0].text, /4242424242424242/);

    const lines = fs.readFileSync(journalFile, 'utf8').split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 1);
    const line = JSON.parse(lines[0]);
    assert.equal(line.ok, true);
    assert.equal(line.redacted, 1, 'the journal record carries the hit count');
  } finally {
    await p.kill();
  }
});

test('observation tools: aha_task_runs output masked, aha_list_tasks passes through unchanged', async () => {
  const p = spawnProxy({ AHA_REDACT: 'on' });
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.tasksEnabled = true;
    mock.tasks = [
      { id: 'paycheck', schedule: 'daily 09:00', enabled: true, nextFire: null, lastRun: null },
    ];
    // The step's rendered text carries a fake IBAN (the mock's run records
    // are arbitrary JSON; the formatter renders whatever string sits in
    // `tool`).
    mock.taskRuns = [
      {
        ts: '2026-12-29T09:00:01.000Z',
        taskId: 'paycheck',
        trigger: 'schedule',
        status: 'error',
        durationMs: 1200,
        steps: [
          { tool: 'browser_navigate', ok: true },
          { tool: 'browser_evaluate DE89370400440532013000', ok: false },
        ],
      },
    ];

    const runs = await p.rpc('tools/call', { name: 'aha_task_runs', arguments: {} });
    assert.notEqual(runs.isError, true);
    assert.equal(
      runs.content[0].text,
      'paycheck 2026-12-29T09:00:01.000Z error (1.2s) steps: browser_navigate ok, browser_evaluate [REDACTED:iban] fail',
    );
    assert.doesNotMatch(runs.content[0].text, /DE89370400440532013000/);

    const tasks = await p.rpc('tools/call', { name: 'aha_list_tasks', arguments: {} });
    assert.notEqual(tasks.isError, true);
    assert.equal(
      tasks.content[0].text,
      '1 scheduled task on the daemon:\npaycheck — daily 09:00 — next — — last —',
      'secret-free observation output passes through byte-identical',
    );
  } finally {
    resetMock();
    await p.kill();
  }
});

test('daemon error text: sk- key in the error is masked, journal carries redacted: 1', async () => {
  const journalFile = tmpFile('session.jsonl', '');
  const p = spawnProxy({ AHA_REDACT: 'on', AHA_JOURNAL: journalFile });
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.nextCallError = 'page.goto: https://bank.example/login?key=sk-abcdefghij1234567890 failed';
    const result = await p.rpc('tools/call', { name: 'no_such_tool', arguments: {} });
    assert.equal(result.isError, true);
    assert.equal(
      result.content[0].text,
      'aha-daemon error: page.goto: https://bank.example/login?key=[REDACTED:apikey] failed',
    );
    assert.doesNotMatch(result.content[0].text, /sk-abcdefghij1234567890/);

    const lines = fs.readFileSync(journalFile, 'utf8').split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 1);
    const line = JSON.parse(lines[0]);
    assert.equal(line.tool, 'no_such_tool');
    assert.equal(line.ok, false);
    assert.equal(line.redacted, 1);
  } finally {
    resetMock();
    await p.kill();
  }
});

test('image passthrough with redact on: the image part is untouched', async () => {
  const p = spawnProxy({ AHA_REDACT: 'on' });
  try {
    await p.waitForReady();
    await p.initialize({});
    const result = await p.rpc('tools/call', { name: 'fake_image_tool', arguments: {} });
    assert.notEqual(result.isError, true);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'image');
    assert.equal(result.content[0].data, TINY_PNG_BASE64, 'non-text parts pass through intact');
    assert.equal(result.content[0].mimeType, 'image/png');
  } finally {
    await p.kill();
  }
});

test('journal-independent: AHA_REDACT=on with no journal still masks, no crash', async () => {
  const p = spawnProxy({ AHA_REDACT: 'on' });
  try {
    await p.waitForReady();
    assert.match(p.getStderr(), /journal: off.*redact: on/);
    await p.initialize({});
    const result = await p.rpc('tools/call', {
      name: 'fake_echo_tool',
      arguments: { message: 'pay 4111111111111111 now' },
    });
    assert.notEqual(result.isError, true);
    assert.equal(result.content[0].text, 'echo: {"message":"pay [REDACTED:card] now"}');
  } finally {
    await p.kill();
  }
});
