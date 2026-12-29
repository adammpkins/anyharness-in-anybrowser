// approval — human-in-the-loop approval for aha-mcp "ask" verdicts.
//
// Pure-ish: no SDK imports, no daemon knowledge — the proxy hands a pending
// call to requestApproval() and the approver tries its channels in order:
//   1. elicitor(req) — MCP elicitation. The server.mjs side passes a closure
//      around Server.elicitInput (form mode); this module only sees the
//      resulting { action, content } or a thrown error.
//   2. local HTTP endpoint (opt-in via AHA_ASK_PORT) — a human or script
//      polls GET /pending and POSTs /decide.
//   3. fail closed — neither channel available -> denied, never forwarded.
//
// A timeout bounds whichever channel is active. Channel 1's timeout is
// enforced by the SDK itself (RequestOptions.timeout): it rejects with an
// McpError of code -32001 (RequestTimeout), which maps to "expired" rather
// than falling through — the human already had the full window on the native
// channel. Only the capability error ("Client does not support form
// elicitation.") falls through to channel 2, because there channel 1 was
// never actually offered.
//
// An optional notifier (injected, see src/mcp/notify.mjs) fires an OS
// notification when a human decision is requested — pending only, never on
// resolution or expiry. It is observation-only and can't affect the flow.

import http from 'node:http';

const REQUEST_TIMEOUT_CODE = -32001; // MCP ErrorCode.RequestTimeout (SDK constant)

/**
 * Approve-or-deny a single held tool call.
 *
 * req: { tool, preview } — preview is a short, sanitized, human-readable
 * rendering of the call arguments (the server.mjs side caps it).
 *
 * Resolves to { outcome, channel, waitedMs, note? }:
 *   outcome: 'approved' | 'denied' | 'expired' | 'no-channel'
 *   channel: 'elicitation' | 'http' | null
 */
export function createApprover({ elicitor = null, httpPort = null, timeoutMs = 300_000, log = () => {}, notifier = null }) {
  const pending = new Map(); // id -> { req, ts, settle }
  let nextId = 1;
  let httpUp = false;
  let httpServer = null;

  if (httpPort !== null) {
    httpServer = startApprovalHttp(httpPort, {
      onDecide: (id, decision) => {
        const entry = pending.get(id);
        if (!entry) return false; // unknown or already settled
        pending.delete(id);
        entry.settle(decision === 'approve' ? 'approved' : 'denied');
        return true;
      },
      listPending: () =>
        [...pending.entries()].map(([id, e]) => ({ id, tool: e.req.tool, preview: e.req.preview, ts: e.ts })),
    });
    httpServer.on('listening', () => {
      httpUp = true;
    });
    httpServer.on('error', (e) => {
      if (!httpUp) {
        // Bind failure (EADDRINUSE & co.): degrade to no-channel, never crash.
        log(
          `[aha-mcp] approval endpoint: cannot bind 127.0.0.1:${httpPort} (${e.code || e.message}); ` +
            'ask mode degrades to no-channel (calls will be denied)',
        );
      }
    });
  }

  async function requestApproval(req) {
    const startedAt = Date.now();
    const id = nextId++;
    const full = { ...req, id };

    // Channel 1: MCP elicitation (protocol-native, preferred).
    if (typeof elicitor === 'function') {
      // Ping the human: someone is about to be asked in their harness UI.
      notifier?.notify(
        'aha-mcp: approval pending',
        `${full.tool}${full.preview ? ' — ' + full.preview : ''}\nrespond in your MCP harness`,
      );
      try {
        const res = await elicitor(full);
        return mapElicitation(res, startedAt);
      } catch (e) {
        if (isCapabilityError(e)) {
          // Client didn't advertise form elicitation: fall through to channel 2.
        } else if (e && e.code === REQUEST_TIMEOUT_CODE) {
          // The SDK cancelled the in-flight elicitation after timeoutMs.
          return finish({ outcome: 'expired', channel: 'elicitation', startedAt });
        } else {
          // Channel was live but errored (client JSON-RPC error, schema
          // validation failure, transport death): fail closed, don't re-prompt
          // over a second channel.
          return finish({
            outcome: 'denied',
            channel: 'elicitation',
            startedAt,
            note: `elicitation failed: ${e && e.message ? e.message : String(e)}`,
          });
        }
      }
    }

    // Channel 2: local HTTP approval endpoint.
    if (httpPort !== null && httpUp) {
      const entry = { req: full, ts: new Date().toISOString(), settle: null };
      const decided = new Promise((resolve) => {
        entry.settle = resolve;
      });
      pending.set(id, entry);
      log(
        `[aha-mcp] approval pending #${id}: ${full.tool} — ` +
          `POST http://127.0.0.1:${httpPort}/decide {"id":${id},"decision":"approve"} (or "deny"); ` +
          `list with GET http://127.0.0.1:${httpPort}/pending`,
      );
      // Same info as the stderr line above, as a toast for the walk-away case.
      notifier?.notify(
        'aha-mcp: approval pending',
        `${full.tool}${full.preview ? ' — ' + full.preview : ''}\nopen http://127.0.0.1:${httpPort}/pending`,
      );
      const timer = setTimeout(() => {
        if (pending.delete(id)) entry.settle('expired');
      }, timeoutMs);
      const outcome = await decided;
      clearTimeout(timer);
      return finish({ outcome, channel: 'http', startedAt });
    }

    // Channel 3: fail closed.
    return finish({
      outcome: 'no-channel',
      channel: null,
      startedAt,
      note: 'no approval channel available',
    });
  }

  function close() {
    if (httpServer) {
      for (const [id, entry] of [...pending]) {
        pending.delete(id);
        entry.settle('expired'); // unblock any caller still waiting
      }
      httpServer.close();
    }
  }

  return { requestApproval, close, httpReady: httpServer ? new Promise((res) => {
    httpServer.once('listening', () => res(true));
    httpServer.once('error', () => res(false));
  }) : Promise.resolve(false) };
}

