# Architecture

One rule: **only the daemon touches the browser.** Everything else is a client of its
small HTTP API.

## The three pieces

### `aha-daemon` — the persistent owner

The daemon is the only process in the system that speaks to a browser. At startup it:

1. Spawns the official `@playwright/mcp` server (pinned to `0.0.83`) as a child process
   over stdio JSON-RPC:
   - extension mode: `npx -y @playwright/mcp@0.0.83 --extension`
   - local mode: `npx -y @playwright/mcp@0.0.83 --browser <AHA_BROWSER> [--headless]`
   - `npx.cmd` on Windows, `npx` everywhere else (resolved per platform at startup).
2. Performs the MCP handshake once — `initialize` (protocol version `2025-03-26`)
   followed by `notifications/initialized` — and keeps that single connection alive for
   the daemon's entire lifetime.
3. Serves a small localhost HTTP API on `AHA_HOST:AHA_PORT` (default `127.0.0.1:7788`):

| Endpoint | Request | Response |
| --- | --- | --- |
| `GET /health` | — | `200 {"ok":<bool>,"pid":<int\|null>}` — `ok` is whether the MCP child process is alive |
| `GET /stderr?tail=N` | `N` defaults to `4000` | `200` text/plain — last N chars of the child's stderr (ring buffer capped at 20,000 chars) |
| `GET /tools` | — | `200` JSON array — the MCP `tools/list` result; `500 {"error":…}` on failure |
| `POST /call` | `{"name","arguments"}` | `200 {"ok":true,"content":[…],"isError":<bool>}` or `500 {"ok":false,"error":"…"}` |

Behavioral details that matter:

- **Serialization.** Tool calls share one page, so the daemon queues them: one at a
  time, in arrival order.
- **Content-part mapping.** In `/call` responses, text parts come back as plain
  strings; image parts as `{ "type": "image", "data": "<base64>", "mimeType": "…" }`
  objects so a downstream MCP proxy can forward real pixels; anything else becomes
  `"[<type>]"`.
- **Lifecycle.** `SIGINT`/`SIGTERM` kills the child and exits. If the child dies on its
  own, every in-flight call is rejected and `/health` reports `ok:false` until the
  daemon is restarted.
- **Debugging.** `GET /stderr?tail=4000` is your window into the MCP child — the daemon
  keeps the last 20,000 characters of its stderr.

### `aha-mcp` — the thin stdio proxy

A stdio MCP server (`src/mcp/server.mjs`) designed to be spawned by any MCP-capable
harness. It contains no browser logic:

- Advertise the daemon's tool list: MCP `tools/list` → `GET /tools`, passed through
  verbatim — names, descriptions, and schemas are exactly what the daemon reports
  (no renaming, no prefixing).
- Forward tool calls: MCP `tools/call` → `POST /call`.
- Configure the daemon location via `AHA_DAEMON_URL` (default
  `http://127.0.0.1:7788`).
- Pass content parts through: the daemon's plain-string text parts become MCP
  `{ "type": "text", "text": "…" }` objects; image objects
  (`{ "type": "image", "data", "mimeType" }`) are forwarded unchanged, so vision
  models get real pixels.
- Surface daemon errors as MCP errors: an `ok:false` response (HTTP 500) becomes a
  result with `isError: true`; if the daemon dies mid-session, subsequent calls
  return `isError: true` with restart guidance instead of crashing the proxy.

Startup and lifecycle: the proxy learns the tool list once, at spawn time. If the
daemon is unreachable then, it prints guidance to stderr and exits with code 1 —
stdout stays clean, because this is a stdio transport and only protocol frames may
appear on it. The tool list is cached for the process's lifetime (see
[limitations](limitations.md)); when the client disconnects (stdin closes), the
proxy exits promptly.

### `aha-run` — the ops-file runner

A batch executor for scripted flows. It reads a JSON ops file (an array of
`{name, arguments?, retry?}`), sends each op to the daemon's `/call` sequentially, and
prints one `### <name>` section per op to stdout. Retries: `retry.max` (default 1),
`retry.delayMs` (default 1500), and `retry.match` — a string that must appear in the
tool's `### Result` section for the attempt to count as success. Attempt failures
stream to stderr as `[op N name] attempt i/max failed: …`. Because it talks to the
daemon, an `aha-run` execution reuses the same tab the agent was just using.

