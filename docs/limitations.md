# Limitations

Honest list, in three tiers: what's true by design, what we learned the hard way from
production use of the extension bridge, and what the trust layer does not cover yet.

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
- **No native download support in the pinned `@playwright/mcp@0.0.83`.** The installed
  dist has zero download handling — no events, no tools, no flag — which is why
  download awareness works by watching a directory instead of hooking the browser.
  Upstream is adding download handling in later releases; revisit when the pin is
  upgraded.
- **The watched download dir must match where the browser actually saves.** In
  extension mode that's wherever the owner's Chrome is configured to save downloads
  (typically the Downloads folder). Point `AHA_DOWNLOAD_DIR` at the wrong place and
  you get silence, not an error.
- **Download watching is a ~2 s poll, not an event feed.** A download that finishes
  inside one scan interval is still caught (the stability check just waits for the
  next scan), but a file renamed or deleted within the window may slip past it.
- **OS notifications need an interactive desktop session on Windows.** The balloon
  is a PowerShell `NotifyIcon`, which needs a live desktop: headless, service, or
  disconnected-RDP sessions get no toast (the stderr log line still appears).
- **Linux notifications need `notify-send` on PATH.** Bare servers usually lack
  it; the missing binary costs one stderr line and nothing else.
- **Notifications are pending-only.** There is deliberately no "approved / denied /
  expired" toast — the ping tells you someone is waiting, not what the answer was.
- **Notification content is plain local text.** It carries the same sanitized
  preview as the journal — nothing new leaves the machine, and the toast never
  affects the decision.
- **Schedule times are machine-local wall-clock.** The schedule file has no
  timezone field — `daily 06:30` means 6:30 wherever the daemon happens to be
  running. Move the daemon between time zones and the schedule moves with it.
- **Past `at` one-shots are skipped, never fired late.** A one-shot whose
  moment passed while the daemon was down is dropped at startup; it was tied
  to a specific moment, and a belated run would usually be wrong.
- **A hung scheduled step blocks the shared page queue.** `timeoutSec`
  abandons the *wait* for a run, not the underlying call — a step that hangs
  inside the browser keeps occupying the serialized queue until it returns on
  its own, and agent traffic waits behind it.
- **Agents cannot create or modify scheduled tasks in v1.** The owner edits
  the schedule file (hot reload picks the change up within ~10 s); the proxy
  tools are observation-only. Deliberate boundary, not an oversight.
- **The task run log is capped.** It lives next to the schedule file
  (`<file>.runs.jsonl`) and is rewritten keeping the last 200 lines once it
  exceeds 500 — long-running daemons show recent history, not the whole past.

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

## Not yet

The trust layer (policy gating + journal in `aha-mcp`) is deliberately simple and
static. What it does **not** do — and what would have to be built for each:

- **Human approvals are whole-call, one decision at a time.** When a human is
  actually prompted, they approve or deny *that specific call* — no batch
  decisions, no remembered choices: the next identical call asks again, unless a
  per-origin grant (below) already covers it.
- **The native channel needs an elicitation-capable client.** Harnesses that don't
  advertise form-elicitation support fall back to the local HTTP endpoint (when
  `AHA_ASK_PORT` is set) or fail closed; either way there is no push notification —
  a human has to be watching the client UI or polling `GET /pending`.
- **The approval endpoint is loopback-only and unauthenticated**, like the daemon
  itself: approvals must come from the same machine. No TLS, no token, no remote
  approvers.
- **Timeouts deny.** An undecided call expires after `AHA_ASK_TIMEOUT` (default
  300 s) and is refused; there is no per-tool "auto-approve on timeout" default.
- **No DOM-level heuristics.** Nothing inspects snapshot output for card-number or
  DOB-shaped fields; guards only see what's *in the tool arguments*. A call that
  types a number into a field labeled "Card number" passes any argument-based guard
  unless the literal value matches a `blockedPattern`.
- **Grants reflect the page at check time.** The origin is fetched once, just
  before the decision; a navigation between the check and the execution isn't
  covered — the call runs wherever the page ends up by then.
- **Grants only apply to ask verdicts.** They cannot loosen a deny-list entry, a
  blocked URL host, or a blocked argument pattern — hard blocks fire before the
  grant check is even reached.
- **`/page-state` costs a round-trip.** Each ask-verdict call under a policy with
  grants pays one serialized browser round-trip for the page state (rare by
  design — ask verdicts are the exception, and the probe shares the daemon's call
  queue rather than racing it).
- **Old daemons need a restart to expose `/page-state`.** A daemon that predates
  the route answers 404, so grants stay silently inactive (calls fall through to
  the normal ask flow) until you restart it.
- **Policy is enforced by the MCP proxy only.** `aha-run` talks straight to the
  daemon's HTTP API and bypasses the policy on purpose — it's a human-driven tool,
  like curl. Anyone who can reach `127.0.0.1:7788` can drive the browser ungated.
- **The journal stores sanitized arguments verbatim.** Sanitization drops image
  payloads and trims bulk, but text args land as-is. If your arguments routinely
  contain secrets, pair the journal with `blockedPatterns` (or keep it off).
- **Redaction knows only its built-in patterns.** `AHA_REDACT` masks a fixed set
  of shapes (cards, IBANs, a handful of API-key prefixes, bearer tokens, PEM
  blocks); there is no way to add custom patterns in v1.
- **Redaction trades false positives for recall.** Any Luhn-valid random digit
  run passes the card check at roughly 10%, so a long order ID can occasionally
  be masked. The cost is bounded: masked text appears only in the model's view
  — the daemon, journal and page keep the raw value.
- **Redaction covers results only.** Tool *arguments* and the ask-flow preview
  are not masked: a secret typed into a field still travels to the browser and
  still shows in an approval prompt. Pair with `blockedPatterns` if you need a
  shape kept out of the browser entirely.
- **Card masking assumes standard formatting.** Single space or hyphen grouping
  is covered; double spaces, mixed separators, or other unusual groupings slip
  through unmasked.
- **Redaction is the proxy's outgoing view, not a scrub.** The daemon, the
  journal and the browser still hold the raw values — redaction protects the
  model's context, not your machine.
