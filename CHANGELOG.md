# Changelog

## 0.1.0 (2026-12-28)

- Initial port of the persistent `@playwright/mcp` daemon (`ahaa-daemon`) and
  batch ops runner (`ahaa-run`), generalized to any harness and any browser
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
