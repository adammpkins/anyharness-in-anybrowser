#!/usr/bin/env node
// aha-mcp — thin MCP stdio proxy in front of aha-daemon.
//
// Any MCP-capable harness (Claude Code, OpenCode, Cursor, custom agents) can
// point at this server instead of @playwright/mcp directly. It exposes the
// SAME tools the daemon advertises (GET /tools) and forwards calls
// (POST /call), passing text and image content parts through intact, so the
// daemon's persistent browser tab is shared across every agent session.
//
// Trust layer: every tools/call is gated by a static policy (AHA_POLICY)
// BEFORE it reaches the daemon, and every call is journaled (AHA_JOURNAL)
// with sanitized arguments. See src/mcp/policy.mjs and src/mcp/journal.mjs.
//
// Usage: aha-mcp             # or: node src/mcp/server.mjs
//
// Environment:
//   AHA_DAEMON_URL — daemon base URL (default http://127.0.0.1:7788)
//   AHA_POLICY     — "full" (default) | "readonly" | path to a JSON policy file
//   AHA_JOURNAL    — path for the JSONL session journal (off unless set)
//   AHA_TOOLS_TTL  — seconds before the daemon tool list is re-fetched (default 300)
//
// Wire format (must match src/daemon.mjs exactly):
//   GET  /tools -> bare JSON array of { name, description, inputSchema }
//   POST /call  -> { ok:true, content[], isError } | { ok:false, error }
//   content[] items: text parts are PLAIN STRINGS; image parts are objects
//   { type:"image", data:<base64>, mimeType }. This server wraps the plain
//   strings as MCP text content objects; image objects pass through as-is.
//
// NOTE on imports: this installed copy of @modelcontextprotocol/sdk ships
// without dist/{esm,cjs}/index.js, so the package root entry point does not
// resolve; we import the subpath exports instead (stable across versions).

import { Server } from '@modelcontextprotocol/sdk/server';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { resolvePolicy, checkCall, shouldRefetchTools } from './policy.mjs';
import { createJournal, sanitizeArgs } from './journal.mjs';

const BASE = process.env.AHA_DAEMON_URL || 'http://127.0.0.1:7788';

// --- startup: trust layer (before anything talks to the daemon) --------------

let policy;
try {
  policy = resolvePolicy(process.env);
} catch (e) {
  console.error('aha-mcp: invalid policy: ' + e.message);
  process.exit(1);
}
const policyRaw = process.env.AHA_POLICY ?? '';
const policyLabel =
  policyRaw === '' || policyRaw === 'full' ? 'full' : policyRaw === 'readonly' ? 'readonly' : 'custom';
const journalPath = process.env.AHA_JOURNAL || null; // empty string means off
const journal = createJournal(journalPath);
const TOOLS_TTL_MS = Number(process.env.AHA_TOOLS_TTL || 300) * 1000;

// --- startup: learn the daemon's tool list ----------------------------------

let daemonTools;
let toolsFetchedAt = 0;
try {
  const r = await fetch(`${BASE}/tools`);
  if (!r.ok) throw new Error(`http ${r.status}`);
  daemonTools = await r.json();
} catch (e) {
  console.error(`aha-mcp: cannot reach aha-daemon at ${BASE} (${e.message})`);
  console.error('Start the daemon first (aha-daemon), or set AHA_DAEMON_URL to a running daemon.');
  process.exit(1);
}
if (!Array.isArray(daemonTools)) {
  console.error(`aha-mcp: unexpected /tools payload from ${BASE} (expected a JSON array)`);
  process.exit(1);
}
toolsFetchedAt = Date.now();

// --- MCP server --------------------------------------------------------------

const server = new Server(
  { name: 'aha-mcp', version: '0.1.0' },
  { capabilities: { tools: {} } },
);

// Pass the daemon's tools through verbatim (name, description, inputSchema),
// re-fetching once the cached list is older than AHA_TOOLS_TTL. A failed
// refresh keeps the stale list — a transient blip must not break tools/list.
server.setRequestHandler(ListToolsRequestSchema, async () => {
  if (shouldRefetchTools(toolsFetchedAt, TOOLS_TTL_MS, Date.now())) {
    try {
      const r = await fetch(`${BASE}/tools`);
      if (!r.ok) {
        console.error(`[aha-mcp] tools refresh: /tools answered http ${r.status}; keeping the stale list`);
      } else {
        const fresh = await r.json();
        if (Array.isArray(fresh)) {
          daemonTools = fresh;
          toolsFetchedAt = Date.now();
        } else {
          console.error('[aha-mcp] tools refresh: /tools returned a non-array; keeping the stale list');
        }
      }
    } catch (e) {
      console.error(`[aha-mcp] tools refresh failed (${e.message}); keeping the stale list`);
    }
  }
  return { tools: daemonTools };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  // Trust layer: decide BEFORE touching the daemon. Denials never reach it.
  const verdict = checkCall(policy, name, args ?? {});
  if (!verdict.allowed) {
    journal.record({
      ts: new Date().toISOString(),
      tool: name,
      ok: false,
      denied: verdict.reason,
      ms: 0,
      args: sanitizeArgs(args ?? {}),
    });
    return {
      content: [{ type: 'text', text: `aha-mcp policy: ${name} denied — ${verdict.reason}` }],
      isError: true,
    };
  }

  const startedAt = Date.now();
  let r;
  try {
    r = await fetch(`${BASE}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, arguments: args ?? {} }),
    });
  } catch (e) {
    journal.record({
      ts: new Date().toISOString(),
      tool: name,
      ok: false,
      error: e.message,
      ms: Date.now() - startedAt,
      args: sanitizeArgs(args ?? {}),
    });
    return {
      content: [
        {
          type: 'text',
          text: `aha-mcp: cannot reach aha-daemon at ${BASE} (${e.message}). Start the daemon first (aha-daemon), or set AHA_DAEMON_URL to a running daemon.`,
        },
      ],
      isError: true,
    };
  }
  let body;
  try {
    body = await r.json();
  } catch {
    body = { ok: false, error: `http ${r.status}: non-JSON response` };
  }
  journal.record({
    ts: new Date().toISOString(),
    tool: name,
    ok: body.ok === true,
    isError: !!body.isError,
    ms: Date.now() - startedAt,
    args: sanitizeArgs(args ?? {}),
  });
  if (body.ok !== true) {
    return {
      content: [{ type: 'text', text: `aha-daemon error: ${body.error ?? JSON.stringify(body)}` }],
      isError: true,
    };
  }
  // Daemon text parts are plain strings; wrap them as MCP text content.
  // Image parts are already MCP-shaped objects and pass through intact.
  const content = (body.content ?? []).map((c) =>
    typeof c === 'string' ? { type: 'text', text: c } : c,
  );
  return { content, isError: !!body.isError };
});

// Exit promptly when the client disconnects (stdin closes).
const transport = new StdioServerTransport();
transport.onclose = () => {
  journal.close();
  process.exit(0);
};
await server.connect(transport);
console.error(
  `[aha-mcp] ready, proxying ${daemonTools.length} tools from ${BASE} (policy: ${policyLabel}, journal: ${journalPath || 'off'})`,
);
