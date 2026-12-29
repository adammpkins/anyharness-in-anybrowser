// Unit tests for src/schedule.mjs — pure parsing + scheduling math.
//
// Timezone independence: every assertion is on LOCAL Date components
// (getHours/getMinutes/getDay), relative bounds, or values built with the
// local Date constructor — never on absolute epochs — so the suite passes on
// any machine's TZ.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseScheduleFile,
  startupState,
  nextFireAfterRun,
  describeSchedule,
  createSchedulerCore,
} from '../src/schedule.mjs';

// Local 2026-01-15 12:00 (a Thursday) — fixed anchor; only its LOCAL
// components matter, not the epoch.
const T0 = new Date(2026, 0, 15, 12, 0, 0).getTime();

// Build a parsed-shape task object (defaults filled in, like parseScheduleFile).
const mkTask = (o = {}) => ({
  id: o.id ?? 't1',
  steps: o.steps ?? [{ tool: 'browser_snapshot', args: {} }],
  at: o.at ?? null,
  every: o.every ?? null,
  daily: o.daily ?? null,
  days: o.days ?? null,
  enabled: o.enabled ?? true,
  timeoutSec: o.timeoutSec ?? 120,
});

// ms -> no-offset ISO string read back as MACHINE-LOCAL time by Date.parse.
const isoLocal = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

const rejects = (doc, re) => {
  assert.throws(() => parseScheduleFile(JSON.stringify(doc)), re);
};

// --- parseScheduleFile: valid -------------------------------------------------

test('parse: valid file with all three schedule forms, defaults filled in', () => {
  const doc = parseScheduleFile(
    JSON.stringify({
      version: 1,
      tasks: [
        { id: 'one-shot', steps: [{ tool: 'browser_navigate', args: { url: 'https://example.com' } }], at: '2026-12-29T06:00:00' },
        { id: 'hourly', steps: [{ tool: 'browser_snapshot' }], every: 3600 },
        { id: 'weekdays', steps: [{ tool: 'browser_snapshot' }, { tool: 'browser_evaluate', args: { function: '() => 1' } }], daily: '06:30', days: ['fri', 'mon'], enabled: false, timeoutSec: 600 },
      ],
    }),
  );
  assert.equal(doc.version, 1);
  assert.equal(doc.tasks.length, 3);
  const [a, b, c] = doc.tasks;
  assert.equal(a.enabled, true);
  assert.equal(a.timeoutSec, 120);
  assert.deepEqual(a.steps[0].args, { url: 'https://example.com' });
  assert.deepEqual(b.steps[0].args, {}); // args default filled in
  assert.equal(c.enabled, false);
  assert.equal(c.timeoutSec, 600);
  assert.deepEqual(c.days, ['mon', 'fri']); // normalized to canonical order
});

test('parse: "at" without seconds is accepted; empty tasks array is legal', () => {
  const doc = parseScheduleFile(
    JSON.stringify({ version: 1, tasks: [{ id: 'soon', steps: [{ tool: 'browser_snapshot' }], at: '2026-12-29T06:00' }] }),
  );
  assert.equal(doc.tasks[0].at, '2026-12-29T06:00');
  assert.equal(parseScheduleFile(JSON.stringify({ version: 1, tasks: [] })).tasks.length, 0);
});

// --- parseScheduleFile: rejections (each message names the problem) -----------

test('parse rejects unknown top-level key', () => {
  rejects({ version: 1, tasks: [], extra: 1 }, /unknown top-level key "extra"/);
});

test('parse rejects unsupported version', () => {
  rejects({ version: 2, tasks: [] }, /unsupported version/);
});

test('parse rejects missing tasks', () => {
  rejects({ version: 1 }, /missing "tasks"/);
});

test('parse rejects duplicate task ids', () => {
  rejects(
    { version: 1, tasks: [{ id: 'dup', steps: [{ tool: 'x' }], every: 10 }, { id: 'dup', steps: [{ tool: 'x' }], every: 10 }] },
    /duplicate task id "dup"/,
  );
});

