# Changelog

## Unreleased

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
