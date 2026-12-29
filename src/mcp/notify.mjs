// notify — opt-in OS notifications for aha-mcp pending approvals.
//
// Zero-dependency by design: instead of a notification library, we shell out
// to the platform's stock facility via node:child_process:
//   win32  -> PowerShell NotifyIcon balloon (System.Windows.Forms ships with
//             every Windows install; no modules to add)
//   darwin -> osascript "display notification"
//   linux  -> notify-send (stock on most desktops)
//   other  -> no backend: one stderr line per notifier instance, flow untouched
//
// Fire-and-forget: spawn runs detached with stdio ignored and the child is
// unref'ed, so a missing binary or a headless session can never hang, delay,
// or crash the approval flow — and the proxy may exit while a toast is still
// up. buildCommand() is pure (no child_process, no fs) so tests pin the exact
// argv without spawning anything.

import { spawn } from 'node:child_process';

const TITLE_LIMIT = 64; // toast titles are short; clip with a single ellipsis
const BODY_LIMIT = 160;

/** Clip to `limit` chars total, appending a single-char ellipsis when cut. */
function clip(text, limit) {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1) + '…';
}

/** PowerShell single-quoted literal: embedded quotes are doubled. */
function psq(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/** AppleScript double-quoted literal: backslash first, then quote. */
function as(s) {
  return `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Build the platform command for a notification. PURE — no spawning.
 * Clipping happens FIRST (title ≤ 64, body ≤ 160, `…` when truncated).
 * Returns { cmd, args } or null when the platform has no backend.
 */
export function buildCommand(platform, title, body) {
  const t = clip(String(title ?? ''), TITLE_LIMIT);
  const b = clip(String(body ?? ''), BODY_LIMIT);

  if (platform === 'win32') {
    // One -Command string, statements joined with '; '. Single-quoted
    // literals mean no $ expansion risk; embedded quotes are doubled.
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$n = New-Object System.Windows.Forms.NotifyIcon',
      '$n.Icon = [System.Drawing.SystemIcons]::Information',
      '$n.Visible = $true',
      `$n.ShowBalloonTip(5000, ${psq(t)}, ${psq(b)}, 'Info')`,
      'Start-Sleep -Milliseconds 5500', // keep the icon alive past the balloon
      '$n.Dispose()',
    ].join('; ');
    return {
      cmd: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
    };
  }

  if (platform === 'darwin') {
    return {
      cmd: 'osascript',
      args: ['-e', `display notification ${as(b)} with title ${as(t)}`],
    };
  }

  if (platform === 'linux') {
    // argv array — no shell involved, nothing to escape.
    return { cmd: 'notify-send', args: [t, b] };
  }

  return null;
}

/**
 * createNotifier({ enabled = false, platform = process.platform,
 *                  spawn = <node:child_process>.spawn, log = () => {} })
 *   -> { notify(title, body) }
 *
 * notify() never throws and never awaits. A missing backend or a failed
 * spawn logs ONCE per notifier instance (shared flag) and nothing else.
 */
export function createNotifier({
  enabled = false,
  platform = process.platform,
  spawn: spawnFn = spawn,
  log = () => {},
} = {}) {
  let warned = false;
  const warnOnce = (line) => {
    if (!warned) {
      warned = true;
      log(line);
    }
  };

  return {
    notify(title, body) {
      if (!enabled) return;
      let built;
      try {
        built = buildCommand(platform, title, body);
      } catch (e) {
        warnOnce(`[aha-mcp] notify: ${e.message}`);
        return;
      }
      if (!built) {
        warnOnce(`[aha-mcp] notify: no backend for platform ${platform}`);
        return;
      }
      try {
        const child = spawnFn(built.cmd, built.args, { detached: true, stdio: 'ignore' });
        child.on('error', (err) => {
          // ENOENT & co.: the binary isn't there (or the session can't show
          // it). One line, ever; the approval flow already moved on.
          warnOnce(`[aha-mcp] notify: ${built.cmd} failed to start (${(err && err.code) || (err && err.message) || String(err)})`);
        });
        child.unref();
      } catch (e) {
        warnOnce(`[aha-mcp] notify: ${built.cmd} failed to start (${e.message})`);
      }
    },
  };
}
