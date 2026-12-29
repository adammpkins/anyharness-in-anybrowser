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
//   AHA_DOWNLOAD_DIR — optional directory to watch for finished downloads
//                (off unless set; see GET /downloads below)
//   AHA_SCHEDULE_FILE — optional owner-authored JSON schedule file driving
//                recurring/one-shot browser tasks (off unless set; see
//                GET /tasks below). Owner-trusted config: scheduled steps run
//                directly on the browser lane, outside the agent policy layer
//                — keep the file private like credential-adjacent config.
//
// API (http://<AHA_HOST>:<AHA_PORT>):
//   GET  /health                  -> { ok, pid }
//   GET  /stderr?tail=4000        -> recent mcp server stderr
//   GET  /tools                   -> MCP tools/list result
//   GET  /page-state              -> { ok, url, origin, title } | { ok:false, error }
//   GET  /downloads               -> { ok, dir, files[] } | { ok:false, error }
//                                    (503 when AHA_DOWNLOAD_DIR is unset)
//   GET  /tasks                   -> { ok, file, tasks[] } | { ok:false, error }
//                                    (503 when AHA_SCHEDULE_FILE is unset)
//   GET  /tasks/runs?task=<id>&limit=<n>
//                                    -> { ok, task, runs[] } | { ok:false, error }
//                                    (503 when AHA_SCHEDULE_FILE is unset;
//                                     404 for an unknown task id)
//   POST /call {"name","arguments"} -> { ok, content[], isError } | { ok:false, error }
//
// content[] items: text parts are plain strings; image parts are passed
// through as objects { type:"image", data:<base64>, mimeType } so a
// downstream MCP proxy can forward them; anything else becomes "[<type>]".
//
// Tool calls are serialized (one at a time) because they share one page.

import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { parseEvaluateResult } from './evaluate-result.mjs';
import { createScanState, scanDownloads } from './downloads.mjs';
import { createSchedulerCore, parseScheduleFile } from './schedule.mjs';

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

// --- optional download-dir watcher (AHA_DOWNLOAD_DIR) -------------------------
// Off unless AHA_DOWNLOAD_DIR is set. Interval polling (~2 s), NOT fs.watch:
// NTFS/explorer rename-on-complete makes watch events flaky for this use case,
// and polling one directory is trivially cheap. The scan rules (temp names,
// baseline, stability) live in the pure src/downloads.mjs module; this block
// only does the readdir+stat and serves the latest result from /downloads.
let downloadsDir = null;
let downloadsFiles = [];
let downloadsTimer = null;
let downloadsScanBroken = false; // log the first scan failure once, then stay quiet

const downloadDirRaw = process.env.AHA_DOWNLOAD_DIR ?? '';
if (downloadDirRaw !== '') {
  let dirOk = false;
  try {
    dirOk = statSync(downloadDirRaw).isDirectory();
  } catch {
    dirOk = false;
  }
  if (!dirOk) {
    // Missing or not a directory: warn and stay disabled. Do NOT create it,
    // do NOT crash — the rest of the daemon is unaffected.
    console.error(
      `[daemon] AHA_DOWNLOAD_DIR ${JSON.stringify(downloadDirRaw)} does not exist or is not a directory; download watching disabled (it is not created)`,
    );
  } else {
    downloadsDir = downloadDirRaw;
    // Baseline: whatever is already here when watching starts is never
    // reported ("since daemon start").
    let baselineNames = [];
    try {
      baselineNames = readdirSync(downloadsDir);
    } catch {
      // Unreadable right now; the first scan will retry and the baseline
      // simply starts empty.
    }
    const scanState = createScanState(baselineNames);
    downloadsTimer = setInterval(() => {
      try {
        const entries = [];
        for (const d of readdirSync(downloadsDir, { withFileTypes: true })) {
          if (!d.isFile()) continue; // directories are filtered before scanning
          try {
            const st = statSync(path.join(downloadsDir, d.name));
            entries.push({ name: d.name, size: st.size, mtimeMs: st.mtimeMs });
          } catch {
            // Vanished between readdir and stat; skip it this scan.
          }
        }
        downloadsFiles = scanDownloads(entries, scanState, Date.now()).files;
      } catch (e) {
        if (!downloadsScanBroken) {
          downloadsScanBroken = true;
          console.error(`[daemon] downloads scan failed (${e.message}); keeping the last good list`);
        }
      }
    }, 2000);
    downloadsTimer.unref(); // must not keep the process alive
    console.log(`[daemon] watching for downloads in ${downloadsDir}`);
  }
}

