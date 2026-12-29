// Integration tests for aha-mcp ask mode (human-in-the-loop approvals):
// MCP elicitation channel, local HTTP approval endpoint, timeout, fail-closed
// no-channel behavior, journal "approval" field, and invalid AHA_ASK_* startup
// failures. Mirrors the harness from test/policy-proxy.test.mjs — one shared
// in-process mock daemon on an ephemeral port (listen 0), each test spawns its
// OWN aha-mcp child — extended with a RESPONDER for server->client requests:
// elicitation over stdio means the child sends an "elicitation/create" request
// frame that this harness must receive and answer (the phase-3 rpc() helper
// only sent requests). The mock daemon's callCount proves that unapproved
// calls never reach the daemon.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aha-ask-proxy-'));
  tmpDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

/** A TCP port nothing is listening on (throwaway server on port 0). */
async function freePort() {
  const srv = http.createServer();
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const port = srv.address().port;
  await new Promise((res) => srv.close(res));
  return port;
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
      clientInfo: { name: 'aha-ask-test', version: '0.0.0' },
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

// Policy under test: everything allowed except fake_click_tool, which asks.
function askPolicyFile() {
  return tmpFile('policy.json', JSON.stringify({ default: 'allow', ask: ['fake_click_tool'] }));
}

test('elicitation channel: accept+approve forwards the call to the daemon', async () => {
  const p = spawnProxy({ AHA_POLICY: askPolicyFile() });
  try {
    await p.waitForReady();
    assert.match(p.getStderr(), /\[aha-mcp\] ready.*ask: off/);
    const init = await p.initialize({ elicitation: { form: {} } });
    assert.ok(init.serverInfo.name === 'aha-mcp');

    p.setElicitHandler((params) => {
      // Assert the request shape the proxy sent to the client.
      assert.equal(params.mode, 'form');
      assert.match(params.message, /^Approve fake_click_tool\?\n/);
      assert.match(params.message, /"ref":"e1"/);
      assert.equal(params.requestedSchema.type, 'object');
      assert.deepEqual(params.requestedSchema.required, ['decision']);
      assert.deepEqual(params.requestedSchema.properties.decision.enum, ['approve', 'deny']);
      return { action: 'accept', content: { decision: 'approve' } };
    });

    const before = mock.callCount;
    const result = await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.content, [{ type: 'text', text: 'clicked e1' }]);
    assert.equal(mock.callCount, before + 1, 'approved call must reach the daemon');
    assert.equal(p.getElicits().length, 1, 'exactly one elicitation was sent');
  } finally {
    await p.kill();
  }
});

test('elicitation channel: decline denies without touching the daemon', async () => {
  const p = spawnProxy({ AHA_POLICY: askPolicyFile() });
  try {
    await p.waitForReady();
    await p.initialize({ elicitation: { form: {} } });
    p.setElicitHandler(() => ({ action: 'decline' }));

    const before = mock.callCount;
    const result = await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not approved.*denied/);
    assert.equal(mock.callCount, before, 'declined call must not reach the daemon');
  } finally {
    await p.kill();
  }
});

