// Unit tests for src/mcp/notify.mjs — pure command building plus the
// fire-and-forget notifier with an INJECTED fake spawn. Nothing here spawns a
// real process, touches the filesystem, or waits on a timer: the win32/darwin
// argv shapes are pinned as exact strings so a backend regression fails loudly
// on any machine (the integration side uses AHA_NOTIFY_PLATFORM=freebsd for
// the same reason — see test/ask-proxy.test.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCommand, createNotifier } from '../src/mcp/notify.mjs';

// --- buildCommand: exact argv per backend -----------------------------------

test('buildCommand(linux): notify-send argv array, no shell', () => {
  assert.deepEqual(buildCommand('linux', 'Title', 'Body'), {
    cmd: 'notify-send',
    args: ['Title', 'Body'],
  });
});

test('buildCommand(darwin): osascript -e with AppleScript escaping (backslash then quote)', () => {
  const built = buildCommand('darwin', "It's", 'say "hi" \\ bye');
  assert.equal(built.cmd, 'osascript');
  assert.deepEqual(built.args, [
    '-e',
    'display notification "say \\"hi\\" \\\\ bye" with title "It\'s"',
  ]);
});

test('buildCommand(win32): powershell.exe argv; embedded single quotes doubled', () => {
  const built = buildCommand('win32', 'Approval', "it's a click");
  assert.equal(built.cmd, 'powershell.exe');
  assert.deepEqual(built.args.slice(0, 5), [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle',
    'Hidden',
    '-Command',
  ]);
  // Pin the whole script shape: one -Command string, '; '-joined statements.
  assert.equal(
    built.args[5],
    "Add-Type -AssemblyName System.Windows.Forms; $n = New-Object System.Windows.Forms.NotifyIcon; " +
      "$n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; " +
      "$n.ShowBalloonTip(5000, 'Approval', 'it''s a click', 'Info'); " +
      'Start-Sleep -Milliseconds 5500; $n.Dispose()',
  );
});

test('buildCommand: unsupported platforms return null (no backend)', () => {
  assert.equal(buildCommand('freebsd', 't', 'b'), null);
  assert.equal(buildCommand('aix', 't', 'b'), null);
  assert.equal(buildCommand(undefined, 't', 'b'), null);
});

// --- buildCommand: clipping ---------------------------------------------------

test('clipping: 200-char body is cut with a single ellipsis; short strings pass through', () => {
  const longBody = 'x'.repeat(200);
  const built = buildCommand('linux', 't', longBody);
  assert.ok(built.args[1].length <= 161, `clipped body too long: ${built.args[1].length}`);
  assert.equal(built.args[1], 'x'.repeat(159) + '…');
  assert.ok(built.args[1].endsWith('…'));
  // Short content is verbatim — no ellipsis, no truncation.
  assert.deepEqual(buildCommand('linux', 'short', 'body').args, ['short', 'body']);
});

test('clipping: title cap is 64 chars', () => {
  const built = buildCommand('linux', 'y'.repeat(200), 'b');
  assert.ok(built.args[0].length <= 64, `clipped title too long: ${built.args[0].length}`);
  assert.equal(built.args[0], 'y'.repeat(63) + '…');
  assert.ok(built.args[0].endsWith('…'));
});

test('clipping applies before the command is built (win32 carries the clipped body)', () => {
  const built = buildCommand('win32', 't', 'z'.repeat(200));
  assert.match(built.args[5], /'z{159}…'/);
  assert.doesNotMatch(built.args[5], /z{160}/);
});

// --- createNotifier: injected fake spawn ---------------------------------------

/** Fake spawn: records every call; optionally fires 'error' with `failWith`. */
function fakeSpawn({ failWith = null } = {}) {
  const calls = [];
  let unrefs = 0;
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return {
      on(ev, handler) {
        if (ev === 'error' && failWith) handler(failWith);
        return this;
      },
      unref() {
        unrefs += 1;
        return this;
      },
    };
  };
  return { fn, calls, unrefs: () => unrefs };
}

test('notifier enabled + linux: spawns once with exact cmd/args, detached, stdio ignore, unref', () => {
  const f = fakeSpawn();
  const logs = [];
  const n = createNotifier({ enabled: true, platform: 'linux', spawn: f.fn, log: (l) => logs.push(l) });
  n.notify('Title', 'Body');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0], {
    cmd: 'notify-send',
    args: ['Title', 'Body'],
    opts: { detached: true, stdio: 'ignore' },
  });
  assert.equal(f.unrefs(), 1, 'child must be unref so the proxy can exit while a toast is up');
  assert.deepEqual(logs, []);
});

test('notifier disabled: no spawn, no log (default createNotifier() is disabled)', () => {
  const f = fakeSpawn();
  const logs = [];
  const n = createNotifier({ enabled: false, platform: 'linux', spawn: f.fn, log: (l) => logs.push(l) });
  n.notify('Title', 'Body');
  assert.equal(f.calls.length, 0);
  assert.deepEqual(logs, []);
  // Defaults: enabled=false, so even the bare constructor is inert.
  createNotifier().notify('Title', 'Body');
  assert.equal(f.calls.length, 0);
});

test('notifier enabled + no backend: spawn never called; warning logged ONCE per instance', () => {
  const f = fakeSpawn();
  const logs = [];
  const n = createNotifier({ enabled: true, platform: 'freebsd', spawn: f.fn, log: (l) => logs.push(l) });
  n.notify('Title', 'Body');
  n.notify('Title', 'Body'); // second call must stay silent
  assert.equal(f.calls.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /\[aha-mcp\] notify: no backend for platform freebsd/);
});

test('notifier: spawn error logs failed-to-start ONCE with the error code', () => {
  const err = Object.assign(new Error('boom'), { code: 'ENOENT' });
  const f = fakeSpawn({ failWith: err });
  const logs = [];
  const n = createNotifier({ enabled: true, platform: 'linux', spawn: f.fn, log: (l) => logs.push(l) });
  n.notify('Title', 'Body');
  n.notify('Title', 'Body'); // second call must stay silent
  assert.equal(f.calls.length, 2, 'both notifies attempted the spawn');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /\[aha-mcp\] notify: notify-send failed to start \(ENOENT\)/);
});

test('notify() never throws in any scenario', () => {
  const good = fakeSpawn();
  const failing = fakeSpawn({ failWith: Object.assign(new Error('boom'), { code: 'ENOENT' }) });
  const nEnabled = createNotifier({ enabled: true, platform: 'linux', spawn: good.fn });
  const nDisabled = createNotifier({ enabled: false, platform: 'linux', spawn: good.fn });
  const nNoBackend = createNotifier({ enabled: true, platform: 'freebsd', spawn: good.fn });
  const nFailing = createNotifier({ enabled: true, platform: 'linux', spawn: failing.fn });
  for (const n of [nEnabled, nDisabled, nNoBackend, nFailing]) {
    assert.doesNotThrow(() => n.notify('Title', 'Body'));
    assert.doesNotThrow(() => n.notify('', ''));
  }
});
