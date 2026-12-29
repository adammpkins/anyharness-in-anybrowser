# Capabilities

What an agent gets when it attaches to the daemon.

## The full playwright-mcp toolset, as MCP tools

The daemon forwards the official `@playwright/mcp` (pinned `0.0.83`) tool list verbatim
— `GET /tools` returns exactly what the child's `tools/list` reports. With the default
configuration (no opt-in capability flags), that's the core automation set plus tab
management:

- **Navigation:** `browser_navigate`, `browser_navigate_back`, `browser_tabs`
- **Interaction:** `browser_click`, `browser_type`, `browser_fill_form`,
  `browser_select_option`, `browser_press_key`, `browser_hover`, `browser_drag`,
  `browser_drop`
- **Observation:** `browser_snapshot` (accessibility tree), `browser_take_screenshot`,
  `browser_find`, `browser_console_messages`, `browser_network_requests` /
  `browser_network_request`
- **Escape hatches:** `browser_evaluate` (run JS in the page),
  `browser_run_code_unsafe` (raw Playwright in the server process),
  `browser_handle_dialog`, `browser_wait_for`, `browser_resize`,
  `browser_emulate_media`, `browser_close`

Upstream also ships opt-in capability groups behind `--caps` flags (storage, network
mocking, devtools, video, PDF, test assertions); the daemon enables none of them, so
they are not in the tool list.

## Persistent single-tab reuse across sessions

The daemon keeps one MCP connection alive for its whole lifetime, and every tool call
lands on the same page. Close your agent, open a different harness, come back an hour
later — the tab is still there, on the same URL, with whatever state you left it in.
Nothing about this requires the browser to be "ours": in extension mode it's simply
your normal Chrome tab.

## Real, logged-in browser sessions

Extension mode drives the browser you already use, with the profile you already use.
SSO logins, session cookies, saved passwords, extensions — all present, because no new
context is ever created. This is the difference between "automating a browser" and
"using *your* browser".

## a11y snapshots + screenshots

`browser_snapshot` captures the accessibility tree — structured, token-cheap, and the
thing your agent actually acts on: elements carry refs that `browser_click`,
`browser_type`, and friends target. `browser_take_screenshot` is for eyes (human or
vision model): it comes back as an image content part. The upstream guidance holds:
snapshot for actions, screenshot for verification.

## `browser_evaluate` for authoritative DOM access

When the a11y tree isn't enough — attribute values, `img src`, computed state, custom
properties — `browser_evaluate` runs arbitrary JavaScript in the page and returns the
result. It's also the workhorse for things the standard tools can't reach (see
[limitations](limitations.md) for the field notes on file inputs and stubborn buttons).

## Image content parts in tool responses

The daemon maps image parts to `{ type: "image", data, mimeType }` objects instead of
collapsing them to `"[image]"`, so downstream MCP proxies can forward real pixels to
vision-capable models. `aha-mcp` does exactly this: it wraps the daemon's plain-string
text parts as MCP text content and forwards image objects unchanged. (`aha-run`, which
has no vision consumer, renders them as `[image <mimeType> ~<kb>KB]` placeholders
instead of dumping base64.)

## Download awareness

The pinned `@playwright/mcp` has no download support of any kind, so "did that
click actually save a file?" is answered the old-fashioned way: by watching a
directory. It's opt-in — the daemon watches nothing unless you tell it to:

- **Opt-in on the daemon.** Set `AHA_DOWNLOAD_DIR` to the folder the browser
  saves downloads into, then start the daemon. A missing path or a non-directory
  logs a warning and leaves the feature off — the daemon never creates the
  folder. A dedicated folder beats your everyday Downloads folder (see
  [limitations](limitations.md) for why the two must match).
- **Baseline rule.** Whatever is already in the directory when the daemon
  starts forms a baseline and is never reported. Only files that appear *after*
  startup show up.
- **Temp files and stability.** Partial downloads (`.crdownload`, `.part`,
  `.tmp`, `.download` suffixes, case-insensitive, plus dotfiles) are ignored,
  and a file is reported only once it's stable: size unchanged across two
  consecutive scans (~2 s apart) and mtime older than ~1 s. Chrome renames
  `.crdownload` → final name on completion; the stability check waits out that
  rename instead of reporting half-written files.
- **Names, sizes and times — never contents.** Each reported file carries
  `{ name, size, mtime }` plus when the watcher first saw it. Nothing ever
  reads file bytes.
