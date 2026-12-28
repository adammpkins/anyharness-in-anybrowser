// Integration tests for aha-mcp per-origin grants: ask verdicts auto-approved
// while the browser sits on a granted origin (daemon GET /page-state),
// fail-closed degradation when the origin doesn't match or page state is
// unavailable (old daemon 404, no open tab 503), hard blocks beating grants,
// and the journal's channel:"grant" line. Mirrors the harness from
// test/ask-proxy.test.mjs — one shared in-process mock daemon on an ephemeral
// port (listen 0), each test spawns its OWN aha-mcp child, with the
// waitForReady() poller and the elicitation-frame responder where a channel is
// exercised. The mock daemon's pageState/supportsPageState knobs stand in for
// the live page, and callCount proves denied calls never reach the daemon.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockDaemon } from '../scripts/mock-daemon.mjs';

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aha-grant-proxy-'));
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
  const elicits = []; // every elicitation/create request frame received
  let elicitHandler = null; // (params) => result object; default: decline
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
      // Server->client REQUEST frames (have a method): answer them. This MUST
      // be checked before response matching — an elicitation frame carries an
      // id that could collide with one of our outstanding request ids.
      if (msg.method === 'elicitation/create') {
        elicits.push(msg);
        const result = elicitHandler ? elicitHandler(msg.params, msg) : { action: 'decline' };
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
        continue;
      }
      if (msg.method) continue; // notifications (e.g. cancelled) and others: ignore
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
  function notify(method, params) {
    const msg = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    child.stdin.write(JSON.stringify(msg) + '\n');
  }
  // Initialize handshake; `capabilities` is what the test client advertises
  // (elicitInput only works if { elicitation: { form: {} } } is present).
  async function initialize(capabilities = {}) {
    const result = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities,
      clientInfo: { name: 'aha-grant-test', version: '0.0.0' },
    });
    notify('notifications/initialized');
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
  return {
    child,
    rpc,
    notify,
    initialize,
    kill,
    waitForReady,
    getStdout: () => stdoutBuf,
    getStderr: () => stderrBuf,
    getElicits: () => elicits,
    setElicitHandler: (fn) => {
      elicitHandler = fn;
    },
  };
}

// Policy under test unless a test builds its own: everything allowed except
// fake_click_tool (which asks), plus the given grants.
function grantPolicyFile(grants) {
  return tmpFile('policy.json', JSON.stringify({
    default: 'allow',
    ask: ['fake_click_tool'],
    grants,
  }));
}

test('grant auto-approves an ask verdict on a granted origin; journal records channel "grant"', async () => {
  const journalFile = tmpFile('session.jsonl', '');
  const p = spawnProxy({
    AHA_POLICY: grantPolicyFile([{ host: 'good.example', allow: ['fake_click_tool'] }]),
    AHA_JOURNAL: journalFile,
  });
  try {
    await p.waitForReady();
    await p.initialize({}); // NO elicitation capability, NO AHA_ASK_PORT
    mock.pageState = { url: 'https://good.example/x', title: 't' };

    const before = mock.callCount;
    const result = await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.content, [{ type: 'text', text: 'clicked e1' }]);
    assert.equal(mock.callCount, before + 1, 'granted call must reach the daemon');
    assert.equal(p.getElicits().length, 0, 'no elicitation was sent');

    const lines = fs.readFileSync(journalFile, 'utf8').split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 1);
    const line = JSON.parse(lines[0]);
    assert.equal(line.tool, 'fake_click_tool');
    assert.equal(line.ok, true);
    assert.equal(line.approval.channel, 'grant');
    assert.equal(line.approval.outcome, 'approved');
    assert.equal(typeof line.approval.waitedMs, 'number');
    assert.match(line.approval.note, /origin https:\/\/good\.example/);
  } finally {
    await p.kill();
  }
});

test('origin mismatch falls through to the ask path and fails closed', async () => {
  const p = spawnProxy({
    AHA_POLICY: grantPolicyFile([{ host: 'good.example', allow: ['fake_click_tool'] }]),
  });
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.pageState = { url: 'https://evil.example/x', title: 't' };

    const before = mock.callCount;
    const t0 = Date.now();
    const result = await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    assert.ok(Date.now() - t0 < 2000, 'no-channel denial must be immediate, not a timeout');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not approved.*no-channel/);
    assert.equal(mock.callCount, before, 'unapproved call must not reach the daemon');
    assert.match(p.getStderr(), /grant check for fake_click_tool: no grant matches origin https:\/\/evil\.example/);
  } finally {
    await p.kill();
  }
});

test('wildcard grant: subdomain auto-approved, unrelated host denied', async () => {
  const p = spawnProxy({
    AHA_POLICY: grantPolicyFile([{ host: '*.trusted.com', allow: ['fake_click_tool'] }]),
  });
  try {
    await p.waitForReady();
    await p.initialize({});

    mock.pageState = { url: 'https://sub.trusted.com/', title: 't' };
    const before = mock.callCount;
    const ok = await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    assert.notEqual(ok.isError, true);
    assert.equal(mock.callCount, before + 1, 'granted call must reach the daemon');

    mock.pageState = { url: 'https://untrusted.com/', title: 't' };
    const denied = await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e2' } });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /not approved.*no-channel/);
    assert.equal(mock.callCount, before + 1, 'mismatched call must not reach the daemon');
  } finally {
    await p.kill();
  }
});