// --- optional scheduled tasks (AHA_SCHEDULE_FILE) -----------------------------
// Off unless AHA_SCHEDULE_FILE is set. The schedule file is OWNER-TRUSTED
// configuration (same tier as this process's launch environment): its steps
// execute DIRECTLY on the browser lane through the same serialized queue as
// POST /call — the policy/ask/grants layer gates agent traffic only. Keep the
// file private like any credential-adjacent config.
//
// Bad input (missing file, bad JSON, validation failure) warns and stays
// disabled — never crash, never create. One ~10 s tick drives both hot reload
// (mtime change → re-read + re-validate; a bad edit keeps the old schedule and
// warns once per distinct bad mtime) and the core's due-task check.
let scheduleFile = null;
let scheduleRunsFile = null;
let scheduleCore = null;
let scheduleTimer = null;
let scheduleMtime = null;
let lastBadMtime = null;

function appendRunLog(record) {
  try {
    appendFileSync(scheduleRunsFile, JSON.stringify(record) + '\n');
    // Cap: beyond 500 lines, rewrite keeping the last 200. Rare and cheap.
    const lines = readFileSync(scheduleRunsFile, 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '');
    if (lines.length > 500) {
      writeFileSync(scheduleRunsFile, lines.slice(-200).join('\n') + '\n');
    }
  } catch (e) {
    console.error(`[daemon] run log write failed (${e.message})`);
  }
}

// Run one task's steps sequentially through the shared queue, stopping at the
// first failing step. The whole run races against timeoutSec: on timeout we
// record status 'timeout' and MOVE ON — the abandoned steps cannot be
// cancelled and keep running in the shared queue until they return internally
// (a hung step blocks subsequent queue traffic; documented limitation).
async function runTaskSteps(task, trigger) {
  const startedAt = Date.now();
  const stepsOut = [];
  const runSteps = async () => {
    for (const step of task.steps) {
      let result;
      try {
        result = await enqueue(() => call('tools/call', { name: step.tool, arguments: step.args }));
      } catch (e) {
        stepsOut.push({ tool: step.tool, ok: false, error: e.message });
        return;
      }
      const content = result?.content ?? [];
      const firstText = content.find((c) => c.type === 'text')?.text;
      const hasImage = content.some((c) => c.type === 'image');
      stepsOut.push({
        tool: step.tool,
        ok: !result?.isError,
        text: firstText !== undefined ? String(firstText).slice(0, 300) : hasImage ? '[image]' : '',
      });
      if (result?.isError) return;
    }
  };
  const timedOut = await Promise.race([
    runSteps().then(() => false),
    new Promise((resolve) => {
      const t = setTimeout(() => resolve(true), task.timeoutSec * 1000);
      t.unref(); // must not keep the process alive
    }),
  ]);
  let status = 'ok';
  if (timedOut) status = 'timeout';
  else if (stepsOut.some((s) => !s.ok)) status = 'error';
  const durationMs = Date.now() - startedAt;
  appendRunLog({
    ts: new Date().toISOString(),
    taskId: task.id,
    trigger,
    status,
    durationMs,
    steps: stepsOut,
  });
  return { status, durationMs };
}