test('parse rejects empty id', () => {
  rejects({ version: 1, tasks: [{ id: '', steps: [{ tool: 'x' }], every: 10 }] }, /non-empty string/);
});

test('parse rejects zero steps', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [], every: 10 }] }, /1\.\.10 steps/);
});

test('parse rejects 11 steps', () => {
  rejects(
    { version: 1, tasks: [{ id: 'z', steps: Array.from({ length: 11 }, () => ({ tool: 'x' })), every: 10 }] },
    /1\.\.10 steps/,
  );
});

test('parse rejects a step with an extra key', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x', extra: 1 }], every: 10 }] }, /unknown key "extra"/);
});

test('parse rejects step args that is an array', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x', args: [1] }], every: 10 }] }, /args must be a plain object/);
});

test('parse rejects two schedule keys', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }], every: 10, daily: '06:30' }] }, /conflicting schedules/);
});

test('parse rejects a task with no schedule key', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }] }] }, /missing a schedule/);
});

test('parse rejects a bare date for "at" (would silently mean UTC midnight)', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }], at: '2026-12-29' }] }, /full local date-time/);
});

test('parse rejects an impossible date for "at"', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }], at: '2026-13-01T00:00:00' }] }, /not a real date-time/);
});

test('parse rejects every below the 10 s minimum', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }], every: 9 }] }, /minimum 10/);
});

test('parse rejects a fractional every', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }], every: 10.5 }] }, /integer/);
});

test('parse rejects a string every', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }], every: '60' }] }, /integer/);
});

test('parse rejects daily "24:00"', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }], daily: '24:00' }] }, /HH:MM/);
});

test('parse rejects daily "6:30" (no leading zero)', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }], daily: '6:30' }] }, /HH:MM/);
});

test('parse rejects days with a non-daily schedule', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }], every: 10, days: ['mon'] }] }, /only legal with "daily"/);
});

test('parse rejects duplicated day names', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }], daily: '06:30', days: ['mon', 'mon'] }] }, /twice/);
});

test('parse rejects an unknown day name', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }], daily: '06:30', days: ['Monday'] }] }, /unknown day/);
});

test('parse rejects timeoutSec 0 and 7200', () => {
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }], every: 10, timeoutSec: 0 }] }, /timeoutSec/);
  rejects({ version: 1, tasks: [{ id: 'z', steps: [{ tool: 'x' }], every: 10, timeoutSec: 7200 }] }, /timeoutSec/);
});

test('parse rejects invalid JSON', () => {
  assert.throws(() => parseScheduleFile('{ nope'), /not valid JSON/);
});

// --- startupState -------------------------------------------------------------

test('startupState: future "at" fires at its moment, no catch-up', () => {
  const t = T0 + 3600_000; // local 13:00
  const ss = startupState(mkTask({ at: isoLocal(t) }), T0);
  assert.equal(ss.nextFireMs, t);
  assert.equal(ss.catchUp, false);
});

test('startupState: past "at" is skipped entirely (never fired late)', () => {
  const t = T0 - 3600_000; // local 11:00
  const ss = startupState(mkTask({ at: isoLocal(t) }), T0);
  assert.equal(ss.nextFireMs, null);
  assert.equal(ss.catchUp, false);
});

test('startupState: "every" gets one immediate catch-up run', () => {
  const ss = startupState(mkTask({ every: 3600 }), T0);
  assert.equal(ss.nextFireMs, T0);
  assert.equal(ss.catchUp, true);
});

test('startupState: daily slot still ahead today -> that slot, no catch-up', () => {
  const load = new Date(2026, 0, 15, 5, 0, 0).getTime(); // local 05:00
  const ss = startupState(mkTask({ daily: '06:30' }), load);
  assert.equal(ss.catchUp, false);
  const d = new Date(ss.nextFireMs);
  assert.equal(d.getHours(), 6);
  assert.equal(d.getMinutes(), 30);
  assert.ok(ss.nextFireMs > load);
  assert.ok(ss.nextFireMs - load < 86400_000); // same day
});

