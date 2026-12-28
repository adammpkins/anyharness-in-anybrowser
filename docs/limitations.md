# Limitations

Honest list, in two tiers: what's true by design, and what we learned the hard way from
production use of the extension bridge.

## By design / generic

- **One daemon = one browser lane.** Tool calls share one page, so they're serialized
  (one at a time, in arrival order). The design assumes one daemon per machine; a
  second one would just fight the first over the same extension bridge. If you need
  parallel lanes, run separate daemons on separate `AHA_PORT`s in local mode — but
  that's two browsers, not two tabs in one.
- **Extension mode needs the extension.** The Playwright MCP browser extension must be
  installed in the browser you're driving, and `AHA_TOKEN` must match what it was
  configured with. No extension, no extension mode.
- **Tool-call latency bounds.** Through the extension bridge, individual tool calls cap
  around ~5 s — longer than that and you're in timeout territory. Split long waits into
  several short ones (see field notes below).
- **a11y snapshots carry no `img src`.** The snapshot tree tells you an image exists
  and its alt text; it won't tell you the URL. Use `browser_evaluate` for authoritative
  DOM data.
- **Eval results saved via `filename` arrive JSON-string-wrapped.** If you point
  `browser_evaluate` at a `filename`, the saved value comes back as a string containing
  JSON — parse once before comparing.
- **Unauthenticated HTTP API.** The daemon's API has no auth of its own; it's safe
  because it binds to `127.0.0.1` by default. Don't repoint `AHA_HOST` off loopback —
  you'd be exposing an unauthenticated "drive this browser" endpoint.
- **`aha-mcp` caches the tool list at startup.** The proxy fetches `/tools` once, when
  the harness spawns it. If you restart the daemon with a different tool set (different
  `@playwright/mcp` version or capability flags), the stale list sticks around until
  the harness respawns `aha-mcp`.

## Field notes (production use of the extension bridge)

Lessons from actually driving a real Chrome through the extension:

1. **Single tool calls cap around ~5 s.** Long synchronous work inside one call times
   out. If you need to wait for something, make the wait *between* calls (an ops-file
   retry loop, or repeated short `browser_evaluate` polls), not inside one.
2. **`browser_wait_for` time ≤ 30 s.** The tool schema itself caps `time` at 30
   seconds; the bridge's ~5 s practical ceiling is lower still. For anything longer,
   poll instead of waiting.
3. **`browser_file_upload` only answers a PENDING file chooser.** There is no proactive
   upload: if no chooser is open, there is nothing to answer. Workaround — construct a
   `File` and assign it via `DataTransfer` in `browser_evaluate`, then dispatch
   `change`:

   ```js
   () => {
     const input = document.querySelector('input[type=file]');
     const dt = new DataTransfer();
     dt.items.add(new File(['hello'], 'hello.txt', { type: 'text/plain' }));
     input.files = dt.files;
     input.dispatchEvent(new Event('change', { bubbles: true }));
   }
   ```

4. **Actionability checks can stall on perfectly visible elements near the viewport's
   bottom edge.** Observed through the extension bridge on both an `sr-only` file input
   and its label: computed styles fine, nothing covering, yet Playwright's actionability
   checks never settle. `DataTransfer` injection (note 3) bypasses the whole problem —
   it never asks Playwright to "click" anything.
5. **`beforeunload` dialogs silently block every later op in a batch.** If a page raises
   a beforeunload dialog, subsequent tool calls sit behind it without obvious error.
   Handle the dialog first (`browser_handle_dialog`), then continue.
6. **Buttons kept unstable by a re-rendering preview iframe can fail click
   actionability indefinitely.** When a live preview iframe keeps reflowing the button's
   layout, clicks never become "actionable". `form.requestSubmit()` via
   `browser_evaluate` is a reliable equivalent:

   ```js
   () => document.querySelector('form').requestSubmit()
   ```
