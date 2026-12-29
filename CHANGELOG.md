# Changelog

## Unreleased

- Snapshot redaction (opt-in): `aha-mcp` can mask sensitive-data shapes in
  tool results before they reach the model — `AHA_REDACT=on` (default off;
  unset means byte-identical behavior). Five built-in families, applied in
  this order: private key blocks (`[REDACTED:private-key]`), Luhn-checked
  card numbers of 13–19 digits in standard single space/hyphen grouping
  (`[REDACTED:card]`), API keys (`sk-…`, AWS `AKIA…`, GitHub `ghp_` / `gho_` /
  `github_pat_…`, Slack `xox[baprs]-…`, Google `AIza…`, GitLab `glpat-…` →
  `[REDACTED:apikey]`), uppercase IBANs of total length 15–34
  (`[REDACTED:iban]`), and bearer tokens with a token of 16+ chars
  (`Bearer [REDACTED:token]`). Uniform rule: every text result — forwarded
  daemon results, the observation tools' output, and daemon error text
  (Playwright errors quote URLs, and URLs carry tokens); network-failure
  texts and image parts pass through unmasked. This is view filtering, not
  destruction: the daemon, the journal and the page keep the raw values —
  only the proxy's outgoing text changes. A masked result's journal line
  gains an additive `redacted: <hits>` field (absent otherwise, like
  `approval`), and the ready banner grows a `redact: on|off` segment. Docs:
  new capabilities section, five honest limitations, and an examples block.

- Scheduled tasks: `aha-daemon` can run owner-authored browser actions on a
  clock — `AHA_SCHEDULE_FILE` (opt-in; off unless set, never created; a
  missing or invalid file warns and disables the feature, never crashes).
  The file is `{ "version": 1, "tasks": [ … ] }`; each task carries a unique
  `id`, 1–10 sequential `{ "tool", "args"? }` steps, and exactly one schedule
  form: `at` (full local date-time one-shot), `every` (integer seconds ≥ 10)
  or `daily` (`HH:MM`, optional `days` filter) — machine-local wall-clock, no
  cron. Steps run through the daemon's serialized call queue, stop at the
  first failing step, and carry a whole-run `timeoutSec` (default 120, max
  3600) that abandons the wait, not the call. Catch-up: one immediate run per
  overdue `every`/`daily` task at daemon start; past `at` one-shots are
  skipped, never fired late. Hot reload on file mtime change (~10 s
  granularity): a valid edit re-arms the schedule, a bad one warns once per
  distinct bad mtime and keeps the old schedule. Run log: JSONL at
  `<schedule file> + '.runs.jsonl'`, one line per run
  (`{ ts, taskId, trigger, status, durationMs, steps }`), rewritten keeping
  the last 200 lines beyond 500. New endpoints `GET /tasks` and
  `GET /tasks/runs?task=&limit=` (both `503` with a hint when the feature is
  off; unknown task id → `404`; limit default 20, max 100, newest first).
  Trust model: the schedule file is owner-trusted configuration — it executes
  directly on the browser lane, outside the agent-facing policy gate; agents
  observe but cannot mutate. `aha-mcp` adds two read-only proxy tools,
  `aha_list_tasks` and `aha_task_runs` (`task`/`limit`), both on the readonly
  allow list (six → eight), journaled with args as given; the ready banner
  now reads `proxying N daemon tools (+ aha_list_downloads, aha_list_tasks,
  aha_task_runs) from …`. New pure module `src/schedule.mjs`
  (`parseScheduleFile`, `startupState`, `nextFireAfterRun`,
  `describeSchedule`, `createSchedulerCore` — no fs, timers, or SDK).
  `scripts/mock-daemon.mjs` gains `server.tasksEnabled` / `server.tasks` /
  `server.taskRuns` knobs mirroring the contract.