function finish({ outcome, channel, startedAt, note }) {
  const result = { outcome, channel, waitedMs: Date.now() - startedAt };
  if (note) result.note = note;
  return result;
}

// Plain Error from the SDK's internal capability gate — distinct from the
// McpErrors (which carry a numeric .code) raised by real request failures.
function isCapabilityError(e) {
  return !!e && e.code === undefined && /does not support form elicitation/.test(String(e && e.message));
}

function mapElicitation(res, startedAt) {
  const content = (res && res.content) || {};
  if (res && res.action === 'accept' && content.decision === 'approve') {
    return finish({ outcome: 'approved', channel: 'elicitation', startedAt, note: optStr(content.note) });
  }
  if (res && res.action === 'accept' && content.decision === 'deny') {
    return finish({ outcome: 'denied', channel: 'elicitation', startedAt, note: optStr(content.note) });
  }
  // decline, cancel, or anything unexpected: fail closed.
  return finish({
    outcome: 'denied',
    channel: 'elicitation',
    startedAt,
    note: res && res.action ? `user ${res.action}` : 'unrecognized elicitation response',
  });
}

function optStr(v) {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * Local HTTP approval endpoint, bound to 127.0.0.1 only:
 *   GET  /pending           -> 200 {"pending":[{id, tool, preview, ts}]}
 *   POST /decide            body {"id":<int>,"decision":"approve"|"deny"}
 *                           -> 200 {"ok":true} | 404 unknown id | 400 malformed
 * All responses are JSON. A bind failure is reported on the server's 'error'
 * event (console.error here) and must NOT crash the caller — the proxy keeps
 * running without channel 2.
 */
export function startApprovalHttp(port, { onDecide, listPending }) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (req.method === 'GET' && url.pathname === '/pending') {
      send(200, { pending: listPending() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/decide') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let parsed;
        try {
          parsed = JSON.parse(body || '{}');
        } catch {
          send(400, { ok: false, error: 'body must be valid JSON' });
          return;
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          send(400, { ok: false, error: 'body must be a JSON object' });
          return;
        }
        const { id, decision } = parsed;
        if (!Number.isInteger(id)) {
          send(400, { ok: false, error: '"id" must be an integer' });
          return;
        }
        if (decision !== 'approve' && decision !== 'deny') {
          send(400, { ok: false, error: '"decision" must be "approve" or "deny"' });
          return;
        }
        if (!onDecide(id, decision)) {
          send(404, { ok: false, error: 'unknown id' });
          return;
        }
        send(200, { ok: true });
      });
      return;
    }

    send(404, { ok: false, error: 'not found' });
  });
  server.on('error', (e) => {
    console.error(`[aha-mcp] approval endpoint: cannot bind 127.0.0.1:${port} (${e.code || e.message})`);
  });
  server.listen(port, '127.0.0.1');
  return server;
}