test('HTTP channel: pending list, approve, then deny on a second call', async () => {
  const port = await freePort();
  const p = spawnProxy({ AHA_POLICY: askPolicyFile(), AHA_ASK_PORT: String(port) });
  try {
    await p.waitForReady();
    assert.match(p.getStderr(), /\[aha-mcp\] ready.*ask: port \d+, timeout 300s/);
    await p.initialize({}); // NO elicitation capability -> HTTP channel

    const before = mock.callCount;
    const callPromise = p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    // While approval is pending the call must NOT be answered.
    let answered = false;
    callPromise.then(
      () => (answered = true),
      () => (answered = true),
    );
    await sleep(600);
    assert.equal(answered, false, 'call must stay held while approval is pending');
    assert.match(p.getStderr(), /approval pending #\d+: fake_click_tool/);

    // GET /pending lists the held call.
    const pend1 = await (await fetch(`http://127.0.0.1:${port}/pending`)).json();
    assert.equal(pend1.pending.length, 1);
    assert.equal(pend1.pending[0].tool, 'fake_click_tool');
    assert.ok(Number.isInteger(pend1.pending[0].id));
    assert.ok(typeof pend1.pending[0].ts === 'string');

    // Malformed decisions are rejected with 4xx, not 5xx.
    const badDecision = await fetch(`http://127.0.0.1:${port}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: pend1.pending[0].id, decision: 'maybe' }),
    });
    assert.equal(badDecision.status, 400);
    const unknown = await fetch(`http://127.0.0.1:${port}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 9999, decision: 'approve' }),
    });
    assert.equal(unknown.status, 404);
    assert.deepEqual(await unknown.json(), { ok: false, error: 'unknown id' });

    // Approve it: the held call completes and reaches the daemon.
    const ok = await fetch(`http://127.0.0.1:${port}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: pend1.pending[0].id, decision: 'approve' }),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });
    const result = await callPromise;
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.content, [{ type: 'text', text: 'clicked e1' }]);
    assert.equal(mock.callCount, before + 1, 'approved call must reach the daemon');

    // Second call: hold it, then deny it. (The first entry left /pending when
    // it was decided, so this is the only one listed.)
    const call2 = p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e2' } });
    let pend2;
    for (let i = 0; i < 40; i++) {
      pend2 = await (await fetch(`http://127.0.0.1:${port}/pending`)).json();
      if (pend2.pending.length === 1) break;
      await sleep(50);
    }
    assert.equal(pend2.pending.length, 1, 'second call must appear in /pending');
    assert.equal(pend2.pending[0].tool, 'fake_click_tool');
    const id2 = pend2.pending[0].id;
    const deny = await fetch(`http://127.0.0.1:${port}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: id2, decision: 'deny' }),
    });
    assert.equal(deny.status, 200);
    const result2 = await call2;
    assert.equal(result2.isError, true);
    assert.match(result2.content[0].text, /not approved.*denied/);
    assert.equal(mock.callCount, before + 1, 'denied call must not reach the daemon');
  } finally {
    await p.kill();
  }
});

test('HTTP channel: undecided call expires after AHA_ASK_TIMEOUT', async () => {
  const port = await freePort();
  const p = spawnProxy({ AHA_POLICY: askPolicyFile(), AHA_ASK_PORT: String(port), AHA_ASK_TIMEOUT: '1' });
  try {
    await p.waitForReady();
    assert.match(p.getStderr(), /\[aha-mcp\] ready.*ask: port \d+, timeout 1s/);
    await p.initialize({});

    const before = mock.callCount;
    const t0 = Date.now();
    const result = await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    const elapsed = Date.now() - t0;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /timed out|expired/);
    assert.ok(elapsed < 5000, `expected expiry around 1 s, took ${elapsed} ms`);
    assert.equal(mock.callCount, before, 'expired call must not reach the daemon');
    const pend = await (await fetch(`http://127.0.0.1:${port}/pending`)).json();
    assert.deepEqual(pend.pending, [], 'expired entry must be cleared from /pending');
  } finally {
    await p.kill();
  }
});

test('no channel (no elicitation, no port): fails closed immediately', async () => {
  const p = spawnProxy({ AHA_POLICY: askPolicyFile() });
  try {
    await p.waitForReady();
    // Explicit default-off proof: AHA_NOTIFY / AHA_REDACT unset -> banner
    // says notify: off, redact: off.
    assert.match(p.getStderr(), /\[aha-mcp\] ready.*ask: off, notify: off, redact: off/);
    await p.initialize({}); // no elicitation capability, and no AHA_ASK_PORT

    const before = mock.callCount;
    const t0 = Date.now();
    const result = await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    assert.ok(Date.now() - t0 < 2000, 'no-channel denial must be immediate, not a timeout');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /no approval channel/);
    assert.equal(mock.callCount, before, 'unapproved call must not reach the daemon');
  } finally {
    await p.kill();
  }
});

// --- OS notifications (AHA_NOTIFY) -------------------------------------------
// Deterministic on ANY machine: AHA_NOTIFY_PLATFORM=freebsd selects a platform
// with no backend, so the assertion target is the one-line stderr marker
// "no backend for platform freebsd" — never a real toast. The marker proves
// the notifier hook fired; mock.callCount proves the flow was unaffected.

/** Wait until `re` matches the child's stderr (the log line is guaranteed to
 * be emitted once the corresponding pending state is observable; this only
 * waits out pipe flush latency). */
