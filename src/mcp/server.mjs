#!/usr/bin/env node
// aha-mcp — thin MCP stdio proxy in front of aha-daemon.
//
// Any MCP-capable harness (Claude Code, OpenCode, Cursor, custom agents) can
// point at this server instead of @playwright/mcp directly. It exposes the
// SAME tools the daemon advertises (GET /tools) — plus three proxy-side
// read-only observation tools: aha_list_downloads (the daemon's watched
// download directory, served by GET /downloads instead of POST /call),
// aha_list_tasks and aha_task_runs (the daemon's scheduled-task state and
// run log, served by GET /tasks and GET /tasks/runs) — and forwards calls
// (POST /call),
// passing text and image content parts through intact, so the daemon's
// persistent browser tab is shared across every agent session.
//
// Trust layer: every tools/call is gated by a static policy (AHA_POLICY)
// BEFORE it reaches the daemon, and every call is journaled (AHA_JOURNAL)
// with sanitized arguments. Calls that hit an "ask" verdict are auto-approved
// when a per-origin grant in the policy covers the browser's current origin
// (checked live via the daemon's GET /page-state); otherwise they are held
// for a human decision (MCP elicitation, else a local HTTP approval endpoint,
// else denied — fail closed). Hard blocks (deny list, blocked hosts, blocked
// patterns) always beat grants. With AHA_REDACT=on, tool result text is
// additionally masked for sensitive-data shapes (card numbers, IBANs, API
// keys, bearer tokens, private key blocks) before it reaches the model —
// a view filter over the proxy's outgoing text only. See src/mcp/policy.mjs,
// src/mcp/approval.mjs, src/mcp/journal.mjs and src/redact.mjs.
//
// Usage: aha-mcp             # or: node src/mcp/server.mjs
//
// Environment:
//   AHA_DAEMON_URL  — daemon base URL (default http://127.0.0.1:7788)
//   AHA_POLICY      — "full" (default) | "readonly" | "interactive" | path to a JSON policy file
//   AHA_JOURNAL     — path for the JSONL session journal (off unless set)
//   AHA_TOOLS_TTL   — seconds before the daemon tool list is re-fetched (default 300)
//   AHA_ASK_PORT    — port for the local approval endpoint (off unless set; loopback only)
//   AHA_ASK_TIMEOUT — seconds a held "ask" call waits for a human (default 300)
//   AHA_NOTIFY      — "on" enables an OS toast when a call is held for approval (default off)
//   AHA_NOTIFY_PLATFORM — override the detected platform for the toast backend (testing)
//   AHA_REDACT      — "on" masks sensitive-data shapes (cards, IBANs, API keys,
//                     bearer tokens, private key blocks) in tool results before
//                     they reach the model; identity no-op when unset (default off)
//
// Wire format (must match src/daemon.mjs exactly):
//   GET  /tools       -> bare JSON array of { name, description, inputSchema }
//   GET  /page-state  -> { ok:true, url, origin, title } | { ok:false, error }
//                        (404 on a daemon that predates the route: no grant info)
//   GET  /downloads   -> { ok:true, dir, files[] } | { ok:false, error }
//                        (503 on a daemon started without AHA_DOWNLOAD_DIR)
//   GET  /tasks       -> { ok:true, file, tasks[] } | { ok:false, error }
//                        (503 on a daemon started without AHA_SCHEDULE_FILE)
//   GET  /tasks/runs  -> { ok:true, task, runs[] } | { ok:false, error }
//                        (503 as above; 404 for an unknown ?task= id)
//   POST /call        -> { ok:true, content[], isError } | { ok:false, error }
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
import { resolvePolicy, checkCall, shouldRefetchTools, matchGrant } from './policy.mjs';
import { createJournal, sanitizeArgs } from './journal.mjs';
import { createApprover } from './approval.mjs';
import { createNotifier } from './notify.mjs';
import { redactText, redactContent } from '../redact.mjs';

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

// --- startup: ask mode (human-in-the-loop approvals) -------------------------
// Config errors exit here, BEFORE anything talks to the daemon — same rule as
// an invalid policy file.

