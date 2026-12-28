#!/usr/bin/env node
// aha-daemon — long-lived @playwright/mcp wrapper with a localhost HTTP API.
//
// Spawns the official Playwright MCP server as a child process (stdio
// JSON-RPC) and keeps ONE connection alive across calls, so the same
// tab/window is reused instead of spawning a fresh blank tab per
// invocation. Any AI agent/harness/model can drive it through the HTTP
// endpoints below — no vendor lock-in.
//
// Modes:
//   extension (default) — drives the person's REAL, logged-in browser via
//     the Playwright MCP browser extension. Requires AHA_TOKEN.
//   local — launches a standalone browser (AHA_BROWSER) for automation.
//
// Usage:
//   aha-daemon             # or: node src/daemon.mjs
//
// Environment:
//   AHA_HOST   — bind address (default 127.0.0.1)
//   AHA_PORT   — bind port (default 7788)
//   AHA_MODE   — "extension" (default) or "local"
//   AHA_TOKEN  — required in extension mode; passed to the child as
//                PLAYWRIGHT_MCP_EXTENSION_TOKEN (never read from anywhere else)
//   AHA_BROWSER — browser name for local mode (default chrome)
//   AHA_HEADLESS — "1" adds --headless (local mode only)
//
// API (http://<AHA_HOST>:<AHA_PORT>):
//   GET  /health                  -> { ok, pid }
//   GET  /stderr?tail=4000        -> recent mcp server stderr
//   GET  /tools                   -> MCP tools/list result
//   POST /call {"name","arguments"} -> { ok, content[], isError } | { ok:false, error }
//
// content[] items: text parts are plain strings; image parts are passed
// through as objects { type:"image", data:<base64>, mimeType } so a
// downstream MCP proxy can forward them; anything else becomes "[<type>]".
//
// Tool calls are serialized (one at a time) because they share one page.

import { spawn } from 'node:child_process';
import http from 'node:http';

const HOST = process.env.AHA_HOST || '127.0.0.1';
const PORT = Number(process.env.AHA_PORT || 7788);
const MODE = process.env.AHA_MODE || 'extension';

if (MODE !== 'extension' && MODE !== 'local') {
  console.error(`invalid AHA_MODE "${MODE}" (expected "extension" or "local")`);
  process.exit(2);
}

const BROWSER = process.env.AHA_BROWSER || 'chrome';
const HEADLESS = process.env.AHA_HEADLESS === '1';

let npxArgs;
let childEnv = process.env;
if (MODE === 'extension') {
  const token = process.env.AHA_TOKEN;
  if (!token) {
    console.error('missing AHA_TOKEN (required in extension mode)');
    process.exit(2);
  }
  childEnv = { ...process.env, PLAYWRIGHT_MCP_EXTENSION_TOKEN: token };
  npxArgs = ['-y', '@playwright/mcp@0.0.83', '--extension'];
} else {
  npxArgs = ['-y', '@playwright/mcp@0.0.83', '--browser', BROWSER];
  if (HEADLESS) npxArgs.push('--headless');
}

const NPX = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const q = (s) => (/[ "\t]/.test(s) ? `"${s}"` : s);
const cmd = [NPX, ...npxArgs].map(q).join(' ');

const child = spawn(cmd, {
  shell: true,
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
  env: childEnv,
});

let stderrBuf = '';
child.stderr.on('data', (d) => {
  stderrBuf += d.toString();
  if (stderrBuf.length > 20000) stderrBuf = stderrBuf.slice(-20000);
});

let buf = '';
const pending = new Map();
let nextId = 1;
let alive = false;

function send(msg) {
  child.stdin.write(JSON.stringify(msg) + '\n');
}

function call(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

child.stdout.on('data', (d) => {
  buf += d.toString();
  let idx;
  while ((idx = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    }
  }
});

child.on('close', (code) => {
  alive = false;
  for (const { reject } of pending.values()) reject(new Error(`mcp server exited (code ${code})`));
  pending.clear();
  console.error(`[daemon] mcp child exited code=${code}`);
});
child.on('error', (e) => {
  alive = false;
  console.error('[daemon] mcp child error: ' + e.message);
});

const initDone = (async () => {
  await call('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'aha-daemon', version: '0.1.0' },
  });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  alive = true;
  console.log(`[daemon] initialized (${MODE} mode), ready`);
})();

// sequential queue: one tool call at a time (shared page)
let chain = Promise.resolve();
function enqueue(work) {
  const run = chain.then(work);
  chain = run.catch(() => {});
  return run;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: alive, pid: child.pid }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/stderr') {
    const tail = Number(url.searchParams.get('tail') || 4000);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(stderrBuf.slice(-tail));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/tools') {
    (async () => {
      try {
        await initDone;
        const r = await call('tools/list', {});
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(r?.tools ?? []));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    })();
    return;
  }

  if (req.method === 'POST' && url.pathname === '/call') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      let out;
      try {
        const { name, arguments: args } = JSON.parse(body || '{}');
        if (!name) throw new Error('missing "name"');
        await initDone;
        if (!alive) throw new Error('mcp server not alive');
        const result = await enqueue(() => call('tools/call', { name, arguments: args ?? {} }));
        out = {
          ok: true,
          content: (result?.content ?? []).map((c) =>
            c.type === 'text'
              ? c.text
              : c.type === 'image'
                ? { type: 'image', data: c.data, mimeType: c.mimeType }
                : `[${c.type}]`
          ),
          isError: !!result?.isError,
        };
      } catch (e) {
        out = { ok: false, error: e.message };
      }
      res.writeHead(out.ok ? 200 : 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

server.listen(PORT, HOST, () => {
  console.log(`[daemon] listening on ${HOST}:${PORT} (mcp pid ${child.pid})`);
});

function shutdown(sig) {
  console.error(`[daemon] ${sig} received, stopping`);
  try { child.kill(); } catch { /* already gone */ }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