- Tests: `test/schedule.test.mjs` (50 unit tests: strict parsing, schedule
  math — timezone-independent local Date components and relative bounds —
  and the scheduler core's catch-up/one-shot/disabled/serialization/reload
  semantics with injected time and exec) plus `test/tasks-proxy.test.mjs`
  (integration: tools/list visibility + exact schemas, the 503-when-disabled
  actionable hint with `POST /call` untouched, task-list and run-log
  formatting, `?task=`/`?limit=` handling, unknown-id 404, journal args as
  given, readonly preset allowance and explicit-deny blocking). Existing-test
  edits: `test/mcp-proxy.test.mjs` (tools/list count `+1` → `+3`, anchored
  banner regex → the new phrase) and `test/downloads-proxy.test.mjs`
  (tools/list count `+1` → `+3`).
- Docs: README (env row, proxy row, guardrails note), capabilities
  ("Scheduled tasks", readonly preset count six → eight), limitations
  (local wall-clock times, skipped past one-shots, hung-step queue blocking,
  no agent-side mutation in v1, capped run log), examples ("Running a
  morning check"), architecture.md endpoint table refresh (`/page-state` and
  `/downloads` from earlier phases were missing; now includes `/tasks` +
  `/tasks/runs`).

- `aha-mcp` opt-in OS notifications for pending approvals: `AHA_NOTIFY=on`
  (default off; `on|1|true` accepted) makes the proxy pop an OS toast each
  time a call is held for a human decision — right before the elicitation
  prompt goes out, or when a call lands on the local approval endpoint. Grant
  auto-approvals, hard denials, resolutions and expiries stay silent
  (pending only). Zero dependencies: it shells out to the stock platform
  notifier (Windows PowerShell `NotifyIcon` balloon, macOS `osascript`, Linux
  `notify-send`) via `node:child_process`; `AHA_NOTIFY_PLATFORM` overrides
  the detected platform (mainly for testing). Fire-and-forget: unsupported
  platforms and missing binaries cost one stderr line per process
  (`[aha-mcp] notify: no backend for platform <p>` /
  `[aha-mcp] notify: <cmd> failed to start (<code>)`) and never hang, delay,
  or crash the approval flow; the spawn runs detached + unref'ed so the proxy
  may exit while a toast is still up. The toast carries the tool name, the
  same sanitized preview as the journal, and a channel hint (clipped to
  64/160 chars). New module `src/mcp/notify.mjs` (pure `buildCommand` +
  injectable-spawn `createNotifier`); `approval.mjs` gains an optional
  `notifier` (no other behavior change); the ready banner's parenthesized
  suffix gains `, notify: on|off`.
- Tests: `test/notify.test.mjs` (unit: exact argv per backend incl.
  AppleScript/PowerShell escaping, clipping, no-backend and spawn-error
  logging once-per-instance, never-throws — all with an injected fake spawn,
  nothing real spawned) plus ask-proxy integration cases proving both hooks
  fire and the flow is unaffected, using the deterministic
  `AHA_NOTIFY_PLATFORM=freebsd` no-backend marker (deterministic on any
  machine), and pinning `notify: off` in the default-off banner assertion.
- Docs: README (env rows + observation-only guardrail note), capabilities
  ("OS notifications"), limitations (interactive-desktop requirement,
  `notify-send` on PATH, pending-only, plain-local-text content), examples
  ("Getting pinged for approvals" + updated banner sample).