const askPortRaw = process.env.AHA_ASK_PORT ?? '';
let askPort = null;
if (askPortRaw !== '') {
  const n = Number(askPortRaw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    console.error(
      `aha-mcp: invalid AHA_ASK_PORT: ${JSON.stringify(askPortRaw)} (want an integer port 1..65535, or leave unset to disable the approval endpoint)`,
    );
    process.exit(1);
  }
  askPort = n;
}
const askTimeoutRaw = process.env.AHA_ASK_TIMEOUT ?? '';
let askTimeoutSec;
if (askTimeoutRaw !== '') {
  const t = Number(askTimeoutRaw);
  if (!Number.isFinite(t) || t <= 0) {
    console.error(`aha-mcp: invalid AHA_ASK_TIMEOUT: ${JSON.stringify(askTimeoutRaw)} (want seconds > 0, e.g. 300)`);
    process.exit(1);
  }
  askTimeoutSec = t;
} else {
  askTimeoutSec = 300;
}
const askLabel = askPort === null ? 'off' : `port ${askPort}, timeout ${askTimeoutSec}s`;

// Opt-in OS notifications for pending approvals (see src/mcp/notify.mjs).
// Fire-and-forget by construction: a missing backend or binary can never
// affect the approval flow.
const notifyOn = ['on', '1', 'true'].includes(String(process.env.AHA_NOTIFY ?? '').trim().toLowerCase());
const notifyPlatform = process.env.AHA_NOTIFY_PLATFORM || process.platform;
const notifier = createNotifier({ enabled: notifyOn, platform: notifyPlatform, log: console.error });

// Opt-in snapshot redaction (see src/redact.mjs): mask sensitive-data shapes
// in tool results before they reach the model. Identity no-op when off —
// the daemon, journal and page keep the raw values either way.
const redactOn = ['on', '1', 'true'].includes(String(process.env.AHA_REDACT ?? '').trim().toLowerCase());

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

// Ask mode: the elicitor wraps elicitInput with a fixed two-field schema. The
// SDK enforces the timeout itself (RequestOptions.timeout) and rejects with an
// McpError of code -32001 when it fires; approval.mjs maps that to "expired".
const APPROVAL_SCHEMA = {
  type: 'object',
  properties: {
    decision: {
      type: 'string',
      enum: ['approve', 'deny'],
      title: 'Decision',
      description: 'Approve or deny this tool call.',
    },
    note: { type: 'string', title: 'Note', description: 'Optional note (recorded in the journal).' },
  },
  required: ['decision'],
};
const approver = createApprover({
  elicitor: async (req) =>
    server.elicitInput(
      { mode: 'form', message: `Approve ${req.tool}?\n${req.preview}`, requestedSchema: APPROVAL_SCHEMA },
      { timeout: askTimeoutSec * 1000 },
    ),
  httpPort: askPort,
  timeoutMs: askTimeoutSec * 1000,
  log: (line) => console.error(line),
  notifier,
});

// Short, sanitized, human-readable rendering of the call arguments for the
// approval prompt. sanitizeArgs drops image payloads; the hard cap keeps the
// prompt small no matter what the agent sends.
function approvalPreview(args) {
  const text = JSON.stringify(sanitizeArgs(args ?? {}));
  return text.length > 800 ? text.slice(0, 800) + '…' : text;
}

