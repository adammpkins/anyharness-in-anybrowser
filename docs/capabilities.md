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
- **`readonly` fail-safe preset.** `default: "deny"` plus an allow list of the five
  pure-observation tools: `browser_snapshot`, `browser_take_screenshot`,
  `browser_console_messages`, `browser_network_requests`, `browser_page_errors`.
  Deliberately conservative — anything not listed is denied; extend via a custom
  policy file rather than trusting a longer built-in list.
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

Enforcement lives in the MCP proxy only: `aha-run` talks to the daemon directly and
deliberately bypasses the policy (it's a human-driven tool, like curl). What this
does **not** cover yet — whole-call approvals only, elicitation-capable clients for
the native channel, loopback-only approval transport, no DOM-level heuristics, no
per-site grants keyed on the current tab's origin — is listed in
[limitations.md](limitations.md#not-yet).
