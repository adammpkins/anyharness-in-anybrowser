// Integration tests for aha-mcp's aha_list_tasks / aha_task_runs proxy tools:
// visibility in tools/list, the 503-when-disabled contract (actionable hint),
// task-list formatting (schedule string, next fire, last-run age, disabled
// suffix), run-log formatting (per-step outcomes, newest first, ?task= filter,
// ?limit= cap, unknown-id 404), journaling with args as given, and
// readonly/deny policy coverage. Mirrors the harness from
// test/downloads-proxy.test.mjs — one shared in-process mock daemon on an
// ephemeral port (listen 0), each test spawns its OWN aha-mcp child with the
// waitForReady() poller; the mock's tasksEnabled/tasks/taskRuns knobs stand in
// for the daemon's scheduler state, and callCount proves the tools never hit
// POST /call.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockDaemon, TOOLS } from '../scripts/mock-daemon.mjs';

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aha-tasks-proxy-'));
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
      clientInfo: { name: 'aha-tasks-test', version: '0.0.0' },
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

// Reset the mock's scheduler knobs between tests (default: disabled, like a
// daemon started without AHA_SCHEDULE_FILE).
function resetMockTasks() {
  mock.tasksEnabled = false;
  mock.tasks = [];
  mock.taskRuns = [];
}

test('tools/list exposes both scheduled-task tools with their schemas', async () => {
  const p = spawnProxy({});
  try {
    await p.waitForReady();
    await p.initialize({});
    const result = await p.rpc('tools/list', {});
    const names = result.tools.map((t) => t.name);
    for (const t of TOOLS) assert.ok(names.includes(t.name), `daemon tool missing: ${t.name}`);
    assert.equal(result.tools.length, TOOLS.length + 3, 'exactly three proxy-added tools');
    const tasksTool = result.tools.find((t) => t.name === 'aha_list_tasks');
    assert.ok(tasksTool, 'aha_list_tasks is listed');
    assert.deepEqual(tasksTool.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
    assert.match(tasksTool.description, /scheduled tasks/i);
    const runsTool = result.tools.find((t) => t.name === 'aha_task_runs');
    assert.ok(runsTool, 'aha_task_runs is listed');
    assert.deepEqual(runsTool.inputSchema, {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'task id; omit for all tasks' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'max runs to return (default 20)' },
      },
      additionalProperties: false,
    });
    assert.match(runsTool.description, /runs/i);
  } finally {
    await p.kill();
  }
});

test('daemon without a schedule file: actionable 503 hint, /call never touched', async () => {
  const p = spawnProxy({});
  try {
    await p.waitForReady();
    await p.initialize({});
    resetMockTasks(); // tasksEnabled stays false
    const before = mock.callCount;
    const tasks = await p.rpc('tools/call', { name: 'aha_list_tasks', arguments: {} });
    assert.equal(tasks.isError, true);
    assert.match(tasks.content[0].text, /not enabled.*AHA_SCHEDULE_FILE/);
    assert.match(tasks.content[0].text, /restart/);
    const runs = await p.rpc('tools/call', { name: 'aha_task_runs', arguments: {} });
    assert.equal(runs.isError, true);
    assert.match(runs.content[0].text, /not enabled.*AHA_SCHEDULE_FILE/);
    assert.equal(mock.callCount, before, 'both tools must not hit POST /call');
  } finally {
    await p.kill();
  }
});