test('startupState: daily slot already passed today -> immediate catch-up', () => {
  const load = new Date(2026, 0, 15, 7, 0, 0).getTime(); // local 07:00
  const ss = startupState(mkTask({ daily: '06:30' }), load);
  assert.equal(ss.catchUp, true);
  assert.equal(ss.nextFireMs, load);
});

test('startupState: days filter excluding today -> next matching day, no catch-up', () => {
  // 2026-01-15 is a Thursday; exclude it.
  const load = new Date(2026, 0, 15, 5, 0, 0).getTime();
  const task = mkTask({ daily: '06:30', days: ['mon', 'tue', 'wed', 'fri', 'sat', 'sun'] });
  const ss = startupState(task, load);
  assert.equal(ss.catchUp, false);
  const d = new Date(ss.nextFireMs);
  assert.equal(d.getDay(), 5); // Friday
  assert.equal(d.getHours(), 6);
  assert.equal(d.getMinutes(), 30);
  assert.ok(ss.nextFireMs > load);
  assert.ok(ss.nextFireMs - load < 2 * 86400_000);
});

// --- nextFireAfterRun ----------------------------------------------------------

test('nextFireAfterRun: "at" is done after its run', () => {
  assert.equal(nextFireAfterRun(mkTask({ at: isoLocal(T0) }), T0), null);
});

test('nextFireAfterRun: "every" -> ranAt + interval when not yet in the past', () => {
  assert.equal(nextFireAfterRun(mkTask({ every: 10 }), T0, T0 + 5_000), T0 + 10_000);
});

test('nextFireAfterRun: "every" fast-forwards whole intervals while <= now', () => {
  const now = T0 + 3 * 10_000 + 1;
  assert.equal(nextFireAfterRun(mkTask({ every: 10 }), T0, now), T0 + 4 * 10_000);
});

test('nextFireAfterRun: daily slot not yet passed -> same day', () => {
  const ran = new Date(2026, 0, 15, 5, 0, 0).getTime(); // local 05:00
  const nfr = nextFireAfterRun(mkTask({ daily: '06:30' }), ran);
  const d = new Date(nfr);
  assert.equal(d.getHours(), 6);
  assert.equal(d.getMinutes(), 30);
  assert.ok(nfr > ran);
  assert.ok(nfr - ran < 86400_000);
});

test('nextFireAfterRun: daily slot passed -> next matching day, strictly after', () => {
  const ran = new Date(2026, 0, 15, 7, 0, 0).getTime(); // local 07:00
  const nfr = nextFireAfterRun(mkTask({ daily: '06:30' }), ran);
  const d = new Date(nfr);
  assert.equal(d.getHours(), 6);
  assert.equal(d.getMinutes(), 30);
  assert.ok(nfr > ran);
  assert.ok(nfr - ran < 8 * 86400_000);
});

test('nextFireAfterRun: days filter lands on the next matching weekday', () => {
  // Ran Thu 07:00 local; only Saturdays fire -> Sat 2026-01-17 06:30 local.
  const ran = new Date(2026, 0, 15, 7, 0, 0).getTime();
  const nfr = nextFireAfterRun(mkTask({ daily: '06:30', days: ['sat'] }), ran);
  const d = new Date(nfr);
  assert.equal(d.getDay(), 6); // Saturday
  assert.equal(d.getHours(), 6);
  assert.equal(d.getMinutes(), 30);
  assert.ok(nfr > ran);
});

// --- describeSchedule -----------------------------------------------------------

test('describeSchedule: exact strings for all forms', () => {
  assert.equal(describeSchedule(mkTask({ at: '2026-12-29T06:00:00' })), 'at 2026-12-29T06:00:00');
  assert.equal(describeSchedule(mkTask({ every: 3600 })), 'every 3600s');
  assert.equal(describeSchedule(mkTask({ daily: '06:30' })), 'daily 06:30');
});

