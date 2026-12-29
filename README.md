# anyharness-in-anybrowser

**Any harness. Any browser.**

anyharness-in-anybrowser is a vendor-neutral MCP bridge that hands any MCP-capable AI
agent a persistent, already-open, already-logged-in browser tab. A small daemon
(`aha-daemon`) keeps one real Playwright MCP connection alive across agent sessions;
any harness — Claude Code, OpenCode, Cursor, or a custom local/remote agent — plugs in
through a thin stdio MCP server (`aha-mcp`) and gets the full official playwright-mcp
toolset underneath: navigate, click, type, snapshot, screenshot, evaluate, and friends.
An ops-file runner (`aha-run`) adds scripted multi-step automation with retries.
Your agent sessions are disposable. Your browser tab is not.

## Why

Browsers are stateful; agents are ephemeral. When an agent session ends, the tab it was
working in dies with it — the login evaporates, the scroll position is gone, the
half-filled form is history. Meanwhile every harness ships its own bespoke
browser-control glue, and none of them touch *your* browser: the one that's actually
logged in, with your profile, your cookies, your extensions.

This project inverts that. A persistent daemon keeps ONE real browser tab alive across
sessions. Any MCP-speaking agent connects to it, picks up exactly where the last one
left off — same tab, same window, still logged in — and gets the full playwright-mcp
toolset. No vendor lock-in, no per-harness browser glue, no fresh blank tab per
invocation.

## Quick start

Prereqs: Node ≥ 18. For extension mode you also need the Playwright MCP browser
extension installed in the browser you want driven, plus the token you configured for
it.

```sh
git clone <your-repo-url> anyharness-in-anybrowser
cd anyharness-in-anybrowser
npm install
npm link   # optional: puts aha-daemon / aha-run / aha-mcp on your PATH
```

Without `npm link`, invoke the binaries as `node src/daemon.mjs`,
`node src/run.mjs`, `node src/mcp/server.mjs`.

### 1. Start the daemon

**Extension mode (default)** — drives your real, logged-in browser:

```powershell
# Windows PowerShell
$env:AHA_TOKEN = "your-extension-bridge-token"
aha-daemon
```

```sh
# macOS / Linux
AHA_TOKEN=your-extension-bridge-token aha-daemon
```

**Local mode** — spins up its own standalone browser (no extension, no token):

```sh
AHA_MODE=local aha-daemon                  # its own Chrome window
AHA_MODE=local AHA_HEADLESS=1 aha-daemon   # headless (CI-friendly)
```

The daemon prints `[daemon] listening on 127.0.0.1:7788 (mcp pid …)` and, once the MCP
handshake completes, `[daemon] initialized (extension mode), ready`. Confirm:

```sh
curl http://127.0.0.1:7788/health
# {"ok":true,"pid":1234}
```

### 2. Point an MCP client at `aha-mcp`

Claude Code — `.mcp.json` at the project root (or merge into `~/.claude.json`):

```json
{
  "mcpServers": {
    "aha": {
      "command": "aha-mcp",
      "env": { "AHA_DAEMON_URL": "http://127.0.0.1:7788" }
    }
  }
}
```

Generic MCP client — any stdio-based client wants command/args/env; adapt to your
client's schema:

```json
{
  "command": "aha-mcp",
  "args": [],
  "env": { "AHA_DAEMON_URL": "http://127.0.0.1:7788" }
}
```

### 3. First tool call

Ask your agent "open https://example.com and tell me the title" — or skip the agent and
hit the daemon's HTTP API directly:

```sh
curl -X POST http://127.0.0.1:7788/call \
  -H 'content-type: application/json' \
  -d '{"name":"browser_navigate","arguments":{"url":"https://example.com"}}'
```

(Windows PowerShell: use `curl.exe`, or `Invoke-RestMethod`.)

That's it. Next session, next harness — same tab.

## The three binaries

| Binary | What it is | Talks to |
| --- | --- | --- |
| `aha-daemon` | Long-lived process that spawns the official `@playwright/mcp` server (pinned `0.0.83`), keeps one connection alive, and serves a small localhost HTTP API | Your browser — via the Playwright MCP extension, or a browser it launches itself |
| `aha-mcp` | Thin stdio MCP server any harness can attach to; proxies the daemon's `/tools` + `/call` (no browser logic), plus its own read-only observation tools `aha_list_downloads`, `aha_list_tasks` and `aha_task_runs`, backed by the daemon's `GET /downloads`, `GET /tasks` and `GET /tasks/runs` | The daemon, over HTTP |
| `aha-run` | Batch runner: executes a JSON ops file of tool calls, sequentially, with retries | The daemon, over HTTP |

## Environment variables

