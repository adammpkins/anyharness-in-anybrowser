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
or a path to a JSON policy file.

- **Per-tool allow/deny.** `default: "allow" | "deny"` sets the baseline; explicit
  `allow` and `deny` lists override it per tool (an explicit deny always wins).
  In `default: "deny"` mode, anything not on the allow list is refused.
- **`readonly` fail-safe preset.** `default: "deny"` plus an allow list of the five
  pure-observation tools: `browser_snapshot`, `browser_take_screenshot`,
  `browser_console_messages`, `browser_network_requests`, `browser_page_errors`.
  Deliberately conservative — anything not listed is denied; extend via a custom
  policy file rather than trusting a longer built-in list.
- **URL host guards.** `urlHosts.block` / `urlHosts.allow` apply to every URL found
  anywhere in the tool arguments (a recursive walk of all string values). Entries
  match a host exactly, or — with a `*.` prefix — the base host **and** any
  subdomain (`*.bank.example` blocks `bank.example` and `sub.bank.example`).
  Block is checked first; when an allow list is present, hosts not on it are denied.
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

Enforcement lives in the MCP proxy only: `aha-run` talks to the daemon directly and
deliberately bypasses the policy (it's a human-driven tool, like curl). What this
does **not** cover yet — no interactive prompting, no DOM-level heuristics, no
per-site grants keyed on the current tab's origin — is listed in
[limitations.md](limitations.md#not-yet).
