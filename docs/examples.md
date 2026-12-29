# Examples

Seven worked examples: two client configs, one scripted ops flow, one CI setup,
one guardrail/journaling setup, one download-watching setup, and one scheduled
morning check.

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

- The ready banner names the mode: `[aha-mcp] ready, proxying 21 daemon tools
  (+ aha_list_downloads, aha_list_tasks, aha_task_runs) from
  http://127.0.0.1:7788 (policy: custom, journal: C:/path/to/session.jsonl,
  ask: off, notify: off, redact: off)`.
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

### Approving calls

Scenario: the agent may do anything, but every call needs a human's yes first — e.g.
a new machine where you want to watch what an agent does before trusting it. Use
the preset (`AHA_POLICY=interactive`) or a file policy like:

```json
{ "default": "ask", "allow": ["browser_snapshot"] }
```

Environment (PowerShell) — with the local approval endpoint on port 7798:

```powershell
$env:AHA_POLICY = "C:/path/to/policy.json"
$env:AHA_ASK_PORT = "7798"
$env:AHA_ASK_TIMEOUT = "300"   # optional — seconds a held call waits for a human
aha-mcp
```

bash equivalent:

```sh
export AHA_POLICY="C:/path/to/policy.json"
export AHA_ASK_PORT="7798"
export AHA_ASK_TIMEOUT="300"
aha-mcp
```

When the agent hits an ask-listed tool, the call is held and the proxy prints a
line like this on stderr:

```
[aha-mcp] approval pending #1: browser_click — POST http://127.0.0.1:7798/decide {"id":1,"decision":"approve"} (or "deny"); list with GET http://127.0.0.1:7798/pending
```

List what's waiting, then decide (PowerShell):

```powershell
Invoke-RestMethod -Method Get http://127.0.0.1:7798/pending
Invoke-RestMethod -Method Post http://127.0.0.1:7798/decide `
  -ContentType "application/json" -Body '{"id":1,"decision":"approve"}'
```

curl equivalent:

```sh
curl -s http://127.0.0.1:7798/pending
curl -s -X POST http://127.0.0.1:7798/decide \
  -H 'content-type: application/json' -d '{"id":1,"decision":"approve"}'
```

Notes:

- If the harness supports MCP form elicitation (and advertises it), the prompt goes
  through the client UI instead — no port needed; `AHA_ASK_PORT` is the channel
  for clients that don't.
- An undecided call expires after `AHA_ASK_TIMEOUT` seconds and is denied. With
  neither channel available, the call is denied immediately — ask mode fails
  closed, never open.
- Approved *and* denied ask-path calls both land in the journal with an
  `approval: { channel, outcome, waitedMs, note? }` field.

### Getting pinged for approvals

Scenario: you walk away from the terminal and don't want to miss the moment a
call is held for your approval. Enable OS notifications on the **proxy** side
(default off; the toast is fire-and-forget and never affects the decision):

PowerShell:

```powershell
$env:AHA_NOTIFY = "on"
# $env:AHA_NOTIFY_PLATFORM = "win32"   # optional — override the detected platform
aha-mcp
```

bash equivalent:

```sh
export AHA_NOTIFY="on"
# export AHA_NOTIFY_PLATFORM="linux"   # optional — override the detected platform
aha-mcp
```

Each time a call is held for a human decision — elicitation prompt or local
endpoint — the OS pops a toast like this:

```
aha-mcp: approval pending
browser_click — {"ref":"e42"}
respond in your MCP harness
```

(On the HTTP channel the last line is instead
`open http://127.0.0.1:<port>/pending`.) Grant auto-approvals, hard denials,
resolutions and expiries stay silent — pending only. On a machine without a
backend (or a headless session) you get one stderr line,
`[aha-mcp] notify: no backend for platform <p>`, and nothing else. The
platform override is handy for testing the wiring without a desktop:
`AHA_NOTIFY=on AHA_NOTIFY_PLATFORM=freebsd aha-mcp` logs exactly that marker
line when a call is held.

### Trusting a site

Scenario: the agent lives on `app.example` all day — clicking, typing, navigating —
and you'd rather not approve every single call. Grant the origin: while the browser
sits on a granted host, ask verdicts for the listed tools auto-approve. Anywhere
else, the human is still asked.

`C:/path/to/policy.json`:

```json
{
  "default": "allow",
  "ask": ["browser_click", "browser_type", "browser_navigate"],
  "grants": [
    { "host": "app.example", "allow": ["browser_click", "browser_type", "browser_navigate"] },
    { "host": "*.trusted.com", "allow": ["browser_click"] }
  ]
}
```

Environment (PowerShell):

```powershell
$env:AHA_POLICY = "C:/path/to/policy.json"
$env:AHA_JOURNAL = "C:/path/to/session.jsonl"
aha-mcp
```

bash equivalent:

```sh
export AHA_POLICY="C:/path/to/policy.json"
export AHA_JOURNAL="C:/path/to/session.jsonl"
aha-mcp
```

What you get:

- On a granted origin the call just goes through — no prompt, nothing pending —
  and the journal line carries the grant:

  ```json
  {"ts":"2026-12-28T15:12:44.091Z","tool":"browser_click","ok":true,"isError":false,"ms":182,"args":{"ref":"e42"},"approval":{"channel":"grant","outcome":"approved","waitedMs":38,"note":"origin https://app.example"}}
  ```

- Off the granted origin the normal ask flow applies (elicitation, the
  `AHA_ASK_PORT` endpoint, or fail closed), and stderr explains why the grant
  didn't fire: `[aha-mcp] grant check for browser_click: no grant matches origin
  https://elsewhere.example`.
