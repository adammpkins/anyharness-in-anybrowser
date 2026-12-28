// Integration tests for the aha-mcp trust layer: policy gating, the session
// journal, and invalid-policy startup behavior. Mirrors the harness from
// test/mcp-proxy.test.mjs — one shared in-process mock daemon on an ephemeral
// port (listen 0), and each test spawns its OWN aha-mcp child with the env it
// needs, speaking raw MCP JSON-RPC over the child's stdio. The mock daemon's
// callCount proves that denied calls never reach the daemon.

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aha-policy-proxy-'));
  tmpDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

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
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  async function kill() {
    const exited = new Promise((res) => {
      if (child.exitCode !== null) return res();
      child.once('exit', res);
    });
    child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  }
  return { child, rpc, kill, waitForReady, getStdout: () => stdoutBuf, getStderr: () => stderrBuf };
}

test('AHA_POLICY=readonly denies unlisted tools before they reach the daemon', async () => {
  const p = spawnProxy({ AHA_POLICY: 'readonly' });
  try {
    await p.waitForReady();
    assert.match(p.getStderr(), /\[aha-mcp\] ready.*policy: readonly/);
    const before = mock.callCount;
    const result = await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /aha-mcp policy.*denied/);
    assert.match(result.content[0].text, /allow list/);
    assert.equal(mock.callCount, before, 'denied call must not reach the daemon');
  } finally {
    await p.kill();
  }
});

test('custom policy file: deny list, urlHosts.block, and passthrough', async () => {
  const policyFile = tmpFile('policy.json', JSON.stringify({
    default: 'allow',
    deny: ['fake_error_tool'],
    urlHosts: { block: ['evil.example'] },
  }));
  const p = spawnProxy({ AHA_POLICY: policyFile });
  try {
    await p.waitForReady();
    assert.match(p.getStderr(), /\[aha-mcp\] ready.*policy: custom/);

    // Allowed: echoes back, and the daemon actually saw the call.
    let before = mock.callCount;
    let result = await p.rpc('tools/call', { name: 'fake_echo_tool', arguments: { message: 'hi' } });
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.content, [{ type: 'text', text: 'echo: {"message":"hi"}' }]);
    assert.equal(mock.callCount, before + 1);

    // Denied by the explicit deny list — never reaches the daemon.
    before = mock.callCount;
    result = await p.rpc('tools/call', { name: 'fake_error_tool', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /policy.*denied/);
    assert.match(result.content[0].text, /deny list/);
    assert.equal(mock.callCount, before);

    // Denied by urlHosts.block — the URL sits inside a plain string arg.
    before = mock.callCount;
    result = await p.rpc('tools/call', {
      name: 'fake_echo_tool',
      arguments: { message: 'visit https://evil.example/x now' },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /policy.*denied/);
    assert.match(result.content[0].text, /url host "evil\.example" is blocked by policy/);
    assert.equal(mock.callCount, before);
  } finally {
    await p.kill();
  }
});

test('AHA_JOURNAL appends one sanitized JSON line per forwarded call', async () => {
  const journalFile = tmpFile('session.jsonl', '');
  const p = spawnProxy({ AHA_JOURNAL: journalFile });
  try {
    await p.waitForReady();
    assert.match(p.getStderr(), /\[aha-mcp\] ready.*journal: .+/);

    await p.rpc('tools/call', { name: 'fake_echo_tool', arguments: { message: 'hello' } });
    // The image tool's RESPONSE carries the PNG; we also pass an image-shaped
    // part IN the args so the journal's payload redaction is exercised end to
    // end (the response itself must still arrive with real pixels).
    const imageArgs = { label: { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' } };
    const imageResult = await p.rpc('tools/call', { name: 'fake_image_tool', arguments: imageArgs });
    assert.equal(imageResult.content[0].data, TINY_PNG_BASE64, 'response image must pass through intact');

    const lines = fs.readFileSync(journalFile, 'utf8').split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 2);
    const [first, second] = lines.map((l) => JSON.parse(l));

    assert.ok(typeof first.ts === 'string' && first.ts.length > 0);
    assert.equal(first.tool, 'fake_echo_tool');
    assert.equal(first.ok, true);
    assert.equal(typeof first.ms, 'number');
    assert.deepEqual(first.args, { message: 'hello' });

    // The image line: no base64 payload on disk, but the shape metadata stays.
    assert.doesNotMatch(lines[1], new RegExp(TINY_PNG_BASE64.slice(0, 20)));
    assert.match(lines[1], /"mimeType":"image\/png"/);
    assert.equal(second.tool, 'fake_image_tool');
    assert.equal(second.ok, true);
    assert.deepEqual(second.args.label, { type: 'image', mimeType: 'image/png', bytes: TINY_PNG_BASE64.length });
  } finally {
    await p.kill();
  }
});

test('invalid policy file: exit 1, clean stdout, stderr names the problem', async () => {
  const badPolicy = tmpFile('bad-policy.json', JSON.stringify({ default: 'maybe' }));
  // Point the daemon at a dead port too: the policy check runs BEFORE the
  // daemon fetch, so the failure reason must be the policy, not connectivity.
  const c = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: { ...process.env, AHA_DAEMON_URL: 'http://127.0.0.1:1', AHA_POLICY: badPolicy },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  c.stdout.on('data', (d) => (out += d.toString()));
  c.stderr.on('data', (d) => (err += d.toString()));
  const code = await new Promise((res, rej) => {
    c.once('error', rej);
    c.once('exit', res);
  });
  assert.equal(code, 1);
  assert.equal(out.trim(), '');
  assert.match(err, /invalid policy/);
  assert.match(err, /"default" must be "allow" or "deny"/);
  assert.doesNotMatch(err, /cannot reach aha-daemon/);
});
