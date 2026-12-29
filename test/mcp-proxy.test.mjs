// Integration test: aha-mcp proxying a mock aha-daemon over MCP stdio.
//
// Starts the mock daemon in-process on an ephemeral port (listen 0), spawns
// `node src/mcp/server.mjs` as a child with AHA_DAEMON_URL pointed at it, and
// speaks raw MCP JSON-RPC over the child's stdio: initialize -> tools/list ->
// tools/call (text, image, click, and error-flagged tools). Asserts that tool
// metadata round-trips verbatim from the daemon, that text/image content parts
// arrive intact, that the child's stdout carries only protocol frames, and
// that a daemon unreachable (or misbehaving) at startup makes the proxy exit 1
// with clean stdout. Only the MCP server is ever spawned as a child process.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockDaemon, TOOLS, TINY_PNG_BASE64 } from '../scripts/mock-daemon.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'src', 'mcp', 'server.mjs');
const RPC_TIMEOUT_MS = 10_000;

let mock; // in-process mock daemon http.Server
let base; // http://127.0.0.1:<ephemeral port>
let child; // aha-mcp child process
let stdoutBuf = '';
let stderrBuf = '';
const rawStdoutLines = []; // every non-empty line the child wrote to stdout
let nextId = 0;
const pending = new Map();

function send(msg) {
  child.stdin.write(JSON.stringify(msg) + '\n');
}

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
    send(msg);
  });
}

function notify(method, params) {
  const msg = { jsonrpc: '2.0', method };
  if (params !== undefined) msg.params = params;
  send(msg);
}

before(async () => {
  mock = createMockDaemon();
  await new Promise((res) => mock.listen(0, '127.0.0.1', res));
  base = `http://127.0.0.1:${mock.address().port}`;

  child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: { ...process.env, AHA_DAEMON_URL: base },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => (stderrBuf += d.toString()));
  child.stdout.on('data', (d) => {
    stdoutBuf += d.toString();
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      rawStdoutLines.push(line);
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
});

after(async () => {
  if (child) {
    const exited = new Promise((res) => {
      if (child.exitCode !== null) return res();
      child.once('exit', res);
    });
    child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  }
  if (mock) await new Promise((res) => mock.close(res));
});

test('initialize handshake reports the aha-mcp server identity', async () => {
  const result = await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'aha-mcp-test', version: '0.0.0' },
  });
  assert.equal(result.serverInfo.name, 'aha-mcp');
  assert.ok(typeof result.protocolVersion === 'string' && result.protocolVersion.length > 0);
  notify('notifications/initialized');
});

test('tools/list round-trips the daemon tools verbatim, plus the proxy-side observation tools', async () => {
  const result = await rpc('tools/list', {});
  // The daemon's tools come first, verbatim; aha-mcp appends exactly three
  // proxy-side tools after them (aha_list_downloads — see
  // test/downloads-proxy.test.mjs — and aha_list_tasks / aha_task_runs — see
  // test/tasks-proxy.test.mjs).
  assert.equal(result.tools.length, TOOLS.length + 3, 'daemon tools + exactly three proxy-side tools');
  assert.deepEqual(result.tools.slice(0, TOOLS.length), TOOLS);
  const extra = result.tools[TOOLS.length];
  assert.equal(extra.name, 'aha_list_downloads');
  assert.deepEqual(extra.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
  const tasksTool = result.tools[TOOLS.length + 1];
  assert.equal(tasksTool.name, 'aha_list_tasks');
  assert.deepEqual(tasksTool.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
  const runsTool = result.tools[TOOLS.length + 2];
  assert.equal(runsTool.name, 'aha_task_runs');
  assert.deepEqual(runsTool.inputSchema, {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'task id; omit for all tasks' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'max runs to return (default 20)' },
    },
    additionalProperties: false,
  });
  assert.ok(result.tools.some((t) => t.name === 'fake_echo_tool'));
  assert.ok(result.tools.some((t) => t.name === 'fake_image_tool'));
});

test('tools/call on the text tool echoes arguments as an MCP text part', async () => {
  const args = { message: 'hello', count: 2 };
  const result = await rpc('tools/call', { name: 'fake_echo_tool', arguments: args });
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.content, [{ type: 'text', text: `echo: ${JSON.stringify(args)}` }]);
});

test('tools/call on the image tool passes the image part through intact', async () => {
  const result = await rpc('tools/call', { name: 'fake_image_tool', arguments: {} });
  assert.notEqual(result.isError, true);
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'image');
  assert.equal(result.content[0].data, TINY_PNG_BASE64);
  assert.equal(result.content[0].mimeType, 'image/png');
});

test('daemon-side call failures surface as isError results', async () => {
  const result = await rpc('tools/call', { name: 'no_such_tool', arguments: {} });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /aha-daemon error/);
});

test('tools/call on the click tool round-trips its arguments', async () => {
  const result = await rpc('tools/call', {
    name: 'fake_click_tool',
    arguments: { ref: 'e42', doubleClick: true },
  });
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.content, [{ type: 'text', text: 'clicked e42 (double)' }]);
});

test('daemon-reported isError on a successful response is forwarded, not wrapped', async () => {
  const result = await rpc('tools/call', { name: 'fake_error_tool', arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(result.content.length, 1);
  assert.match(result.content[0].text, /simulated tool-level failure/);
  assert.doesNotMatch(result.content[0].text, /aha-daemon error/);
});

test('child stdout carries only JSON-RPC frames (ready banner goes to stderr)', async () => {
  assert.ok(rawStdoutLines.length > 0, 'expected at least one protocol frame on stdout');
  for (const line of rawStdoutLines) {
    assert.doesNotThrow(() => JSON.parse(line), `non-JSON line on stdout: ${line.slice(0, 80)}`);
  }
  assert.match(stderrBuf, /\[aha-mcp\] ready, proxying \d+ daemon tools \(\+ aha_list_downloads, aha_list_tasks, aha_task_runs\) from /);
});

test('unreachable daemon at startup: exit 1, clean stdout, stderr guidance', async () => {
  const c = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: { ...process.env, AHA_DAEMON_URL: 'http://127.0.0.1:1' },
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
  assert.match(err, /cannot reach aha-daemon/);
  assert.match(err, /AHA_DAEMON_URL/);
});

test('non-array /tools payload at startup: exit 1 with a clear error', async () => {
  const bad = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ tools: [] })); // object, not the bare array the daemon sends
  });
  await new Promise((res) => bad.listen(0, '127.0.0.1', res));
  const badBase = `http://127.0.0.1:${bad.address().port}`;
  const c = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: { ...process.env, AHA_DAEMON_URL: badBase },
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
  await new Promise((res) => bad.close(res));
  assert.equal(code, 1);
  assert.equal(out.trim(), '');
  assert.match(err, /unexpected \/tools payload/);
});