test('hard block (urlHosts.block) beats a matching grant', async () => {
  const policyFile = tmpFile('policy.json', JSON.stringify({
    default: 'allow',
    ask: ['fake_click_tool'],
    grants: [{ host: 'good.example', allow: ['fake_click_tool'] }],
    urlHosts: { block: ['evil.example'] },
  }));
  const p = spawnProxy({ AHA_POLICY: policyFile });
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.pageState = { url: 'https://good.example/x', title: 't' };

    const before = mock.callCount;
    const result = await p.rpc('tools/call', {
      name: 'fake_click_tool',
      arguments: { ref: 'e1', url: 'https://evil.example/x' },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /denied — url host "evil\.example" is blocked by policy/);
    assert.equal(mock.callCount, before, 'blocked call must not reach the daemon');
    // It was a policy denial, not an ask-path outcome.
    assert.doesNotMatch(result.content[0].text, /not approved/);
  } finally {
    await p.kill();
  }
});

test('old daemon (no /page-state, 404) degrades to the ask path without crashing', async () => {
  const p = spawnProxy({
    AHA_POLICY: grantPolicyFile([{ host: 'good.example', allow: ['fake_click_tool'] }]),
  });
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.supportsPageState = false;

    const before = mock.callCount;
    const t0 = Date.now();
    const result = await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    assert.ok(Date.now() - t0 < 2000, 'degradation must be immediate, not a timeout');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not approved.*no-channel/);
    assert.equal(mock.callCount, before, 'unapproved call must not reach the daemon');
    assert.match(p.getStderr(), /grant check for fake_click_tool: page-state unavailable \(http 404\)/);
  } finally {
    mock.supportsPageState = true;
    await p.kill();
  }
});

test('no open tab (503) degrades to the ask path', async () => {
  const p = spawnProxy({
    AHA_POLICY: grantPolicyFile([{ host: 'good.example', allow: ['fake_click_tool'] }]),
  });
  try {
    await p.waitForReady();
    await p.initialize({});
    mock.pageState = null;

    const before = mock.callCount;
    const t0 = Date.now();
    const result = await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    assert.ok(Date.now() - t0 < 2000, 'degradation must be immediate, not a timeout');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not approved.*no-channel/);
    assert.equal(mock.callCount, before, 'unapproved call must not reach the daemon');
    // The 503 hits the generic !ok branch — the body's error text is not
    // surfaced, only the status (same treatment as the old-daemon 404).
    assert.match(p.getStderr(), /grant check for fake_click_tool: page-state unavailable \(http 503\)/);
  } finally {
    mock.pageState = { url: 'https://mock.test/page', title: 'mock page' };
    await p.kill();
  }
});

test('default:"ask" + grant: unlisted tool auto-approves on a granted origin only', async () => {
  const policyFile = tmpFile('policy.json', JSON.stringify({
    default: 'ask',
    grants: [{ host: 'good.example', allow: ['fake_echo_tool'] }],
  }));
  const p = spawnProxy({ AHA_POLICY: policyFile });
  try {
    await p.waitForReady();
    await p.initialize({});

    mock.pageState = { url: 'https://good.example/x', title: 't' };
    const before = mock.callCount;
    const ok = await p.rpc('tools/call', { name: 'fake_echo_tool', arguments: { message: 'hi' } });
    assert.notEqual(ok.isError, true);
    assert.equal(mock.callCount, before + 1, 'granted call must reach the daemon');

    mock.pageState = { url: 'https://elsewhere.example/x', title: 't' };
    const denied = await p.rpc('tools/call', { name: 'fake_echo_tool', arguments: { message: 'hi' } });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /not approved.*no-channel/);
    assert.equal(mock.callCount, before + 1, 'mismatched call must not reach the daemon');
  } finally {
    await p.kill();
  }
});

test('elicitation still works alongside grants (origin mismatch prompts the human)', async () => {
  const p = spawnProxy({
    AHA_POLICY: grantPolicyFile([{ host: 'good.example', allow: ['fake_click_tool'] }]),
  });
  try {
    await p.waitForReady();
    await p.initialize({ elicitation: { form: {} } });
    mock.pageState = { url: 'https://evil.example/x', title: 't' };
    p.setElicitHandler((params) => {
      // The proxy fell through to the approver: the human IS prompted.
      assert.match(params.message, /^Approve fake_click_tool\?\n/);
      return { action: 'decline' };
    });

    const before = mock.callCount;
    const result = await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not approved.*denied/);
    assert.equal(p.getElicits().length, 1, 'grants did not swallow the ask path');
    assert.equal(mock.callCount, before, 'declined call must not reach the daemon');
  } finally {
    await p.kill();
  }
});
