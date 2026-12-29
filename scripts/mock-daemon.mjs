#!/usr/bin/env node
// mock-daemon — minimal HTTP stand-in for aha-daemon, for tests and local
// development without a real browser. Mirrors the daemon's wire format
// (src/daemon.mjs):
//   GET  /health                  -> { ok, pid }
//   GET  /stderr?tail=N           -> recent "stderr" text
//   GET  /tools                   -> bare JSON array of MCP tools
//   GET  /page-state              -> { ok, url, origin, title } | { ok:false, error }
//                                    (404 when supportsPageState is false)
//   GET  /downloads               -> { ok:true, dir:'mock', files } | { ok:false, error }
//                                    (503 when downloadsEnabled is false)
//   GET  /tasks                   -> { ok:true, file:'mock', tasks } | { ok:false, error }
//                                    (503 when tasksEnabled is false)
//   GET  /tasks/runs?task=<id>&limit=<n>
//                                    -> { ok:true, task, runs } | { ok:false, error }
//                                    (503 when tasksEnabled is false; 404 for
//                                     an unknown task id)
//   POST /call {"name","arguments"} -> { ok, content[], isError } | { ok:false, error }
// content[] items: text parts are plain strings; image parts are objects
// { type:"image", data:<base64>, mimeType }.
//
// Usage: node scripts/mock-daemon.mjs [port]
//   port defaults to $MOCK_PORT, then 7799. Binds 127.0.0.1 only.

import http from 'node:http';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// A valid 1x1 red-pixel PNG (70 bytes), small enough to keep output readable.
export const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

// Tools advertised by GET /tools. Shapes mirror a real @playwright/mcp
// tools/list payload: name, description, inputSchema (JSON Schema, type object).
export const TOOLS = [
  {
    name: 'fake_echo_tool',
    description: 'Echoes its arguments back as text.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Text to echo back.' },
        count: { type: 'number', description: 'Optional number echoed alongside.' },
      },
      required: ['message'],
    },
  },
  {
    name: 'fake_image_tool',
    description: 'Returns a tiny PNG image part.',
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Ignored; present so schemas round-trip non-trivially.' },
      },
    },
  },
  {
    name: 'fake_click_tool',
    description: 'Pretends to click an element ref.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element reference to click.' },
        doubleClick: { type: 'boolean', description: 'Double-click instead of single.' },
      },
      required: ['ref'],
    },
  },
  {
    name: 'fake_error_tool',
    description: 'Succeeds at the HTTP level but flags its result as an error (isError:true).',
    inputSchema: { type: 'object', properties: {} },
  },
];

let stderrBuf = '[mock-daemon] ready\n';

// Returns a daemon-style /call success body ({ content, isError }).
// content[] items: strings for text, objects for images.
function dispatch(name, args) {
  switch (name) {
    case 'fake_echo_tool':
      return { content: [`echo: ${JSON.stringify(args ?? {})}`], isError: false };
    case 'fake_image_tool':
      return { content: [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }], isError: false };
    case 'fake_click_tool':
      return { content: [`clicked ${args?.ref ?? '?'}${args?.doubleClick ? ' (double)' : ''}`], isError: false };
    case 'fake_error_tool':
      return { content: ['simulated tool-level failure'], isError: true };
    default:
      throw new Error(`unknown tool "${name}"`);
  }
}