- **The endpoint.** `GET /downloads` answers `200 { ok:true, dir, files:[…] }`
  while enabled (files newest-mtime-first, capped at 50) and
  `503 { ok:false, error:"download watching is not enabled (set AHA_DOWNLOAD_DIR
  on the daemon)" }` when the daemon was started without the env var.
- **The proxy tool.** `aha-mcp` exposes this as `aha_list_downloads` — an
  argument-less, read-only MCP tool appended after the daemon's own tools. It
  goes through the same trust layer as everything else (it's on the readonly
  allow list), journals with `args: {}`, and renders the list as text:

  ```
  1 new file(s) in C:/path/to/aha-downloads since daemon start:
  report.pdf — 12,345 B — 42 s ago (seen 1 m ago)
  ```

  With nothing new: `no downloads in <dir> since daemon start`. Against a
  daemon without the feature it comes back as an `isError` telling you to set
  `AHA_DOWNLOAD_DIR` and restart it.

## Scheduled tasks

The daemon can run browser actions on a clock with no agent in the loop — open
a dashboard at 6 AM, snapshot something every hour, fire a one-shot at a fixed
moment. It's opt-in; the daemon schedules nothing unless you tell it to:

- **Owner-authored, owner-trusted.** Set `AHA_SCHEDULE_FILE` on the daemon to a
  JSON file of tasks, then start it. The file is *configuration*, not input:
  whatever it contains executes directly on the shared browser lane — the same
  trust tier as the daemon's launch environment itself. Keep it private like
  credential-adjacent config: anyone who can edit it can drive your logged-in
  browser on a timer. Agents get the opposite side of the split — they can
  *observe* the schedule (`aha_list_tasks`, `aha_task_runs`) but cannot create,
  change, or trigger anything. That's a deliberate v1 boundary, not an
  oversight.
- **File format.** `{ "version": 1, "tasks": [ … ] }`. Each task carries an
  `id` (unique, ≤ 64 chars), a `steps` array (1–10 entries, each exactly
  `{ "tool", "args"? }`), and exactly ONE schedule form:
  - `"at": "2026-12-29T06:00:00"` — a one-shot at a full local date-time. The
    no-offset ISO form parses as machine-local time; a bare date like
    `2026-12-29` would silently mean UTC midnight, so it's rejected.
  - `"every": 3600` — repeat every N seconds (positive integer, minimum 10 —
    sub-10 s loops would hammer the shared page queue).
  - `"daily": "06:30"` — a daily wall-clock slot, optionally filtered with
    `"days": ["mon", "tue", …]` (lowercase, mon→sun).

  All times are machine-local wall-clock — there's no timezone field and no
  cron syntax; move the daemon between time zones and the schedule moves with
  it. Optional per-task keys: `enabled` (default `true`) and `timeoutSec`
  (positive integer, default 120, max 3600). Unknown keys, conflicting
  schedules, and malformed values are all rejected at parse time with a
  message naming the problem.
- **Multi-step semantics.** Steps run sequentially through the daemon's
  serialized call queue — the same queue agent traffic uses — and a run stops
  at the first failing step. A whole-run timeout abandons the *wait*, not the
  call: a hung step keeps occupying the shared page until it returns on its
  own.
- **Catch-up rules.** If the daemon was down when a recurring slot passed,
  each overdue `every`/`daily` task gets ONE immediate catch-up run at startup,
  then resumes its normal cadence. Past `at` one-shots are skipped entirely —
  they were tied to a specific moment, and firing late would be worse than
  never.
- **Hot reload.** The file's mtime is checked every tick (scheduling
  granularity is ~10 s — fine for everything realistic). A valid edit lands
  without a restart (`[daemon] schedule reloaded (N tasks)`); a botched edit
  warns once and keeps the old schedule running.
- **Run log.** Every run appends one JSON line to `<schedule file> +
  '.runs.jsonl'` next to the schedule file (e.g. `C:/schedules/aha.json` →
  `C:/schedules/aha.runs.jsonl`): `{ ts, taskId, trigger, status, durationMs,
  steps }` with per-step outcomes. Beyond 500 lines the log is rewritten
  keeping the last 200.
- **The endpoints.** `GET /tasks` answers `200 { ok:true, file, tasks:[…] }`
  while enabled (schedule string, enabled state, next fire, last run per
  task) and `503 { ok:false, error:"scheduled tasks are not enabled (set
  AHA_SCHEDULE_FILE on the daemon)" }` when the daemon was started without
  the env var. `GET /tasks/runs?task=<id>&limit=<n>` serves the run log
  newest-first (unknown task id → 404; limit default 20, max 100). Both are
  pure observation — they never enqueue anything.
