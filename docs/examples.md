# Examples

Five worked examples: two client configs, one scripted ops flow, one CI setup, one
guardrail/journaling setup.

## 1. Claude Code

`.mcp.json` at the project root (or merge the `mcpServers` entry into
`~/.claude.json`):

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

Notes:

- The daemon must already be running in its own terminal/process — this config only
  wires up the MCP side.
- `aha-mcp` is resolved via PATH (`npm link` or a global install). Without that, point
  the command at the file directly:
  `"command": "node", "args": ["C:/path/to/anyharness-in-anybrowser/src/mcp/server.mjs"]`.
- After restart, the `browser_*` tools show up under the `aha` server in your tool
  list. Ask for it: *"open https://example.com and tell me the title"*.

## 2. A generic MCP client

Most stdio-based MCP clients want a command/args/env block; adapt the wrapper to your
client's schema:

```json
{
  "mcpServers": {
    "aha": {
      "command": "aha-mcp",
      "args": [],
      "env": { "AHA_DAEMON_URL": "http://127.0.0.1:7788" }
    }
  }
}
```

The contract is deliberately small: the client spawns `aha-mcp`, speaks MCP over
stdio, and `aha-mcp` forwards `tools/list` → daemon `GET /tools` and `tools/call` →
daemon `POST /call`, passing text and image content parts through. And if you're
writing a custom agent that doesn't speak MCP at all, you can skip `aha-mcp` entirely:
the daemon's `/tools` + `/call` are plain JSON over localhost, which is all `aha-run`
uses.

## 3. Ops file: scripted flow with retry

Scenario: open a dashboard, run a search, wait for a row to appear (the page renders
it asynchronously), then screenshot the result.

`dashboard-flow.json`:

```json
[
  {
    "name": "browser_navigate",
    "arguments": { "url": "https://app.example.com/dashboard" }
  },
  {
    "name": "browser_type",
    "arguments": {
      "element": "the search box",
      "target": "#search",
      "text": "quarterly report"
    }
  },
  {
    "name": "browser_evaluate",
    "arguments": {
      "function": "() => (document.querySelector('.report-row') ? 'REPORT_LOADED' : 'STILL_LOADING')"
    },
    "retry": { "max": 10, "delayMs": 1500, "match": "REPORT_LOADED" }
  },
  {
    "name": "browser_take_screenshot",
    "arguments": { "filename": "dashboard-report.png" }
  }
]
```

Run it:

```sh
aha-run dashboard-flow.json
```

Commentary:

- **Op 1 — navigate.** No retry: if the daemon is down, the whole run is meaningless
  anyway, and the error prints under `### browser_navigate (CALL ERROR)`.
- **Op 2 — type.** `target` accepts a unique element selector as well as a snapshot
  ref, which is what makes scripted (non-interactive) flows possible without a snapshot
  step first.
- **Op 3 — poll with retry.** The row appears asynchronously, so we poll with
  `browser_evaluate`. `retry.match` requires `REPORT_LOADED` to appear in the tool's
  `### Result` section — matching is deliberately scoped to that section, because the
  full output also echoes the evaluate function's source under `### Ran Playwright
  code`, and a sentinel literal sitting in that source would match on attempt 1 and
  silently disable the retry loop (the exact bug fixed in 0.1.0). Ten attempts × 1.5 s
  ≈ 15 s of patience.
- **Op 4 — screenshot.** With a `filename`, the image lands on disk; the daemon still
  returns it as an image content part, and `aha-run` renders it as
  `[image image/png ~48KB]` rather than dumping base64.
- **Output shape.** One `### <name>` section per op on stdout; attempt failures stream
  to stderr as `[op 3 browser_evaluate] attempt 2/10 failed: …`.

## 4. Headless local mode for CI

No display, no extension, no token — just a clean browser that dies when the job does:

```sh
# start the daemon in local headless mode
AHA_MODE=local AHA_BROWSER=chrome AHA_HEADLESS=1 aha-daemon &
DAEMON_PID=$!

# wait until the mcp child is up
until curl -sf http://127.0.0.1:7788/health | grep -q '"ok":true'; do sleep 0.5; done

# run your scripted checks
aha-run ci-smoke.json

# tear down (SIGTERM kills the child browser too)
kill "$DAEMON_PID"
```

PowerShell variant:

```powershell
$env:AHA_MODE = "local"; $env:AHA_BROWSER = "chrome"; $env:AHA_HEADLESS = "1"
$daemon = Start-Job { aha-daemon }
# …wait for /health to report ok:true, then:
aha-run ci-smoke.json
Stop-Job $daemon; Remove-Job $daemon
```

Parallel CI lanes: give each job its own port, and point the runner at it:

```sh
AHA_PORT=7789 AHA_MODE=local AHA_HEADLESS=1 aha-daemon &   # job B
AHA_DAEMON_URL=http://127.0.0.1:7789 aha-run ci-smoke.json
```

## 5. Guardrails & journaling

Scenario: an agent may browse and read anything, but never run raw page JS, never
touch banking sites (any subdomain), and every call gets logged for later review.

`C:/path/to/policy.json`:

```json
{
  "default": "allow",
  "deny": ["browser_evaluate", "browser_run_code_unsafe"],
  "urlHosts": { "block": ["*.bank.example", "evil.example"] },
  "blockedPatterns": [
    { "pattern": "4111\\d{12}", "reason": "card numbers stay out of the browser" }
  ]
}
```

Environment (PowerShell):

```powershell
$env:AHA_POLICY = "C:/path/to/policy.json"
$env:AHA_JOURNAL = "C:/path/to/session.jsonl"
# $env:AHA_TOOLS_TTL = "300"   # optional — re-fetch /tools after N seconds
aha-mcp
```

bash equivalent:

```sh
export AHA_POLICY="C:/path/to/policy.json"
export AHA_JOURNAL="C:/path/to/session.jsonl"
aha-mcp
```

What you get:

- The ready banner names the mode: `[aha-mcp] ready, proxying 21 tools from
  http://127.0.0.1:7788 (policy: custom, journal: C:/path/to/session.jsonl)`.
- A denied call comes back as `isError: true` with text like
  `aha-mcp policy: browser_navigate denied — url host "sub.bank.example" is blocked
  by policy`, and the daemon never sees it.
- The journal grows one JSON line per call (allowed or denied):

  ```json
  {"ts":"2026-12-28T14:03:11.412Z","tool":"fake_echo_tool","ok":true,"isError":false,"ms":41,"args":{"message":"hi"}}
  ```

  Image-shaped parts are stored as `{ "type": "image", "mimeType": "image/png",
  "bytes": 88 }` — never the base64 payload. To start stricter instead of looser,
  use the built-in preset: `AHA_POLICY=readonly`.