- Hard blocks still win everywhere: a `urlHosts.block` hit is denied before any
  grant is considered, on a trusted origin or not.
- The daemon must be recent enough to have `GET /page-state`; an older daemon 404s
  and grants stay silently inactive until it's restarted.

### Masking secrets in results

Scenario: the page you're driving displays account data (a banking dashboard, an
admin panel), and you'd rather the model never see the raw numbers. Set
`AHA_REDACT=on` on the proxy side — alongside any policy/journal config:

```powershell
$env:AHA_REDACT = "on"
aha-mcp
```

bash equivalent:

```sh
export AHA_REDACT="on"
aha-mcp
```

What you get:

- The ready banner pins the state (`… ask: off, notify: off, redact: on)`).
- Every text result is masked before it reaches the model — forwarded daemon
  results, observation-tool output, and daemon error text alike:

  ```
  # before (what the daemon returns)
  - generic [ref=e18] "Card on file: 4242 4242 4242 4242"

  # after (what the model sees)
  - generic [ref=e18] "Card on file: [REDACTED:card]"
  ```

- This is view filtering, not destruction: the daemon, the journal and the page
  keep the raw values — only the proxy's outgoing text changes. Five shapes are
  masked (cards, IBANs, API keys, bearer tokens, private key blocks); a masked
  call's journal line carries a `redacted: <hits>` count. See
  [capabilities](capabilities.md#snapshot-redaction-opt-in) for the full rules
  and [limitations](limitations.md#not-yet) for the honest edges.

## 6. Watching downloads

Scenario: the agent clicks "export" somewhere and you want to know whether the
file actually landed — without pointing it at your everyday Downloads folder.
Give the daemon a dedicated folder to watch.

First, make sure the browser saves downloads there: in extension mode that's
wherever the owner's Chrome is configured to save them, and a mismatch means
silence, not an error. Then, in the daemon's terminal:

PowerShell:

```powershell
$env:AHA_DOWNLOAD_DIR = "C:/path/to/aha-downloads"
aha-daemon
```

bash equivalent:

```sh
export AHA_DOWNLOAD_DIR="C:/path/to/aha-downloads"
aha-daemon
```

The restart matters: the watcher starts at daemon boot, and whatever is already
in the folder becomes the baseline — never reported. Files that appear
afterwards show up in `aha_list_downloads` once they're finished downloading
and their size has stopped changing:

```
1 new file(s) in C:/path/to/aha-downloads since daemon start:
report.pdf — 12,345 B — 42 s ago (seen 1 m ago)
```

Notes:

- The daemon polls every ~2 s instead of using `fs.watch` — NTFS rename-on-
  complete makes watch events flaky for this use case. A download that finishes
  mid-interval is still caught on the next scan.
- Partial downloads (`.crdownload` & co.) and dotfiles are filtered out; a file
  is reported only once its size is unchanged across two consecutive scans and
  its mtime is a second old.
- Names, sizes and times only — the daemon never reads file contents.
- Without `AHA_DOWNLOAD_DIR` the call fails closed with a hint: `aha-mcp:
  download watching is not enabled on the daemon (set AHA_DOWNLOAD_DIR and
  restart it)`.

## 7. Running a morning check

Scenario: every weekday at 6:30 AM the daemon opens your dashboard, takes a
snapshot, and logs the run — no agent session required. You watch what it did
from any harness, or straight from curl.

`C:/path/to/schedule.json`:

```json
{
  "version": 1,
  "tasks": [
    {
      "id": "morning-check",
      "daily": "06:30",
      "days": ["mon", "tue", "wed", "thu", "fri"],
      "steps": [
        { "tool": "browser_navigate", "args": { "url": "https://app.example.com/dashboard" } },
        { "tool": "browser_snapshot" }
      ],
      "timeoutSec": 120
    }
  ]
}
```

Start the daemon with the file (PowerShell):

```powershell
$env:AHA_SCHEDULE_FILE = "C:/path/to/schedule.json"
aha-daemon
```

bash equivalent:

```sh
export AHA_SCHEDULE_FILE="C:/path/to/schedule.json"
aha-daemon
```

Notes:

- The restart matters: the scheduler starts at daemon boot. Slots that passed
  while the daemon was down get ONE immediate catch-up run each (overdue
  `every`/`daily` tasks only — a past `at` one-shot is skipped, never fired
  late).
- Scheduling granularity is ~10 s: the daemon checks the clock every ten
  seconds, which is plenty for anything this is meant for.
- Edit the file while it runs and a valid change lands within ~10 s (hot
  reload); a bad edit warns once and keeps the old schedule.
- Watch a run land, straight from the daemon:

  ```sh
  curl -s "http://127.0.0.1:7788/tasks/runs?task=morning-check"
  ```

  or from any harness, via the read-only proxy tools:

  ```
  > aha_list_tasks
  1 scheduled task on the daemon:
  morning-check — daily 06:30 (mon-fri) — next 2026-12-30T06:30:00.000Z — last ok (2 h ago)

  > aha_task_runs
  morning-check 2026-12-29T06:30:04.000Z ok (3.2s) steps: browser_navigate ok, browser_snapshot ok
  ```

- The run log also lives on disk next to the schedule file
  (`C:/path/to/schedule.runs.jsonl`) — one JSON line per run, capped at the
  last 200 beyond 500 lines.
- The trust model in one sentence: the schedule file is owner-trusted
  configuration that executes directly on the browser lane — keep it private;
  agents can look at the schedule and its history, but they can't touch
  either.