- **The proxy tools.** `aha-mcp` exposes them as `aha_list_tasks`
  (argument-less) and `aha_task_runs` (`task`, `limit`) — both read-only, both
  on the readonly allow list, journaled with their args as given:

  ```
  2 scheduled tasks on the daemon:
  morning-check — daily 06:30 (mon-fri) — next 2026-12-30T06:30:00.000Z — last ok (2 h ago)
  hourly-snap — every 3600s — next 2026-12-30T07:15:00.000Z — last —
  ```

  and, for runs:

  ```
  morning-check 2026-12-29T06:30:04.000Z ok (3.2s) steps: browser_navigate ok, browser_snapshot ok
  ```

  Against a daemon without the feature both come back as an `isError` telling
  you to set `AHA_SCHEDULE_FILE` and restart it.

## Ops-file scripting with retry + result-matching

`aha-run` turns a JSON file into a scripted flow against the daemon. Schema:

```jsonc
[
  {
    "name": "<tool name>",            // required — any tool from GET /tools
    "arguments": { },                 // optional — tool arguments (default {})
    "retry": {                        // optional
      "max": 5,                       // attempts before giving up (default 1)
      "delayMs": 1500,                // pause between attempts (default 1500)
      "match": "SENTINEL"             // optional — must appear in the tool's
                                      //   "### Result" section for the attempt
                                      //   to count as success
    }
  }
]
```

