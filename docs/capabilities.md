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