test('task list is formatted (schedule, next fire, last-run age, disabled); journal records args {}', async () => {
  const journalFile = tmpFile('session.jsonl', '');
  const p = spawnProxy({ AHA_JOURNAL: journalFile });
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.tasksEnabled = true;
    const now = Date.now();
    mock.tasks = [
      {
        id: 'morning-check',
        schedule: 'daily 06:30 (mon-fri)',
        enabled: true,
        nextFire: '2026-12-30T06:30:00.000Z',
        lastRun: { ts: new Date(now - 2 * 3600_000).toISOString(), status: 'ok' },
      },
      { id: 'hourly-snap', schedule: 'every 3600s', enabled: true, nextFire: null, lastRun: null },
      { id: 'paused', schedule: 'daily 09:00', enabled: false, nextFire: '2026-12-30T09:00:00.000Z', lastRun: null },
    ];
    const before = mock.callCount;
    const result = await p.rpc('tools/call', { name: 'aha_list_tasks', arguments: {} });
    assert.notEqual(result.isError, true);
    const text = result.content[0].text;
    assert.match(text, /3 scheduled tasks on the daemon:/);
    assert.match(text, /morning-check — daily 06:30 \(mon-fri\) — next 2026-12-30T06:30:00\.000Z — last ok \(2 h ago\)/);
    assert.match(text, /hourly-snap — every 3600s — next — — last —/);
    assert.match(text, /paused — daily 09:00 — next 2026-12-30T09:00:00\.000Z — last — \(disabled\)/);
    assert.equal(mock.callCount, before, 'aha_list_tasks must not hit POST /call');

    const lines = fs.readFileSync(journalFile, 'utf8').split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 1);
    const line = JSON.parse(lines[0]);
    assert.equal(line.tool, 'aha_list_tasks');
    assert.equal(line.ok, true);
    assert.deepEqual(line.args, {});
  } finally {
    resetMockTasks();
    await p.kill();
  }
});

test('enabled but empty: "no scheduled tasks" message', async () => {
  const p = spawnProxy({});
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.tasksEnabled = true;
    mock.tasks = [];
    const result = await p.rpc('tools/call', { name: 'aha_list_tasks', arguments: {} });
    assert.notEqual(result.isError, true);
    assert.match(result.content[0].text, /no scheduled tasks on the daemon/);
  } finally {
    resetMockTasks();
    await p.kill();
  }
});

test('runs: per-step outcomes newest first; ?task= filter; ?limit= cap; unknown id -> 404 text; journal keeps args as given', async () => {
  const journalFile = tmpFile('session.jsonl', '');
  const p = spawnProxy({ AHA_JOURNAL: journalFile });
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.tasksEnabled = true;
    mock.tasks = [
      { id: 'morning-check', schedule: 'daily 06:30 (mon-fri)', enabled: true, nextFire: null, lastRun: null },
      { id: 'hourly-snap', schedule: 'every 3600s', enabled: true, nextFire: null, lastRun: null },
    ];
    mock.taskRuns = [
      {
        ts: '2026-12-29T06:30:04.000Z',
        taskId: 'morning-check',
        trigger: 'schedule',
        status: 'ok',
        durationMs: 3200,
        steps: [{ tool: 'browser_navigate', ok: true }, { tool: 'browser_snapshot', ok: true }],
      },
      {
        ts: '2026-12-29T05:00:00.000Z',
        taskId: 'morning-check',
        trigger: 'catchup',
        status: 'error',
        durationMs: 1500,
        steps: [{ tool: 'browser_navigate', ok: true }, { tool: 'browser_evaluate', ok: false }],
      },
      {
        ts: '2026-12-28T12:00:00.000Z',
        taskId: 'hourly-snap',
        trigger: 'schedule',
        status: 'timeout',
        durationMs: 120000,
        steps: [],
      },
    ];
    const before = mock.callCount;

    // Full listing: one line per run, newest first, per-step outcomes.
    const all = await p.rpc('tools/call', { name: 'aha_task_runs', arguments: {} });
    assert.notEqual(all.isError, true);
    const allLines = all.content[0].text.split('\n');
    assert.equal(allLines.length, 3);
    assert.equal(
      allLines[0],
      'morning-check 2026-12-29T06:30:04.000Z ok (3.2s) steps: browser_navigate ok, browser_snapshot ok',
    );
    assert.equal(
      allLines[1],
      'morning-check 2026-12-29T05:00:00.000Z error (1.5s) steps: browser_navigate ok, browser_evaluate fail',
    );
    assert.equal(
      allLines[2],
      'hourly-snap 2026-12-28T12:00:00.000Z timeout (120.0s) steps: (no steps)',
    );

    // ?task= filter: only that task's runs.
    const filtered = await p.rpc('tools/call', { name: 'aha_task_runs', arguments: { task: 'morning-check' } });
    assert.notEqual(filtered.isError, true);
    const filteredLines = filtered.content[0].text.split('\n');
    assert.equal(filteredLines.length, 2);
    for (const l of filteredLines) assert.match(l, /^morning-check /);

    // ?limit= cap: only the newest N.
    const limited = await p.rpc('tools/call', { name: 'aha_task_runs', arguments: { limit: 1 } });
    assert.notEqual(limited.isError, true);
    assert.deepEqual(limited.content[0].text.split('\n'), [allLines[0]]);

    // Unknown task id: the daemon's 404 surfaces as an aha-daemon error.
    const unknown = await p.rpc('tools/call', { name: 'aha_task_runs', arguments: { task: 'nope' } });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /aha-daemon error: unknown task id/);

    // Zero runs: explicit message.
    mock.taskRuns = [];
    const empty = await p.rpc('tools/call', { name: 'aha_task_runs', arguments: {} });
    assert.notEqual(empty.isError, true);
    assert.match(empty.content[0].text, /no recorded runs/);

    assert.equal(mock.callCount, before, 'aha_task_runs must not hit POST /call');

    // Journal: one line per call, args exactly as given.
    const lines = fs.readFileSync(journalFile, 'utf8').split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 5);
    assert.equal(JSON.parse(lines[0]).tool, 'aha_task_runs');
    assert.deepEqual(JSON.parse(lines[0]).args, {});
    assert.deepEqual(JSON.parse(lines[1]).args, { task: 'morning-check' });
    assert.deepEqual(JSON.parse(lines[2]).args, { limit: 1 });
    assert.equal(JSON.parse(lines[3]).ok, false); // the 404 call
    assert.deepEqual(JSON.parse(lines[3]).args, { task: 'nope' });
  } finally {
    resetMockTasks();
    await p.kill();
  }
});