| Var | Default | Meaning | Read by |
| --- | --- | --- | --- |
| `AHA_HOST` | `127.0.0.1` | Daemon bind address | `aha-daemon` |
| `AHA_PORT` | `7788` | Daemon bind port | `aha-daemon` |
| `AHA_MODE` | `extension` | `extension` = drive your real browser via the Playwright MCP extension; `local` = launch a standalone browser. Any other value exits with code 2 | `aha-daemon` |
| `AHA_TOKEN` | — (required in extension mode) | Extension-bridge auth token; handed to the child as `PLAYWRIGHT_MCP_EXTENSION_TOKEN`. Read only from env, never logged | `aha-daemon` |
| `AHA_BROWSER` | `chrome` | Browser name for local mode (passed to `--browser`) | `aha-daemon` |
| `AHA_HEADLESS` | off | Set to `1` to add `--headless` (local mode only) | `aha-daemon` |
| `AHA_DOWNLOAD_DIR` | off | Directory to watch for finished downloads; off unless set (never created) | `aha-daemon` |
| `AHA_SCHEDULE_FILE` | off | Owner-authored JSON schedule file driving recurring/one-shot browser actions on the daemon; off unless set (never created) — see [capabilities](docs/capabilities.md#scheduled-tasks) | `aha-daemon` |
| `AHA_DAEMON_URL` | `http://127.0.0.1:7788` | Where clients find the daemon | `aha-mcp`, `aha-run` |
| `AHA_POLICY` | `full` | `full` = allow everything; `readonly` = only the observation tools; `interactive` = hold every call for a human approval; any other value = path to a JSON policy file (see Guardrails) | `aha-mcp` |
| `AHA_JOURNAL` | off | Path for the JSONL session journal — one sanitized line per tool call; off unless set | `aha-mcp` |
| `AHA_TOOLS_TTL` | `300` | Seconds before `aha-mcp` re-fetches the daemon's tool list | `aha-mcp` |
| `AHA_ASK_PORT` | off | Port for the local approval endpoint (`GET /pending`, `POST /decide`), bound to loopback only; unset = off | `aha-mcp` |
| `AHA_ASK_TIMEOUT` | `300` | Seconds a held "ask" call waits for a human decision before failing closed | `aha-mcp` |
| `AHA_NOTIFY` | off | `off` \| `on` — OS toast when a call is held for a human approval; default off, fire-and-forget (never affects the decision) | `aha-mcp` |
| `AHA_NOTIFY_PLATFORM` | detected platform | Override the platform used to pick the notification backend (mainly for testing) | `aha-mcp` |
| `AHA_REDACT` | off | `off` \| `on` — proxy-side masking of sensitive-data shapes (card numbers, IBANs, API keys, bearer tokens, private key blocks) in tool results before they reach the model; identity no-op when unset | `aha-mcp` |

## Guardrails

`aha-mcp` checks a static policy before any call reaches the daemon — denials
never touch your browser. `AHA_POLICY=readonly` allows only the observation
tools (including the proxy-side `aha_list_downloads`, `aha_list_tasks` and
`aha_task_runs` — all pure observation, none of them can act on the browser);
`interactive` holds every call for a human approval (MCP elicitation, or the
local endpoint when `AHA_ASK_PORT` is set); `AHA_JOURNAL=path` logs each call
sanitized. Per-origin grants in a custom policy auto-approve ask verdicts while
the browser sits on a trusted origin. With `AHA_NOTIFY=on`, a pending approval
also pops an OS toast — an observation-only side effect of the ask flow that
never affects the decision. With `AHA_REDACT=on`, tool result text is
additionally masked for sensitive-data shapes (cards, IBANs, API keys, bearer
tokens, private key blocks) before it reaches the model — a view filter over
the proxy's outgoing text only; the daemon, journal and page keep the raw
values. Custom policies are JSON files:

```json
{ "default": "ask", "allow": ["browser_snapshot"], "deny": ["browser_evaluate"] }
```

Full schema, examples, and honest gaps: [capabilities](docs/capabilities.md#trust-layer), [examples](docs/examples.md#5-guardrails--journaling), [gaps](docs/limitations.md#not-yet).

## Capabilities

The short list — details in [docs/capabilities.md](docs/capabilities.md):

- The full default playwright-mcp toolset as MCP tools: navigation, click/type/fill,
  a11y snapshots, screenshots, dialogs, tabs, console, network inspection, and
  `browser_evaluate` for raw page JS
- One persistent tab across sessions — the same tab survives agent restarts and
  harness swaps
- Real, logged-in browser sessions in extension mode
- Image content parts pass through tool responses intact (vision models get pixels)
- Scripted multi-step flows with retries and result-matching via `aha-run`

## Limitations

The short list — details in [docs/limitations.md](docs/limitations.md):

- One daemon = one browser lane per machine; tool calls are serialized
- Extension mode needs the Playwright MCP extension installed in that browser
- Tool calls through the extension bridge have a latency ceiling (~5 s observed) —
  split long waits
- a11y snapshots carry no `img src`; use `browser_evaluate` for authoritative DOM data
- No proactive file uploads — `browser_file_upload` only answers a pending file chooser
- The daemon's HTTP API is unauthenticated; it's safe because it binds to loopback
  by default

## Architecture

Three pieces, one rule: only the daemon touches the browser. `aha-daemon` is a
persistent process that owns the Playwright MCP connection and exposes a small HTTP
API; `aha-mcp` is a stateless stdio proxy with no browser logic; `aha-run` is a script
executor that posts tool calls to the daemon. Because the daemon outlives any single
agent session, the tab does too. Full picture:
[docs/architecture.md](docs/architecture.md).

```
            MCP/stdio               HTTP :7788              stdio JSON-RPC
agent ─────────────────────▶ aha-mcp ──────────────▶ aha-daemon ─────────────▶ @playwright/mcp
(Claude Code, OpenCode,     (thin proxy)                         (persistent,   (pinned 0.0.83)
 Cursor, your own agent)                                              owns the
                                                                       connection)
                                                                        │
                                            extension mode: your real Chrome ◀─┤
                                            local mode:     a launched browser ◀┘
```

## License

MIT — see [LICENSE](LICENSE).