export function createMockDaemon() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: process.pid }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/stderr') {
      const tail = Number(url.searchParams.get('tail') || 4000);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(stderrBuf.slice(-tail));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/tools') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(TOOLS));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/page-state') {
      if (!server.supportsPageState) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      if (server.pageState === null) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'no open tab' }));
        return;
      }
      const { url: pageUrl, title } = server.pageState;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: pageUrl, origin: new URL(pageUrl).origin, title }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/downloads') {
      if (!server.downloadsEnabled) {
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
      res.end(JSON.stringify({ ok: true, dir: 'mock', files: server.downloads }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/tasks') {
      if (!server.tasksEnabled) {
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
      res.end(JSON.stringify({ ok: true, file: 'mock', tasks: server.tasks }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/tasks/runs') {
      if (!server.tasksEnabled) {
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
      const knownIds = new Set((server.tasks ?? []).map((t) => t.id));
      if (taskFilter !== null && !knownIds.has(taskFilter)) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unknown task id' }));
        return;
      }
      let runs = server.taskRuns ?? [];
      if (taskFilter !== null) runs = runs.filter((r) => r.taskId === taskFilter);
      runs = [...runs].sort((a, b) => String(b.ts).localeCompare(String(a.ts))); // newest first
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, task: taskFilter, runs: runs.slice(0, limit) }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/call') {
      server.callCount += 1; // every POST /call counts, even malformed ones
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let out;
        if (server.nextCallError !== null) {
          // One-shot forced error (test knob): answer like a daemon-side tool
          // failure and reset the knob for the next call.
          const forced = server.nextCallError;
          server.nextCallError = null;
          out = { ok: false, error: forced };
        } else {
          try {
            const { name, arguments: args } = JSON.parse(body || '{}');
            if (!name) throw new Error('missing "name"');
            out = { ok: true, ...dispatch(name, args) };
          } catch (e) {
            out = { ok: false, error: e.message };
          }
        }
        res.writeHead(out.ok ? 200 : 500, { 'content-type': 'application/json' });
        res.end(JSON.stringify(out));
      });
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  // Count of POST /call requests received (tests use this to prove that
  // policy-denied calls never reach the daemon). GET /page-state does NOT
  // count — it is a page-state probe, not a tool call.
  server.callCount = 0;
  // Test knob for POST /call (set from tests on the returned server):
  //   nextCallError — when set to a string, the NEXT POST /call answers
  //                   500 { ok:false, error:<that string> } (like a
  //                   daemon-side tool failure) and the knob resets to
  //                   null (one-shot). Default null: normal dispatch,
  //                   byte-identical to before the knob existed.
  server.nextCallError = null;
  // Test knobs for GET /page-state (set from tests on the returned server):
  //   pageState         — { url, title } the mock reports; set null to
  //                        simulate "no open tab" (route answers 503).
  //   supportsPageState — set false to simulate an OLD daemon without the
  //                        route (route answers 404).
  server.pageState = { url: 'https://mock.test/page', title: 'mock page' };
  server.supportsPageState = true;
  // Test knobs for GET /downloads (set from tests on the returned server):
  //   downloadsEnabled — set true to enable the route (default false: 503
  //                      like a daemon started without AHA_DOWNLOAD_DIR).
  //   downloads        — array of { name, size, mtime } the mock reports as
  //                      finished downloads (the mock does no real FS
  //                      watching; extra fields like firstSeenMs pass through).
  server.downloadsEnabled = false;
  server.downloads = [];
  // Test knobs for GET /tasks + GET /tasks/runs (set from tests on the
  // returned server):
  //   tasksEnabled — set true to enable the routes (default false: 503 like
  //                  a daemon started without AHA_SCHEDULE_FILE).
  //   tasks        — array of task summaries { id, schedule, enabled,
  //                  nextFire, lastRun } (the mock does no real scheduling;
  //                  these ids also define which ?task= ids are "known").
  //   taskRuns     — array of run records { ts, taskId, trigger, status,
  //                  durationMs, steps[] }; the routes honor ?task= (404 for
  //                  an id absent from `tasks`) and ?limit= (default 20, max
  //                  100) exactly like the real daemon.
  server.tasksEnabled = false;
  server.tasks = [];
  server.taskRuns = [];
  return server;
}

// Run main only when executed directly (not when imported, e.g. by tests).
const self = fileURLToPath(import.meta.url);
const arg1 = process.argv[1] ?? '';
const norm = (p) => p.replace(/\\/g, '/').toLowerCase();
const isMain = arg1 !== '' && (process.platform === 'win32' ? norm(arg1) === norm(self) : arg1 === self);
if (isMain) {
  const PORT = Number(process.argv[2] || process.env.MOCK_PORT || 7799);
  const server = createMockDaemon();
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[mock-daemon] listening on 127.0.0.1:${server.address().port}`);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
}