test('describeSchedule: days listed in canonical mon->sun order', () => {
  const parsed = parseScheduleFile(
    JSON.stringify({ version: 1, tasks: [{ id: 'x', steps: [{ tool: 't' }], daily: '06:30', days: ['fri', 'mon'] }] }),
  ).tasks[0];
  assert.equal(describeSchedule(parsed), 'daily 06:30 (mon-fri)');
});

// --- createSchedulerCore -------------------------------------------------------

// Injectable clock + recording exec, so every core test is fully deterministic.
function makeClock(startMs) {
  let t = startMs;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

function makeExec(impl) {
  const calls = [];
  const fn = async (task, trigger) => {
    calls.push({ id: task.id, trigger });
    return impl ? await impl(task, trigger, calls.length) : { status: 'ok', durationMs: 100 };
  };
  fn.calls = calls;
  return fn;
}

test('core: due "every" task fires as catchup, then on its interval', async () => {
  const clock = makeClock(T0);
  const exec = makeExec();
  const core = createSchedulerCore({ tasks: [mkTask({ every: 10 })], exec, now: clock.now, log: () => {} });
  await core.tick();
  assert.deepEqual(exec.calls, [{ id: 't1', trigger: 'catchup' }]);
  const row = core.state()[0];
  assert.equal(row.lastRun.status, 'ok');
  assert.equal(row.nextFire, new Date(T0 + 10_000).toISOString());
  clock.advance(10_000);
  await core.tick();
  assert.deepEqual(exec.calls[1], { id: 't1', trigger: 'schedule' });
});

test('core: past "at" one-shot never fires', async () => {
  const clock = makeClock(T0);
  const exec = makeExec();
  const core = createSchedulerCore({
    tasks: [mkTask({ at: isoLocal(T0 - 1000) })],
    exec,
    now: clock.now,
    log: () => {},
  });
  await core.tick();
  clock.advance(10 * 60_000);
  await core.tick();
  assert.equal(exec.calls.length, 0);
  assert.equal(core.state()[0].nextFire, null);
  assert.equal(core.state()[0].lastRun, null);
});

test('core: future "at" fires exactly at its moment, once, then stops', async () => {
  const clock = makeClock(T0);
  const exec = makeExec();
  const core = createSchedulerCore({
    tasks: [mkTask({ at: isoLocal(T0 + 5000) })],
    exec,
    now: clock.now,
    log: () => {},
  });
  await core.tick(); // not due yet
  assert.equal(exec.calls.length, 0);
  clock.advance(5000);
  await core.tick();
  assert.deepEqual(exec.calls, [{ id: 't1', trigger: 'schedule' }]);
  assert.equal(core.state()[0].nextFire, null);
  clock.advance(24 * 3600_000);
  await core.tick();
  assert.equal(exec.calls.length, 1); // done: never fires again
});

test('core: disabled task stays due but never fires', async () => {
  const clock = makeClock(T0);
  const exec = makeExec();
  const core = createSchedulerCore({
    tasks: [mkTask({ every: 10, enabled: false })],
    exec,
    now: clock.now,
    log: () => {},
  });
  await core.tick();
  clock.advance(3600_000);
  await core.tick();
  assert.equal(exec.calls.length, 0);
  const row = core.state()[0];
  assert.equal(row.enabled, false);
  assert.notEqual(row.nextFire, null); // still due; only the enabled flag gates it
});

test('core: with several due tasks, file order wins and runs serialize per tick', async () => {
  const clock = makeClock(T0);
  const exec = makeExec();
  const core = createSchedulerCore({
    tasks: [mkTask({ id: 'a', every: 10 }), mkTask({ id: 'b', every: 10 })],
    exec,
    now: clock.now,
    log: () => {},
  });
  await core.tick();
  assert.deepEqual(exec.calls.map((c) => c.id), ['a']); // one run per tick
  await core.tick();
  assert.deepEqual(exec.calls.map((c) => c.id), ['a', 'b']);
  assert.deepEqual(exec.calls.map((c) => c.trigger), ['catchup', 'catchup']);
});

test('core: an exec throw records status "error" and cannot wedge the scheduler', async () => {
  const clock = makeClock(T0);
  const exec = makeExec(async (task, trigger, n) => {
    if (n === 1) throw new Error('boom');
    return { status: 'ok', durationMs: 1 };
  });
  const core = createSchedulerCore({ tasks: [mkTask({ every: 10 })], exec, now: clock.now, log: () => {} });
  await core.tick();
  assert.equal(core.state()[0].lastRun.status, 'error');
  assert.equal(core.state()[0].nextFire, new Date(T0 + 10_000).toISOString()); // rescheduled
  clock.advance(10_000);
  await core.tick();
  assert.equal(core.state()[0].lastRun.status, 'ok');
});

test('core: a run in flight blocks concurrent ticks (serialization)', async () => {
  const clock = makeClock(T0);
  let release;
  const gate = new Promise((r) => { release = r; });
  const exec = makeExec(async () => { await gate; return { status: 'ok', durationMs: 1 }; });
  const core = createSchedulerCore({ tasks: [mkTask({ every: 10 })], exec, now: clock.now, log: () => {} });
  const p1 = core.tick(); // running=true is set synchronously before the first await
  const p2 = core.tick(); // must see the in-flight run and bail
  release();
  await p1;
  await p2;
  assert.equal(exec.calls.length, 1);
});

test('core: state() rows carry exactly the /tasks contract shape', () => {
  const clock = makeClock(T0);
  const core = createSchedulerCore({
    tasks: [
      mkTask({ id: 'recurring', every: 3600 }),
      mkTask({ id: 'done-at', at: isoLocal(T0 - 1000) }),
    ],
    exec: makeExec(),
    now: clock.now,
    log: () => {},
  });
  const rows = core.state();
  assert.deepEqual(Object.keys(rows[0]).sort(), ['enabled', 'id', 'lastRun', 'nextFire', 'schedule']);
  assert.deepEqual(rows[0], {
    id: 'recurring',
    schedule: 'every 3600s',
    enabled: true,
    nextFire: new Date(T0).toISOString(),
    lastRun: null,
  });
  assert.deepEqual(rows[1], {
    id: 'done-at',
    schedule: `at ${isoLocal(T0 - 1000)}`,
    enabled: true,
    nextFire: null,
    lastRun: null,
  });
});

test('core: reload drops removed tasks, adds new ones, preserves lastRun for survivors', async () => {
  const clock = makeClock(T0);
  const exec = makeExec();
  const a = mkTask({ id: 'a', every: 10 });
  const core = createSchedulerCore({ tasks: [a], exec, now: clock.now, log: () => {} });
  await core.tick(); // a runs once
  assert.equal(core.state()[0].lastRun.status, 'ok');
  clock.advance(60_000);
  // New file: same id "a" (longer interval), "a" gone from old set replaced, new task "c".
  core.reload([mkTask({ id: 'a', every: 3600 }), mkTask({ id: 'c', daily: '06:30' })]);
  const rows = core.state();
  assert.deepEqual(rows.map((r) => r.id), ['a', 'c']);
  assert.equal(rows[0].lastRun.status, 'ok'); // preserved across reload
  assert.equal(rows[0].nextFire, new Date(clock.now()).toISOString()); // rebuilt via startupState
  assert.equal(rows[1].lastRun, null);
});

test('core: an exec result without a status is recorded as "error"', async () => {
  const clock = makeClock(T0);
  const exec = makeExec(async () => ({}));
  const core = createSchedulerCore({ tasks: [mkTask({ every: 10 })], exec, now: clock.now, log: () => {} });
  await core.tick();
  assert.equal(core.state()[0].lastRun.status, 'error');
});

test('core: log callback receives one line per run', async () => {
  const clock = makeClock(T0);
  const lines = [];
  const exec = makeExec();
  const core = createSchedulerCore({ tasks: [mkTask({ every: 10 })], exec, now: clock.now, log: (m) => lines.push(m) });
  await core.tick();
  assert.deepEqual(lines, ['task t1 catchup: ok (100ms)']);
});