const scheduleFileRaw = process.env.AHA_SCHEDULE_FILE ?? '';
if (scheduleFileRaw !== '') {
  let initialTasks = null;
  try {
    const text = readFileSync(scheduleFileRaw, 'utf8');
    initialTasks = parseScheduleFile(text).tasks;
    scheduleMtime = statSync(scheduleFileRaw).mtimeMs;
  } catch (e) {
    // Missing file, bad JSON or validation failure: warn and stay disabled.
    // Do NOT create the file, do NOT crash — the rest of the daemon is fine.
    console.error(
      `[daemon] AHA_SCHEDULE_FILE ${JSON.stringify(scheduleFileRaw)} is not usable (${e.message}); scheduled tasks disabled`,
    );
  }
  if (initialTasks !== null) {
    scheduleFile = scheduleFileRaw;
    scheduleRunsFile = scheduleFile + '.runs.jsonl';
    scheduleCore = createSchedulerCore({
      tasks: initialTasks,
      exec: (task, trigger) => runTaskSteps(task, trigger),
      now: () => Date.now(),
      log: (msg) => console.log(`[daemon] ${msg}`),
    });
    scheduleTimer = setInterval(() => {
      // Hot reload: mtime change → re-read + re-validate. A bad edit keeps
      // the old schedule and warns once per distinct bad mtime.
      try {
        const st = statSync(scheduleFile);
        if (st.mtimeMs !== scheduleMtime) {
          scheduleMtime = st.mtimeMs;
          try {
            const fresh = parseScheduleFile(readFileSync(scheduleFile, 'utf8')).tasks;
            scheduleCore.reload(fresh);
            lastBadMtime = null;
            console.log(`[daemon] schedule reloaded (${fresh.length} tasks)`);
          } catch (e) {
            if (lastBadMtime !== scheduleMtime) {
              lastBadMtime = scheduleMtime;
              console.error(`[daemon] schedule reload failed (${e.message}); keeping the previous schedule`);
            }
          }
        }
      } catch {
        // File vanished mid-run; keep the old schedule, stay quiet.
      }
      void scheduleCore.tick();
    }, 10_000);
    scheduleTimer.unref(); // must not keep the process alive
    console.log(`[daemon] scheduled tasks enabled (${initialTasks.length} tasks from ${scheduleFile})`);
  }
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

  if (req.method === 'GET' && url.pathname === '/page-state') {
    (async () => {
      try {
        await initDone;
        if (!alive) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'mcp server not alive' }));
          return;
        }
        // Same serialized queue as /call — one shared page, never parallel.
        const result = await enqueue(() =>
          call('tools/call', {
            name: 'browser_evaluate',
            arguments: { function: '() => ({ url: location.href, title: document.title })' },
          }),
        );
        if (result?.isError) {
          const text = (result.content ?? []).find((c) => c.type === 'text')?.text ?? '';
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: text.slice(0, 300) || 'browser_evaluate failed' }));
          return;
        }
        const firstText = (result?.content ?? []).find((c) => c.type === 'text')?.text;
        const state = parseEvaluateResult(firstText);
        if (state === null) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: false,
              error: 'could not parse page state from evaluate result: ' + String(firstText ?? '').slice(0, 300),
            }),
          );
          return;
        }
        let origin;
        try {
          origin = new URL(state.url).origin;
        } catch {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `unparseable page url ${JSON.stringify(state.url)}` }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, url: state.url, origin, title: state.title }));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    })();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/downloads') {
    if (downloadsDir === null) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          error: 'download watching is not enabled (set AHA_DOWNLOAD_DIR on the daemon)',
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, dir: downloadsDir, files: downloadsFiles }));
    return;
  }

  // Pure observation of the scheduler — no enqueue, never touches the page.
  if (req.method === 'GET' && url.pathname === '/tasks') {
    if (scheduleCore === null) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          error: 'scheduled tasks are not enabled (set AHA_SCHEDULE_FILE on the daemon)',
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, file: scheduleFile, tasks: scheduleCore.state() }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/tasks/runs') {
    if (scheduleCore === null) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          error: 'scheduled tasks are not enabled (set AHA_SCHEDULE_FILE on the daemon)',
        }),
      );
      return;
    }
    const taskFilter = url.searchParams.get('task');
    let limit = 20;
    const rawLimit = url.searchParams.get('limit');
    if (rawLimit !== null) {
      const n = Number(rawLimit);
      if (Number.isFinite(n)) limit = Math.max(1, Math.min(Math.floor(n), 100));
    }
    let runs = [];
    try {
      for (const line of readFileSync(scheduleRunsFile, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          runs.push(JSON.parse(line));
        } catch {
          // corrupt line; skip it
        }
      }
    } catch {
      runs = []; // no run log yet
    }
    if (taskFilter !== null) {
      const known = scheduleCore.state().some((t) => t.id === taskFilter);
      if (!known) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unknown task id' }));
        return;
      }
      runs = runs.filter((r) => r.taskId === taskFilter);
    }
    runs.sort((a, b) => String(b.ts).localeCompare(String(a.ts))); // newest first
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, task: taskFilter, runs: runs.slice(0, limit) }));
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
  if (downloadsTimer) clearInterval(downloadsTimer);
  if (scheduleTimer) clearInterval(scheduleTimer);
  try { child.kill(); } catch { /* already gone */ }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
