#!/usr/bin/env node
// aha-mcp — thin MCP stdio proxy in front of aha-daemon.
//
// Any MCP-capable harness (Claude Code, OpenCode, Cursor, custom agents) can
// point at this server instead of @playwright/mcp directly. It exposes the
// SAME tools the daemon advertises (GET /tools) and forwards calls
// (POST /call), passing text and image content parts through intact, so the
// daemon's persistent browser tab is shared across every agent session.
//
// Usage: aha-mcp             # or: node src/mcp/server.mjs
//
// Environment:
//   AHA_DAEMON_URL — daemon base URL (default http://127.0.0.1:7788)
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

const BASE = process.env.AHA_DAEMON_URL || 'http://127.0.0.1:7788';

// --- startup: learn the daemon's tool list ----------------------------------

let daemonTools;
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

// --- MCP server --------------------------------------------------------------

const server = new Server(
  { name: 'aha-mcp', version: '0.1.0' },
  { capabilities: { tools: {} } },
);

// Pass the daemon's tools through verbatim (name, description, inputSchema).
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: daemonTools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  let r;
  try {
    r = await fetch(`${BASE}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, arguments: args ?? {} }),
    });
  } catch (e) {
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
transport.onclose = () => process.exit(0);
await server.connect(transport);
console.error(`[aha-mcp] ready, proxying ${daemonTools.length} tools from ${BASE}`);