- Download awareness: `aha-daemon` can watch a directory for finished
  downloads — `AHA_DOWNLOAD_DIR` (opt-in; off unless set, never created; a
  missing or invalid path warns and disables the feature). It polls every 2 s,
  takes a baseline of pre-existing files at startup (never reported), filters
  partial downloads (`.crdownload`, `.part`, `.tmp`, `.download` suffixes,
  case-insensitive, plus dotfiles), and reports a file only once it's stable
  (size unchanged across two consecutive scans, mtime ≥ 1 s old) as
  `{ name, size, mtime, ageMs, firstSeenMs }` (newest mtime first, capped at
  50). New endpoint `GET /downloads` (`200 { ok:true, dir, files }`; `503`
  with a hint when the feature is off). `aha-mcp` adds an argument-less,
  read-only tool `aha_list_downloads` — on the readonly allow list, same
  trust-layer gate and journaling as forwarded calls (`args: {}`) — that
  renders the list as `N new file(s) in <dir> since daemon start:` plus one
  line per file (`report.pdf — 12,345 B — 42 s ago (seen 1 m ago)`); the ready
  banner now reads `proxying N daemon tools (+ aha_list_downloads) from …`.
  `scripts/mock-daemon.mjs` gains `server.downloadsEnabled` /
  `server.downloads` knobs mirroring the contract.
- `src/evaluate-result.mjs`: the `/page-state` evaluate-result parser
  (`extractEvaluateResult` / `parseEvaluateResult`) moved out of `daemon.mjs`
  into a pure, unit-tested module (behavior identical); the real wire format
  is pinned as a regression fixture in `test/evaluate-result.test.mjs`.
- Docs: README (env row, proxy + guardrails notes), capabilities ("Download
  awareness", readonly preset count), limitations (pinned @playwright/mcp has
  no native download support; watched dir must match the browser's save
  location; ~2 s poll window), examples ("Watching downloads").
- `aha-mcp` per-origin grants: a policy file can carry a top-level `grants`
  array (`[{ "host": "<exact or *.wildcard>", "allow": ["tool", ...] }]`,
  entries validated strictly like the rest of the schema) that auto-approves
  ASK verdicts while the browser sits on a matching origin. Hard blocks (deny
  list, `urlHosts.block`, `blockedPatterns`) always beat grants. The check is
  async and fail-closed: it fetches the daemon's new `GET /page-state` and
  degrades to the normal ask flow on any failure (old daemon 404, no open tab
  503, unparseable result, network error). Grant approvals journal as
  `approval: { channel: "grant", outcome: "approved", waitedMs, note: "origin <origin>" }`.
- Daemon: `GET /page-state` — evaluates
  `() => ({ url: location.href, title: document.title })` through the
  serialized call queue and parses the wrapped evaluate result
  (200 `{ ok, url, origin, title }`; 503 server not alive; 502 no tab or
  unparseable result). The only daemon change in this release.
- `scripts/mock-daemon.mjs`: `server.pageState` (null = "no open tab", 503)
  and `server.supportsPageState` (false = old daemon, 404) test knobs for
  `GET /page-state`.
- Tests: `test/grant-proxy.test.mjs` (integration: grant auto-approval +
  journal channel, origin mismatch fail-closed, wildcard grants, hard block
  beats grant, old-daemon 404 and no-tab 503 degradation, `default:"ask"` +
  grant, elicitation alongside grants) plus grants unit cases in
  `test/policy.test.mjs`.
- Docs: "Per-origin grants" in capabilities (with the `/page-state` contract),
  "Trusting a site" example, grant-specific gaps in limitations, README
  Guardrails line.
- `aha-mcp` ask mode (human-in-the-loop approvals): a policy verdict can now
  hold a call for a human decision before anything reaches the daemon.
  `AHA_POLICY=interactive` (or `"default": "ask"` / an `"ask"` list in a file
  policy) marks tools that require approval; hard blocks (deny list,
  `urlHosts.block`, `blockedPatterns`) still fire before ask, so a human is
  never prompted about something the policy forbids. Channels are tried in
  order: MCP form elicitation (when the client advertises support), then the
  local approval endpoint (`AHA_ASK_PORT`: `GET /pending`,
  `POST /decide {"id":n,"decision":"approve"|"deny"}`, loopback-only, bind
  failure degrades without crashing), then fail closed. `AHA_ASK_TIMEOUT`
  (seconds, default 300) bounds the wait; expiry and missing channels deny.
  Ask-path calls — approved or not — record
  `approval: { channel, outcome, waitedMs, note? }` in the journal.