async function waitStderr(p, re, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!re.test(p.getStderr())) {
    if (childExited(p)) throw new Error(`child exited before ${re} (stderr: ${p.getStderr().trim()})`);
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${re} (stderr: ${p.getStderr().trim() || '<empty>'})`);
    await sleep(50);
  }
}

function childExited(p) {
  return p.child.exitCode !== null;
}

test('HTTP channel + AHA_NOTIFY=on (no backend): hook fires, banner says on, flow unaffected', async () => {
  const port = await freePort();
  const p = spawnProxy({
    AHA_POLICY: askPolicyFile(),
    AHA_ASK_PORT: String(port),
    AHA_NOTIFY: 'on',
    AHA_NOTIFY_PLATFORM: 'freebsd',
  });
  try {
    await p.waitForReady();
    assert.match(p.getStderr(), /\[aha-mcp\] ready.*ask: port \d+, timeout 300s, notify: on/);
    await p.initialize({}); // NO elicitation capability -> HTTP channel

    const before = mock.callCount;
    const callPromise = p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    // Wait until the held call shows up in /pending.
    let pend;
    for (let i = 0; i < 40; i++) {
      pend = await (await fetch(`http://127.0.0.1:${port}/pending`)).json();
      if (pend.pending.length === 1) break;
      await sleep(50);
    }
    assert.equal(pend.pending.length, 1, 'held call must appear in /pending');
    assert.match(p.getStderr(), /approval pending #\d+: fake_click_tool/);
    // Hook B fired: the no-backend marker landed on stderr (once).
    await waitStderr(p, /\[aha-mcp\] notify: no backend for platform freebsd/);
    assert.equal((p.getStderr().match(/no backend for platform freebsd/g) || []).length, 1);

    // Approve it: the missing backend changed nothing end to end.
    const ok = await fetch(`http://127.0.0.1:${port}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: pend.pending[0].id, decision: 'approve' }),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });
    const result = await callPromise;
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.content, [{ type: 'text', text: 'clicked e1' }]);
    assert.equal(mock.callCount, before + 1, 'approved call must reach the daemon');
  } finally {
    await p.kill();
  }
});

test('elicitation channel + AHA_NOTIFY=on (no backend): hook fires before the prompt, approval still resolves', async () => {
  const p = spawnProxy({
    AHA_POLICY: askPolicyFile(),
    AHA_NOTIFY: 'on',
    AHA_NOTIFY_PLATFORM: 'freebsd',
  });
  try {
    await p.waitForReady();
    assert.match(p.getStderr(), /\[aha-mcp\] ready.*ask: off, notify: on/);
    await p.initialize({ elicitation: { form: {} } });
    p.setElicitHandler(() => ({ action: 'accept', content: { decision: 'approve' } }));

    const before = mock.callCount;
    const result = await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.content, [{ type: 'text', text: 'clicked e1' }]);
    assert.equal(mock.callCount, before + 1, 'approved call must reach the daemon');
    assert.equal(p.getElicits().length, 1, 'exactly one elicitation was sent');
    // Hook A fired (before the elicitation went out): the no-backend marker
    // is on stderr, exactly once.
    await waitStderr(p, /\[aha-mcp\] notify: no backend for platform freebsd/);
    assert.equal((p.getStderr().match(/no backend for platform freebsd/g) || []).length, 1);
  } finally {
    await p.kill();
  }
});

test('journal: approved ask-path call carries the approval field; images stay redacted', async () => {
  const journalFile = tmpFile('session.jsonl', '');
  const p = spawnProxy({ AHA_POLICY: askPolicyFile(), AHA_JOURNAL: journalFile });
  try {
    await p.waitForReady();
    await p.initialize({ elicitation: { form: {} } });
    p.setElicitHandler(() => ({ action: 'accept', content: { decision: 'approve', note: 'looks fine' } }));

    await p.rpc('tools/call', { name: 'fake_click_tool', arguments: { ref: 'e1' } });
    // An image-shaped part IN the args exercises payload redaction end to end.
    const imageArgs = { label: { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' } };
    await p.rpc('tools/call', { name: 'fake_image_tool', arguments: imageArgs });

    const lines = fs.readFileSync(journalFile, 'utf8').split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 2);
    const [first, second] = lines.map((l) => JSON.parse(l));

    assert.equal(first.tool, 'fake_click_tool');
    assert.equal(first.ok, true);
    assert.equal(first.approval.outcome, 'approved');
    assert.equal(first.approval.channel, 'elicitation');
    assert.equal(typeof first.approval.waitedMs, 'number');
    assert.equal(first.approval.note, 'looks fine');

    // The image line: no base64 payload on disk, shape metadata stays, and a
    // non-ask call carries no approval field at all.
    assert.doesNotMatch(lines[1], new RegExp(TINY_PNG_BASE64.slice(0, 20)));
    assert.match(lines[1], /"mimeType":"image\/png"/);
    assert.equal(second.tool, 'fake_image_tool');
    assert.equal(second.approval, undefined);
  } finally {
    await p.kill();
  }
});

test('malformed AHA_ASK_PORT: exit 1, clean stdout, stderr names the problem', async () => {
  // Point the daemon at a dead port too: the ask-port check runs BEFORE the
  // daemon fetch, so the failure reason must be the port, not connectivity.
  const c = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: { ...process.env, AHA_DAEMON_URL: 'http://127.0.0.1:1', AHA_ASK_PORT: 'abc' },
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
  assert.match(err, /invalid AHA_ASK_PORT/);
  assert.doesNotMatch(err, /cannot reach aha-daemon/);
});

test('malformed AHA_ASK_TIMEOUT: exit 1, clean stdout, stderr names the problem', async () => {
  const c = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: { ...process.env, AHA_DAEMON_URL: 'http://127.0.0.1:1', AHA_ASK_TIMEOUT: 'soon' },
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
  assert.match(err, /invalid AHA_ASK_TIMEOUT/);
  assert.doesNotMatch(err, /cannot reach aha-daemon/);
});
