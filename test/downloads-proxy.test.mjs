// Integration tests for aha-mcp's aha_list_downloads proxy tool: visibility
// in tools/list, the 503-when-disabled contract, listing finished downloads
// (comma-formatted sizes, journal line with args:{}), the empty-list message,
// and readonly/deny policy coverage. Mirrors the harness from
// test/grant-proxy.test.mjs — one shared in-process mock daemon on an
// ephemeral port (listen 0), each test spawns its OWN aha-mcp child with the
// waitForReady() poller; the mock's downloadsEnabled/downloads knobs stand in
// for the daemon's watched directory, and callCount proves the tool never
// hits POST /call.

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aha-downloads-proxy-'));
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
      clientInfo: { name: 'aha-downloads-test', version: '0.0.0' },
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

test('tools/list exposes aha_list_downloads alongside the daemon tools', async () => {
  const p = spawnProxy({});
  try {
    await p.waitForReady();
    await p.initialize({});
    const result = await p.rpc('tools/list', {});
    const names = result.tools.map((t) => t.name);
    for (const t of TOOLS) assert.ok(names.includes(t.name), `daemon tool missing: ${t.name}`);
    const tool = result.tools.find((t) => t.name === 'aha_list_downloads');
    assert.ok(tool, 'aha_list_downloads is listed');
    assert.deepEqual(tool.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
    assert.match(tool.description, /download/i);
    // The proxy appends three observation tools (aha_list_downloads plus
    // aha_list_tasks / aha_task_runs — see test/tasks-proxy.test.mjs).
    assert.equal(result.tools.length, TOOLS.length + 3, 'exactly three proxy-added tools');
  } finally {
    await p.kill();
  }
});

test('daemon without download watching: helpful error, /call never touched', async () => {
  const p = spawnProxy({});
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.downloadsEnabled = false;
    const before = mock.callCount;
    const result = await p.rpc('tools/call', { name: 'aha_list_downloads', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not enabled.*AHA_DOWNLOAD_DIR/);
    assert.equal(mock.callCount, before, 'aha_list_downloads must not hit POST /call');
  } finally {
    await p.kill();
  }
});

test('finished downloads are listed with formatted sizes; journal records args {}', async () => {
  const journalFile = tmpFile('session.jsonl', '');
  const p = spawnProxy({ AHA_JOURNAL: journalFile });
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.downloadsEnabled = true;
    const now = Date.now();
    mock.downloads = [{ name: 'report.pdf', size: 12345, mtime: new Date(now - 42_000).toISOString() }];
    const before = mock.callCount;
    const result = await p.rpc('tools/call', { name: 'aha_list_downloads', arguments: {} });
    assert.notEqual(result.isError, true);
    assert.match(result.content[0].text, /report\.pdf/);
    assert.match(result.content[0].text, /12,345/);
    assert.match(result.content[0].text, /1 new file in mock since daemon start:/);
    assert.equal(mock.callCount, before, 'aha_list_downloads must not hit POST /call');

    const lines = fs.readFileSync(journalFile, 'utf8').split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 1);
    const line = JSON.parse(lines[0]);
    assert.equal(line.tool, 'aha_list_downloads');
    assert.equal(line.ok, true);
    assert.deepEqual(line.args, {});

    // With firstSeenMs present, the full line format includes the seen age.
    mock.downloads = [
      { name: 'report.pdf', size: 12345, mtime: new Date(now - 42_000).toISOString(), firstSeenMs: now - 60_000 },
    ];
    const again = await p.rpc('tools/call', { name: 'aha_list_downloads', arguments: {} });
    assert.match(again.content[0].text, /report\.pdf — 12,345 B — \d+ s ago \(seen 1 m ago\)/);
  } finally {
    mock.downloadsEnabled = false;
    mock.downloads = [];
    await p.kill();
  }
});

test('enabled but empty: "no downloads" message', async () => {
  const p = spawnProxy({});
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.downloadsEnabled = true;
    mock.downloads = [];
    const result = await p.rpc('tools/call', { name: 'aha_list_downloads', arguments: {} });
    assert.notEqual(result.isError, true);
    assert.match(result.content[0].text, /no downloads in mock since daemon start/);
  } finally {
    mock.downloadsEnabled = false;
    await p.kill();
  }
});

test('readonly preset allows aha_list_downloads; an explicit deny blocks it before the daemon', async () => {
  const p = spawnProxy({ AHA_POLICY: 'readonly' });
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.downloadsEnabled = true;
    mock.downloads = [];
    const before = mock.callCount;
    const ok = await p.rpc('tools/call', { name: 'aha_list_downloads', arguments: {} });
    assert.notEqual(ok.isError, true, 'readonly preset must allow the observation tool');
    assert.equal(mock.callCount, before, 'aha_list_downloads must not hit POST /call');
  } finally {
    mock.downloadsEnabled = false;
    await p.kill();
  }

  const denyPolicy = tmpFile('policy.json', JSON.stringify({ default: 'allow', deny: ['aha_list_downloads'] }));
  const q = spawnProxy({ AHA_POLICY: denyPolicy });
  try {
    await q.waitForReady();
    await q.initialize({});
    const before = mock.callCount;
    const denied = await q.rpc('tools/call', { name: 'aha_list_downloads', arguments: {} });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /denied/);
    assert.equal(mock.callCount, before, 'denied call must not reach the daemon');
  } finally {
    await q.kill();
  }
});