- Tests: `test/ask-proxy.test.mjs` (integration: elicitation accept/decline,
  HTTP pending/approve/deny, timeout expiry, fail-closed no-channel, journal
  approval field, invalid `AHA_ASK_*` startup failures) plus ask-mode unit
  cases in `test/policy.test.mjs`.
- Docs: "Human-in-the-loop approvals" in capabilities, "Approving calls"
  example, remaining HITL gaps in limitations, README env table + trimmed
  Guardrails section.
- Repo: `.gitattributes` (LF line endings, text auto-detection).
- `aha-mcp` trust layer: static policy gating on every `tools/call` before it
  reaches the daemon (`AHA_POLICY` = `full` (default) | `readonly` fail-safe
  preset | path to a JSON policy file with per-tool `allow`/`deny` lists,
  `urlHosts` block/allow with `*.` subdomain wildcards, and `blockedPatterns`
  regex guards over serialized arguments). Denials return `isError: true` and
  never touch the browser.
- `aha-mcp` session journal (`AHA_JOURNAL`): one sanitized JSON line per call
  (allowed or denied) — long strings truncated, arrays capped, image payloads
  reduced to `{ type, mimeType, bytes }`; write failures log to stderr and never
  break the call path.
- `aha-mcp` tool-list TTL (`AHA_TOOLS_TTL`, seconds, default 300): `tools/list`
  re-fetches the daemon's tool list once it is stale; failed refreshes keep the
  cached list.
- `scripts/mock-daemon.mjs`: the returned server now exposes a `callCount`
  property (incremented on every `POST /call`) so tests can prove denied calls
  never reach the daemon.
- Tests: `test/policy.test.mjs` (unit: policy resolution/validation, call
  decisions, TTL predicate, argument sanitization) and
  `test/policy-proxy.test.mjs` (integration: readonly + custom-policy gating,
  journal contents, invalid-policy startup failure).
- Docs: trust-layer section in capabilities, "Not yet" gaps in limitations,
  guardrails/journaling example, README env table + Guardrails section.
- `aha-mcp`: stdio MCP proxy in front of the daemon — any MCP-capable harness can
  attach. Passes the daemon's tool list through verbatim (no renaming or prefixing)
  and forwards text/image content parts intact; daemon errors surface as
  `isError: true` results. If the daemon is unreachable at startup, exits with code
  1 and stderr guidance while keeping stdout clean for the stdio transport.
- `scripts/mock-daemon.mjs`: loopback-only HTTP test double for the daemon API
  (default port 7799, ephemeral ports in tests).
- Integration tests: `test/mcp-proxy.test.mjs` drives the real `aha-mcp` over MCP
  stdio against the mock daemon — tool metadata round-trip, text/image part
  passthrough, `isError` mapping, stdout hygiene, and startup-failure behavior.
- Docs: architecture, capabilities, limitations, and worked examples.
- Bin names corrected from `ahaa-*` to `aha-*`.

## 0.1.0 (2026-12-28)

- Initial port of the persistent `@playwright/mcp` daemon (`aha-daemon`) and
  batch ops runner (`aha-run`), generalized to any harness and any browser
  (extension mode for a real logged-in browser, local mode for standalone).
- Retry fix: `retry.match` now matches against the `### Result` section only,
  not the full tool output. The full output echoes the evaluate function's
  source code, which made sentinel literals match on attempt 1 and silently
  disable the retry loop.
- Cross-platform npx resolution (`npx.cmd` on Windows, `npx` elsewhere)
  instead of a hardcoded install path.
- `/call` responses now pass image content parts through as objects
  (`{ type: "image", data, mimeType }`) instead of collapsing them to
  `"[image]"`, so downstream MCP proxies can forward them.