// Per-origin grant check: ask the daemon where the browser is RIGHT NOW and
// see whether that origin carries a grant for this tool. Satisfies ASK
// verdicts only (hard blocks already ran inside checkCall), and fails closed:
// any page-state problem returns granted:false so the caller falls through to
// the normal ask flow. Resolves to
//   { granted: true, origin, ms } | { granted: false, why }
async function tryGrant(policy, tool) {
  const startedAt = Date.now();
  let r;
  try {
    r = await fetch(`${BASE}/page-state`, { signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    return { granted: false, why: `page-state unavailable (${e.message})` };
  }
  if (!r.ok) {
    // Includes the 404 from a daemon that predates /page-state: an old daemon
    // means no grant info, so the call degrades to the normal ask path.
    return { granted: false, why: `page-state unavailable (http ${r.status})` };
  }
  let body;
  try {
    body = await r.json();
  } catch {
    return { granted: false, why: 'page-state unavailable (non-JSON response)' };
  }
  if (body?.ok !== true || typeof body.origin !== 'string') {
    return { granted: false, why: `page-state unavailable (${body?.error ?? 'missing origin'})` };
  }
  let hostname;
  try {
    hostname = new URL(body.origin).hostname; // .hostname, not .host — no port
  } catch {
    return { granted: false, why: `page-state unavailable (bad origin ${JSON.stringify(body.origin)})` };
  }
  const m = matchGrant(policy.grants, hostname, tool);
  if (m.matched) return { granted: true, origin: body.origin, ms: Date.now() - startedAt };
  return { granted: false, why: `no grant matches origin ${body.origin}` };
}

// Proxy-side tool: the daemon's watched download directory (opt-in
// AHA_DOWNLOAD_DIR). Read-only observation — names, sizes and times only,
// never file contents — so it rides the SAME trust gate as the daemon tools
// (checkCall + journaling; it's on the readonly allow list) and is served by
// GET /downloads instead of POST /call.
const DOWNLOADS_TOOL = {
  name: 'aha_list_downloads',
  description:
    "List files that appeared in the daemon's watched download directory since the daemon started (aha-daemon AHA_DOWNLOAD_DIR). Read-only observation of file names, sizes and times — never reads file contents.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

// Proxy-side tools: the daemon's scheduled tasks (opt-in AHA_SCHEDULE_FILE).
// Read-only observation of scheduler state and the run log — never creates,
// changes or triggers a task — so they ride the SAME trust gate as the daemon
// tools (checkCall + journaling; both are on the readonly allow list) and are
// served by GET /tasks and GET /tasks/runs instead of POST /call.
const TASKS_TOOL = {
  name: 'aha_list_tasks',
  description:
    "List the daemon's scheduled tasks (aha-daemon AHA_SCHEDULE_FILE): schedule, enabled state, next fire time and last run outcome. Read-only observation — it never creates, changes or triggers tasks.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};
const TASK_RUNS_TOOL = {
  name: 'aha_task_runs',
  description:
    "Show recent runs of the daemon's scheduled tasks (aha-daemon AHA_SCHEDULE_FILE): per-step outcomes, status and duration. Read-only observation of the daemon's run log.",
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'task id; omit for all tasks' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'max runs to return (default 20)' },
    },
    additionalProperties: false,
  },
};

// Human-readable relative age: "42 s ago", "1 m ago", "3 h ago", "2 d ago".
function ago(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

// Render a GET /downloads body as the tool's text content:
//   1 new file(s) in <dir> since daemon start:
//   report.pdf — 12,345 B — 42 s ago (seen 1 m ago)
// or, with nothing new: "no downloads in <dir> since daemon start".
// The "(seen …)" part appears only when the daemon provides firstSeenMs.
function formatDownloads(body) {
  const now = Date.now();
  const dir = typeof body.dir === 'string' ? body.dir : '?';
  const files = Array.isArray(body.files) ? body.files : [];
  if (files.length === 0) return `no downloads in ${dir} since daemon start`;
  const lines = files.map((f) => {
    const name = f && typeof f.name === 'string' ? f.name : '?';
    const size = f && typeof f.size === 'number' ? f.size.toLocaleString('en-US') : '?';
    let line = `${name} — ${size} B`;
    const mtimeMs = f && typeof f.mtime === 'string' ? Date.parse(f.mtime) : NaN;
    if (Number.isFinite(mtimeMs)) line += ` — ${ago(now - mtimeMs)}`;
    if (f && typeof f.firstSeenMs === 'number') line += ` (seen ${ago(now - f.firstSeenMs)})`;
    return line;
  });
  return `${files.length} new file${files.length === 1 ? '' : 's'} in ${dir} since daemon start:\n` + lines.join('\n');
}

// Render a GET /tasks body as the tool's text content:
//   2 scheduled tasks on the daemon:
//   morning-check — daily 06:30 (mon-fri) — next 2026-12-30T06:30:00.000Z — last ok (2 h ago)
// or, with none: "no scheduled tasks on the daemon".
// "next —" when the task is done/has no next fire; "last —" when it never ran;
// a "(disabled)" suffix when enabled is false.
function formatTasks(body) {
  const now = Date.now();
  const tasks = Array.isArray(body.tasks) ? body.tasks : [];
  if (tasks.length === 0) return 'no scheduled tasks on the daemon';
  const lines = tasks.map((t) => {
    const id = t && typeof t.id === 'string' ? t.id : '?';
    const schedule = t && typeof t.schedule === 'string' ? t.schedule : '?';
    const next = t && typeof t.nextFire === 'string' ? t.nextFire : '—';
    let last = '—';
    if (t && t.lastRun && typeof t.lastRun.status === 'string') {
      const tsMs = Date.parse(t.lastRun.ts);
      last = Number.isFinite(tsMs) ? `${t.lastRun.status} (${ago(now - tsMs)})` : t.lastRun.status;
    }
    let line = `${id} — ${schedule} — next ${next} — last ${last}`;
    if (t && t.enabled === false) line += ' (disabled)';
    return line;
  });
  return `${tasks.length} scheduled task${tasks.length === 1 ? '' : 's'} on the daemon:\n` + lines.join('\n');
}

// Render a GET /tasks/runs body as the tool's text content, one line per run
// (newest first, as the daemon returns them):
//   morning-check 2026-12-29T06:30:04.000Z ok (3.2s) steps: browser_navigate ok, browser_snapshot ok
// or, with none: "no recorded runs".
function formatTaskRuns(body) {
  const runs = Array.isArray(body.runs) ? body.runs : [];
  if (runs.length === 0) return 'no recorded runs';
  const lines = runs.map((r) => {
    const id = r && typeof r.taskId === 'string' ? r.taskId : '?';
    const ts = r && typeof r.ts === 'string' ? r.ts : '?';
    const status = r && typeof r.status === 'string' ? r.status : '?';
    const dur = r && typeof r.durationMs === 'number' ? ` (${(r.durationMs / 1000).toFixed(1)}s)` : '';
    const steps = Array.isArray(r.steps) ? r.steps : [];
    const stepDesc = steps.length
      ? steps.map((s) => `${s && typeof s.tool === 'string' ? s.tool : '?'} ${s && s.ok ? 'ok' : 'fail'}`).join(', ')
      : '(no steps)';
    return `${id} ${ts} ${status}${dur} steps: ${stepDesc}`;
  });
  return lines.join('\n');
}

// aha_list_downloads call path: same journal shape as a forwarded call
// (args: {} — the tool takes no arguments); a 503 means the daemon was
// started without AHA_DOWNLOAD_DIR, which the client can act on directly.
async function runDownloadsCall(tool, args, approval) {
  const startedAt = Date.now();
  let r;
  try {
    r = await fetch(`${BASE}/downloads`);
  } catch (e) {
    journal.record({
      ts: new Date().toISOString(),
      tool,
      ok: false,
      error: e.message,
      ms: Date.now() - startedAt,
      args: sanitizeArgs(args ?? {}),
      ...(approval ? { approval } : {}),
    });
    // Network-failure text carries no page data — deliberately left
    // UNREDACTED even when AHA_REDACT is on.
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
  // Build the result BEFORE the journal record so the record can carry the
  // additive redacted field (present only when hits > 0).
  let result;
  let redactedHits = 0;
  if (body.ok !== true) {
    if (r.status === 503) {
      result = {
        content: [
          {
            type: 'text',
            text: 'aha-mcp: download watching is not enabled on the daemon (set AHA_DOWNLOAD_DIR and restart it)',
          },
        ],
        isError: true,
      };
    } else {
      result = {
        content: [{ type: 'text', text: `aha-daemon error: ${body.error ?? JSON.stringify(body)}` }],
        isError: true,
      };
    }
  } else {
    // Success: the formatted listing is the proxy's outgoing view — mask
    // sensitive-data shapes when AHA_REDACT is on (identity no-op when off).
    let text = formatDownloads(body);
    if (redactOn) {
      const masked = redactText(text);
      redactedHits = masked.hits;
      text = masked.text;
    }
    result = { content: [{ type: 'text', text }], isError: false };
  }
  journal.record({
    ts: new Date().toISOString(),
    tool,
    ok: body.ok === true,
    isError: false,
    ms: Date.now() - startedAt,
    args: sanitizeArgs(args ?? {}),
    ...(approval ? { approval } : {}),
    ...(redactedHits > 0 ? { redacted: redactedHits } : {}),
  });
  return result;
}

// aha_list_tasks / aha_task_runs call paths: same journal shape as a forwarded
// call (args as given); a 503 means the daemon was started without
// AHA_SCHEDULE_FILE, which the client can act on directly.
async function runTasksCall(tool, args, approval) {
  const startedAt = Date.now();
  let r;
  try {
    r = await fetch(`${BASE}/tasks`);
  } catch (e) {
    journal.record({
      ts: new Date().toISOString(),
      tool,
      ok: false,
      error: e.message,
      ms: Date.now() - startedAt,
      args: sanitizeArgs(args ?? {}),
      ...(approval ? { approval } : {}),
    });
    // Network-failure text carries no page data — deliberately left
    // UNREDACTED even when AHA_REDACT is on.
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
  // Build the result BEFORE the journal record so the record can carry the
  // additive redacted field (present only when hits > 0).
  let result;
  let redactedHits = 0;
  if (body.ok !== true) {
    if (r.status === 503) {
      result = {
        content: [
          {
            type: 'text',
            text: 'aha-mcp: scheduled tasks are not enabled on the daemon (set AHA_SCHEDULE_FILE and restart it)',
          },
        ],
        isError: true,
      };
    } else {
      result = {
        content: [{ type: 'text', text: `aha-daemon error: ${body.error ?? JSON.stringify(body)}` }],
        isError: true,
      };
    }
  } else {
    // Success: the formatted listing is the proxy's outgoing view — mask
    // sensitive-data shapes when AHA_REDACT is on (identity no-op when off).
    let text = formatTasks(body);
    if (redactOn) {
      const masked = redactText(text);
      redactedHits = masked.hits;
      text = masked.text;
    }
    result = { content: [{ type: 'text', text }], isError: false };
  }
  journal.record({
    ts: new Date().toISOString(),
    tool,
    ok: body.ok === true,
    isError: false,
    ms: Date.now() - startedAt,
    args: sanitizeArgs(args ?? {}),
    ...(approval ? { approval } : {}),
    ...(redactedHits > 0 ? { redacted: redactedHits } : {}),
  });
  return result;
}

async function runTaskRunsCall(tool, args, approval) {
  const params = new URLSearchParams();
  if (args && typeof args.task === 'string' && args.task !== '') params.set('task', args.task);
  if (args && typeof args.limit === 'number' && Number.isFinite(args.limit)) params.set('limit', String(args.limit));
  const qs = params.toString();
  const startedAt = Date.now();
  let r;
  try {
    r = await fetch(`${BASE}/tasks/runs${qs ? `?${qs}` : ''}`);
  } catch (e) {
    journal.record({
      ts: new Date().toISOString(),
      tool,
      ok: false,
      error: e.message,
      ms: Date.now() - startedAt,
      args: sanitizeArgs(args ?? {}),
      ...(approval ? { approval } : {}),
    });
    // Network-failure text carries no page data — deliberately left
    // UNREDACTED even when AHA_REDACT is on.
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
  // Build the result BEFORE the journal record so the record can carry the
  // additive redacted field (present only when hits > 0).
  let result;
  let redactedHits = 0;
  if (body.ok !== true) {
    if (r.status === 503) {
      result = {
        content: [
          {
            type: 'text',
            text: 'aha-mcp: scheduled tasks are not enabled on the daemon (set AHA_SCHEDULE_FILE and restart it)',
          },
        ],
        isError: true,
      };
    } else {
      result = {
        content: [{ type: 'text', text: `aha-daemon error: ${body.error ?? JSON.stringify(body)}` }],
        isError: true,
      };
    }
  } else {
    // Success: the formatted run log is the proxy's outgoing view — mask
    // sensitive-data shapes when AHA_REDACT is on (identity no-op when off).
    let text = formatTaskRuns(body);
    if (redactOn) {
      const masked = redactText(text);
      redactedHits = masked.hits;
      text = masked.text;
    }
    result = { content: [{ type: 'text', text }], isError: false };
  }
  journal.record({
    ts: new Date().toISOString(),
    tool,
    ok: body.ok === true,
    isError: false,
    ms: Date.now() - startedAt,
    args: sanitizeArgs(args ?? {}),
    ...(approval ? { approval } : {}),
    ...(redactedHits > 0 ? { redacted: redactedHits } : {}),
  });
  return result;
}

// Pass the daemon's tools through verbatim (name, description, inputSchema),
// re-fetching once the cached list is older than AHA_TOOLS_TTL. A failed
// refresh keeps the stale list — a transient blip must not break tools/list.
// The proxy's own observation tools (aha_list_downloads, aha_list_tasks,
// aha_task_runs) are appended after the daemon's list.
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
  return { tools: [...daemonTools, DOWNLOADS_TOOL, TASKS_TOOL, TASK_RUNS_TOOL] };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  // Trust layer: decide BEFORE touching the daemon. Denials never reach it.
  const verdict = checkCall(policy, name, args ?? {});

  // Ask mode: hold the call for a human decision before anything else. An
  // unapproved call is journaled and returned as an error WITHOUT touching
  // the daemon; an approved one skips the allow/deny gate below (an ask
  // verdict carries no `allowed` flag — its outcome IS the decision) and
  // falls through to the normal forward path.
  let approval = null; // { channel, outcome, waitedMs, note? } — journal field
  if (verdict.ask) {
    // Per-origin grants: while the browser sits on a granted origin, satisfy
    // the ask verdict without prompting a human. Grants can never loosen a
    // hard block (deny list, blocked hosts, blocked patterns all fired above
    // in checkCall), and any page-state failure leaves approval null so the
    // call falls through to the approver below — fail closed.
    if (policy.grants?.length) {
      const g = await tryGrant(policy, name);
      if (g.granted) {
        approval = { channel: 'grant', outcome: 'approved', waitedMs: g.ms, note: 'origin ' + g.origin };
      } else {
        console.error(`[aha-mcp] grant check for ${name}: ${g.why}`);
      }
    }
    if (!approval) {
      const decision = await approver.requestApproval({ tool: name, preview: approvalPreview(args) });
      approval = { channel: decision.channel, outcome: decision.outcome, waitedMs: decision.waitedMs };
      if (decision.note) approval.note = decision.note;
    }
    if (approval.outcome !== 'approved') {
      journal.record({
        ts: new Date().toISOString(),
        tool: name,
        ok: false,
        denied: `approval ${approval.outcome}`,
        approval,
        ms: 0,
        args: sanitizeArgs(args ?? {}),
      });
      return {
        content: [
          {
            type: 'text',
            text: `aha-mcp approval: ${name} not approved (${approval.outcome}${approval.note ? ': ' + approval.note : ''})`,
          },
        ],
        isError: true,
      };
    }
  } else if (!verdict.allowed) {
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

  // aha_list_downloads passed the same trust gate as any other tool (deny /
  // ask / grants all applied above); serve it from GET /downloads instead of
  // POST /call — it observes the daemon's disk, not the browser.
  if (name === 'aha_list_downloads') {
    return runDownloadsCall(name, args, approval);
  }
  // aha_list_tasks / aha_task_runs passed the same trust gate as any other
  // tool (deny / ask / grants all applied above); serve them from
  // GET /tasks[/runs] instead of POST /call — they observe the daemon's
  // scheduler state, not the browser.
  if (name === 'aha_list_tasks') {
    return runTasksCall(name, args, approval);
  }
  if (name === 'aha_task_runs') {
    return runTaskRunsCall(name, args, approval);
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
      ...(approval ? { approval } : {}),
    });
    // Network-failure text carries no page data — deliberately left
    // UNREDACTED even when AHA_REDACT is on.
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
  // Build the result BEFORE the journal record so the record can carry the
  // additive redacted field (present only when hits > 0). Snapshot redaction
  // (opt-in AHA_REDACT) masks the proxy's outgoing view — the daemon, journal
  // and page keep the raw values. Identity no-op when off.
  let result;
  let redactedHits = 0;
  if (body.ok !== true) {
    const errText = `aha-daemon error: ${body.error ?? JSON.stringify(body)}`;
    // Playwright errors quote URLs, and URLs carry tokens — daemon error
    // text is masked like any result text when redaction is on.
    const masked = redactOn ? redactText(errText) : null;
    redactedHits = masked ? masked.hits : 0;
    result = {
      content: [{ type: 'text', text: masked ? masked.text : errText }],
      isError: true,
    };
  } else {
    // Daemon text parts are plain strings; wrap them as MCP text content.
    // Image parts are already MCP-shaped objects and pass through intact
    // (redactContent forwards non-text parts by reference).
    const content = (body.content ?? []).map((c) =>
      typeof c === 'string' ? { type: 'text', text: c } : c,
    );
    const rc = redactOn ? redactContent(content) : { parts: content, hits: 0 };
    redactedHits = rc.hits;
    result = { content: rc.parts, isError: !!body.isError };
  }
  journal.record({
    ts: new Date().toISOString(),
    tool: name,
    ok: body.ok === true,
    isError: !!body.isError,
    ms: Date.now() - startedAt,
    args: sanitizeArgs(args ?? {}),
    ...(approval ? { approval } : {}),
    ...(redactedHits > 0 ? { redacted: redactedHits } : {}),
  });
  return result;
});

// Exit promptly when the client disconnects (stdin closes).
const transport = new StdioServerTransport();
transport.onclose = () => {
  journal.close();
  process.exit(0);
};
await server.connect(transport);
// Settle the approval endpoint's bind (success or EADDRINUSE degrade) so the
// banner describes a final state; on loopback this resolves in milliseconds.
await approver.httpReady;
console.error(
  `[aha-mcp] ready, proxying ${daemonTools.length} daemon tools (+ aha_list_downloads, aha_list_tasks, aha_task_runs) from ${BASE} (policy: ${policyLabel}, journal: ${journalPath || 'off'}, ask: ${askLabel}, notify: ${notifyOn ? 'on' : 'off'}, redact: ${redactOn ? 'on' : 'off'})`,
);