An attempt counts as failed if the HTTP call errors, the tool reports `isError`, or
`match` (when given) is absent from the result section. Matching is deliberately scoped
to the `### Result` section only: the full output also echoes the evaluate function's
source under `### Ran Playwright code`, and a sentinel literal sitting in that source
would match on attempt 1 and silently disable the retry loop (the exact bug fixed in
0.1.0). After the final attempt the last result is printed regardless. A worked example
lives in [examples.md](examples.md#3-ops-file-scripted-flow-with-retry).

## Trust layer

`aha-mcp` enforces a static policy on every `tools/call` **before** anything is
forwarded to the daemon — a denied call never touches the browser, and the denial
comes back as an `isError` result (`aha-mcp policy: <tool> denied — <reason>`).
The policy comes from `AHA_POLICY`: `full` (default, allow everything), `readonly`,
`interactive` (hold every call for a human approval), or a path to a JSON policy file.

- **Per-tool allow/deny/ask.** `default: "allow" | "deny" | "ask"` sets the baseline;
  explicit `allow`, `deny` and `ask` lists override it per tool. Decision order:
  deny list → `urlHosts.block` → `blockedPatterns` → ask list → allow list →
  default → `urlHosts.allow` restriction. Deny always wins, and hard blocks fire
  before ask, so a human is never prompted about something the policy forbids.
- **`readonly` fail-safe preset.** `default: "deny"` plus an allow list of eight
  pure-observation tools: `browser_snapshot`, `browser_take_screenshot`,
  `browser_console_messages`, `browser_network_requests`, `browser_page_errors`,
  and the proxy-side `aha_list_downloads` (names/sizes/times only — see
  [Download awareness](#download-awareness)), `aha_list_tasks` and
  `aha_task_runs` (schedule and run-log observation — see
  [Scheduled tasks](#scheduled-tasks)). Deliberately conservative —
  anything not listed is denied; extend via a custom policy file rather than
  trusting a longer built-in list.
- **URL host guards.** `urlHosts.block` / `urlHosts.allow` apply to every URL found
  anywhere in the tool arguments (a recursive walk of all string values). Entries
  match a host exactly, or — with a `*.` prefix — the base host **and** any
  subdomain (`*.bank.example` blocks `bank.example` and `sub.bank.example`).
  Block is checked early — before ask, so a blocked host is denied without
  prompting; when an allow list is present, hosts not on it are denied for calls
  the allow list or default already permitted.
- **Argument pattern guards.** `blockedPatterns` is a list of `{ pattern, reason? }`
  where `pattern` is a JS regex source tested against the JSON-serialized arguments;
  a match denies the call with `reason` (or a generic message). Handy for keeping
  card numbers or tokens out of the browser entirely.
- **Session journal.** With `AHA_JOURNAL=<path>`, every call — allowed *or* denied —
  appends one JSON line: `{ ts, tool, ok, isError|denied|error, ms, args }`.
  Arguments are stored sanitized: long strings are cut (2000 chars + marker),
  arrays are capped at 50 elements, and image-shaped parts are reduced to
  `{ type, mimeType, bytes }` — base64 payloads never land on disk. Journal write
  failures log to stderr and never break the call path.
- **Tool-list TTL.** The proxy caches `GET /tools` at startup and re-fetches it on
  `tools/list` once it's older than `AHA_TOOLS_TTL` seconds (default 300). A failed
  refresh keeps the stale list — a transient blip never breaks `tools/list`.

### Human-in-the-loop approvals (`ask`)

A call that lands on an *ask* verdict is held — nothing reaches the daemon until a
human decides. Channels are tried in order:

1. **MCP elicitation** — if the client advertises form-elicitation support, the proxy
   sends an `elicitation/create` request with a two-field form: `decision`
   (`approve` | `deny`, required) plus an optional `note`. Accept + approve forwards
   the call; decline, cancel, or any other answer denies it. The wait is bounded by
   `AHA_ASK_TIMEOUT` (default 300 s); expiry denies.
2. **Local HTTP endpoint** — when `AHA_ASK_PORT` is set, the proxy binds
   `127.0.0.1:<port>` (loopback only): `GET /pending` lists held calls
   (`{id, tool, preview, ts}`) and `POST /decide` takes
   `{"id":n,"decision":"approve"|"deny"}`. A bind failure degrades this channel
   without crashing the proxy.
3. **Fail closed** — with neither channel available, the call is denied immediately
   (`no approval channel`) rather than forwarded.

Every ask-path call — approved or not — records `approval: { channel, outcome,
waitedMs, note? }` in the journal, and a non-approved call comes back as
`aha-mcp approval: <tool> not approved (<outcome>)`. Unapproved calls never reach
the daemon. See [examples.md](examples.md#approving-calls) for the workflow.

### Per-origin grants

Static rules answer "is this call allowed?" Grants answer "is the *browser*
somewhere we trust right now?" A policy file can carry an optional top-level
`grants` array:

```json
{
  "default": "allow",
  "ask": ["browser_click", "browser_type"],
  "grants": [
    { "host": "app.example", "allow": ["browser_click", "browser_type"] },
    { "host": "*.trusted.com", "allow": ["browser_navigate"] }
  ]
}
```

Each entry has exactly two keys: `host` — an exact host, or `*.host` for the base
host **and** any subdomain (same wildcard semantics as `urlHosts`) — and `allow`,
a non-empty list of tool names. Validation matches the rest of the schema: unknown
keys, empty hosts, and empty `allow` lists fail at startup with a message naming
the problem. Presets (`full`/`readonly`/`interactive`) carry no grants.

Decision semantics:

- **Grants satisfy ASK verdicts only.** When a call lands on *ask* and the policy
  has grants, the proxy first checks the browser's live origin; if it matches a
  grant that lists the tool, the call is auto-approved without prompting a human.
  Hard blocks (deny list, `urlHosts.block`, `blockedPatterns`) fire inside the
  static check, *before* the grant check is reached — a grant can never loosen
  something the policy forbids.
- **Checked against the LIVE page, fail-closed.** The match runs against the
  hostname the daemon reports for its active tab — not against URLs in the call
  arguments. Any failure (daemon predates `/page-state`, no open tab, unparseable
  result, network error) means "no grant info": the call falls through to the
  normal ask flow — elicitation, HTTP endpoint, or fail closed. Grants degrade
  silently; they never block a call on their own.
- **Journal records the grant.** Auto-approved calls take the normal ask-path
  journal line with `approval.channel === "grant"` and a note carrying the origin:
  `"note": "origin https://app.example"`.

Daemon side: `GET /page-state` answers where the browser is right now:

```
GET /page-state -> 200 { ok:true, url, origin, title }
                | 503 { ok:false, error:"mcp server not alive" }
                | 502 { ok:false, error:<truncated evaluate output> }
```

It evaluates `() => ({ url: location.href, title: document.title })` through the
daemon's serialized call queue (one shared page — never parallel with tool calls)
and parses the wrapped evaluate result (`title` may be null when absent). Daemons
that predate the route answer 404, which the proxy treats as "no grant info" —
grants stay inactive until the daemon is restarted.

### OS notifications (opt-in)

Waiting on a human is where agents go to die quietly, so the proxy can pop an
OS toast the moment a call is held for a decision. It's opt-in — set
`AHA_NOTIFY=on` on the **proxy** (`aha-mcp`) side; default off, like the
journal and the approval endpoint. `AHA_NOTIFY_PLATFORM` overrides the
detected platform (mainly for testing).

- **Backends.** Zero dependencies: the proxy shells out to the stock platform
  notifier — Windows: a PowerShell `NotifyIcon` balloon (System.Windows.Forms
  ships with every install); macOS: `osascript display notification`; Linux:
  `notify-send`. Any other platform has no backend: one stderr line
  (`[aha-mcp] notify: no backend for platform <p>`, once per process) and
  nothing else.
- **Exactly when a toast fires.** Each time a human decision is requested —
  i.e. when the approver actually goes to a channel: right before the
  elicitation prompt goes out, or when a call lands on the local approval
  endpoint. **Not** on grant auto-approvals (nobody is being asked), hard
  denials, resolutions, or expiries — pending only, by design.
- **What it says.** Title `aha-mcp: approval pending`, then the tool name,
  the same sanitized preview the journal stores, and a channel hint
  (`respond in your MCP harness`, or the `http://127.0.0.1:<port>/pending`
  URL on the HTTP channel). Content is clipped (title ≤ 64 chars, body ≤ 160,
  single ellipsis when cut).
- **Fire-and-forget.** The spawn runs detached with stdio ignored and the
  child unref'ed: a missing binary, a headless session, or a dead desktop
  costs at most one stderr line and never hangs, delays, or crashes the
  approval flow — and the proxy may exit while a toast is still on screen.

### Snapshot redaction (opt-in)

Policy decides what the browser may *do*; redaction decides what the model may
*see*. With `AHA_REDACT=on` on the **proxy** (`aha-mcp`) side, tool result text
is masked for sensitive-data shapes before it crosses the MCP boundary.
Default off, like the journal and the notification — unset means
byte-identical behavior.

- **Five built-in families**, applied in this order (blocks before their
  innards):
  1. **Private key blocks** — a full PEM block (`-----BEGIN … PRIVATE KEY-----`
     through its matching `END`) becomes `[REDACTED:private-key]`; a BEGIN
     without its END is left alone.
  2. **Card numbers** — 13–19 digit runs in standard single space/hyphen
     grouping, Luhn-checked: `[REDACTED:card]`. Invalid-Luhn runs, 12-digit
     runs, 20+-digit runs, and unusual groupings (e.g. double spaces) pass
     through untouched.
  3. **API keys** — `sk-…`, AWS `AKIA…`, GitHub `ghp_` / `gho_` /
     `github_pat_`, Slack `xox[baprs]-…`, Google `AIza…`, GitLab `glpat-…`:
     `[REDACTED:apikey]`.
  4. **IBANs** — uppercase, total length 15–34: `[REDACTED:iban]`.
  5. **Bearer tokens** — `Bearer <token>` with a token of 16+ chars
     (case-insensitive): `Bearer [REDACTED:token]`.
- **Uniform rule.** The mask applies to ALL text results: forwarded daemon
  results, the three observation tools' formatted output, and daemon error
  text (Playwright errors quote URLs, and URLs carry tokens). Network-failure
  texts (`cannot reach aha-daemon …`) carry no page data and are deliberately
  left unmasked. Image parts pass through untouched.
- **View filtering, not destruction.** Only the proxy's outgoing text changes:
  the daemon, the journal and the page itself keep the raw values. The point
  is protecting the *model's context* — what it can read, repeat, or steer
  into later arguments — not scrubbing your machine.
- **Journal records the hits.** When a result is masked, its journal line
  gains an additive `redacted: <hits>` field (absent otherwise, like the
  `approval` field) — so you can audit how much was hidden without re-running
  anything.
- **Idempotent by construction.** The replacement labels match no family, so
  re-running the mask on its own output changes nothing.

Enforcement lives in the MCP proxy only: `aha-run` talks to the daemon directly and
deliberately bypasses the policy (it's a human-driven tool, like curl). What this
does **not** cover yet — whole-call approvals only, elicitation-capable clients for
the native channel, loopback-only approval transport, no DOM-level heuristics, and
the narrow edges of per-origin grants (check-time snapshot, ask verdicts only) — is
listed in [limitations.md](limitations.md#not-yet).