## Data flow

```
┌────────────────────────────┐
│ agent / harness            │   Claude Code, OpenCode, Cursor, custom agent
│ (sessions are disposable)  │
└────────────┬───────────────┘
             │  MCP over stdio — spawned per session, dies with it
             ▼
┌────────────────────────────┐
│ aha-mcp                    │   thin proxy: tools/list → GET /tools,
│ (stateless, no browser     │   tools/call → POST /call
│  logic)                    │   AHA_DAEMON_URL = http://127.0.0.1:7788
└────────────┬───────────────┘
             │  HTTP, localhost
             ▼
┌────────────────────────────┐         ┌─────────────────────────────────┐
│ aha-daemon                 │  stdio  │ @playwright/mcp 0.0.83          │
│ (persistent; owns the      │  JSON-  │ (official server, child process)│
│  connection; serializes    │  RPC    │                                 │
│  calls; serves the HTTP    │◀───────▶│                                 │
│  API)                      │         └────────────────┬────────────────┘
└────────────▲───────────────┘                          │
             │  HTTP, localhost                          │
┌────────────┴───────────────┐        ┌─────────────────┴────────────────┐
│ aha-run                    │        │ extension mode:                   │
│ (ops-file runner; retries) │        │   Playwright MCP extension in     │
└────────────────────────────┘        │   your real Chrome (logged-in)    │
                                      │ local mode:                       │
                                      │   standalone browser the daemon   │
                                      │   launched (fresh profile)        │
                                      └───────────────────────────────────┘
```

## Why a daemon instead of spawning MCP per session

The naive design: each agent session spawns its own `npx @playwright/mcp` process.
Each such process starts a fresh browser context — a new blank tab, no cookies, no
state. Run ten sessions a day and you get ten blank tabs, zero continuity, and a login
wall every single time.

A persistent daemon fixes all four problems at once:

1. **Tab/window reuse.** The daemon keeps one MCP connection alive across calls, so
   the same tab/window is reused instead of spawning a fresh blank tab per invocation.
2. **Logged-in sessions survive.** In extension mode the "browser" is your real Chrome
   with your real profile. Logins, cookies, and extensions persist because nothing new
   is ever created.
3. **One browser lane per machine.** Tool calls are serialized (one at a time) because
   they share one page. The design assumes one lane; a second daemon would just fight
   the first one over the same extension bridge.
4. **Agent sessions are disposable; the browser isn't.** Harnesses rotate — Claude
   Code today, OpenCode tomorrow, a cronned custom agent next week. All of them attach
   to the same daemon and inherit the same tab. State lives in the browser, not in the
   agent.

## Extension mode vs local mode

| | `extension` (default) | `local` |
| --- | --- | --- |
| Drives | Your real, logged-in browser, via the Playwright MCP browser extension | A standalone browser the daemon launches |
| Requires | The extension installed in that browser, plus `AHA_TOKEN` | A browser install (default `chrome`, configurable via `AHA_BROWSER`) |
| Login state | Yours — real cookies, real profile | Fresh and empty |
| Headless | N/A — it's your visible browser | `AHA_HEADLESS=1` adds `--headless` |
| Best for | Interactive agent work on sites you're logged into | Automation, CI, throwaway flows |

## What `AHA_TOKEN` guards

`AHA_TOKEN` is the extension-bridge auth token — the shared secret between the
Playwright MCP server and the browser extension. How the daemon handles it:

- **Env-only.** Read from `AHA_TOKEN` and handed to the child process as
  `PLAYWRIGHT_MCP_EXTENSION_TOKEN`. Never read from anywhere else.
- **Never logged.** No log line in the daemon references it.
- **Enforced.** Missing in extension mode, the daemon exits with code 2 before
  spawning anything.

What it does *not* guard: the daemon's HTTP API has no authentication of its own. Its
protection is the loopback bind — `AHA_HOST` defaults to `127.0.0.1`. If you repoint
`AHA_HOST` off loopback, you are exposing an unauthenticated "drive this browser"
endpoint to the network. Don't.