test('readonly preset allows both tools; an explicit deny blocks them before the daemon', async () => {
  const p = spawnProxy({ AHA_POLICY: 'readonly' });
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.tasksEnabled = true;
    mock.tasks = [{ id: 't', schedule: 'every 3600s', enabled: true, nextFire: null, lastRun: null }];
    mock.taskRuns = [];
    const before = mock.callCount;
    const okTasks = await p.rpc('tools/call', { name: 'aha_list_tasks', arguments: {} });
    assert.notEqual(okTasks.isError, true, 'readonly preset must allow aha_list_tasks');
    const okRuns = await p.rpc('tools/call', { name: 'aha_task_runs', arguments: {} });
    assert.notEqual(okRuns.isError, true, 'readonly preset must allow aha_task_runs');
    assert.equal(mock.callCount, before, 'both tools must not hit POST /call');
  } finally {
    resetMockTasks();
    await p.kill();
  }

  const denyPolicy = tmpFile('policy.json', JSON.stringify({ default: 'allow', deny: ['aha_list_tasks', 'aha_task_runs'] }));
  const q = spawnProxy({ AHA_POLICY: denyPolicy });
  try {
    await q.waitForReady();
    await q.initialize({});
    const before = mock.callCount;
    const deniedTasks = await q.rpc('tools/call', { name: 'aha_list_tasks', arguments: {} });
    assert.equal(deniedTasks.isError, true);
    assert.match(deniedTasks.content[0].text, /denied/);
    const deniedRuns = await q.rpc('tools/call', { name: 'aha_task_runs', arguments: {} });
    assert.equal(deniedRuns.isError, true);
    assert.match(deniedRuns.content[0].text, /denied/);
    assert.equal(mock.callCount, before, 'denied calls must not reach the daemon');
  } finally {
    await q.kill();
  }
});
