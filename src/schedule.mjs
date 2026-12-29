// schedule.mjs — pure schedule-file parsing + scheduling math for aha-daemon.
//
// No fs, no timers, no SDK: everything here is plain functions over plain
// data, so the whole module is unit-testable with an injected clock. The
// daemon (src/daemon.mjs) owns the file IO, the ~10 s tick interval and the
// run log; this module owns the rules.
//
//   parseScheduleFile(text)                  -> { version: 1, tasks: [...] } | throws
//   startupState(task, loadMs)               -> { nextFireMs: number|null, catchUp: boolean }
//   nextFireAfterRun(task, ranAtMs, nowMs?)  -> number|null
//   describeSchedule(task)                   -> "at …" | "every Ns" | "daily HH:MM (…)"
//   createSchedulerCore({ tasks, exec, now, log }) -> { tick, state, reload, close }
//
// Trust tier: the schedule file is OWNER-TRUSTED configuration (same tier as
// the daemon's launch environment). Scheduled steps execute directly on the
// browser lane; the policy/ask/grants layer gates agent traffic only.
//
// Schedule times are MACHINE-LOCAL wall-clock (JS Date). There is deliberately
// no timezone field: "06:30" means 06:30 wherever the daemon runs, and DST is
// handled by the runtime, which is exactly what "06:30 local" should mean.
// No cron: exactly three forms — `at` (one-shot), `every` (interval seconds),
// `daily` (HH:MM with an optional weekday filter).

const AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
const DAILY_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const TASK_KEYS = new Set(['id', 'steps', 'at', 'every', 'daily', 'days', 'enabled', 'timeoutSec']);
const STEP_KEYS = new Set(['tool', 'args']);
// Canonical mon->sun order (also the order parsed `days` arrays are normalized to).
const DAY_NAMES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
// Indexed by Date#getDay() (0 = Sunday).
const GETDAY_TO_NAME = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function fail(msg) {
  throw new Error(msg);
}

/**
 * Parse and strictly validate a schedule file. Returns
 * `{ version: 1, tasks: Task[] }` where each task carries its effective
 * defaults filled in (`enabled`, `timeoutSec`, per-step `args`) so downstream
 * code never re-defaults. Throws Error naming the offending key/task.
 */
export function parseScheduleFile(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    fail(`schedule file is not valid JSON: ${e.message}`);
  }
  if (!isPlainObject(doc)) fail('schedule file must be a JSON object');
  for (const key of Object.keys(doc)) {
    if (key !== 'version' && key !== 'tasks') {
      fail(`unknown top-level key "${key}" (allowed: version, tasks)`);
    }
  }
  if (doc.version !== 1) {
    fail(`unsupported version ${JSON.stringify(doc.version)} (expected 1)`);
  }
  if (!Array.isArray(doc.tasks)) fail('missing "tasks" (expected an array of task objects)');
  const seenIds = new Set();
  const tasks = doc.tasks.map((raw, i) => parseTask(raw, i, seenIds));
  return { version: 1, tasks };
}

function parseTask(raw, index, seenIds) {
  const where = `task[${index}]`;
  if (!isPlainObject(raw)) fail(`${where} must be an object`);
  for (const key of Object.keys(raw)) {
    if (!TASK_KEYS.has(key)) {
      fail(`${where} has unknown key "${key}" (allowed: ${[...TASK_KEYS].join(', ')})`);
    }
  }
  if (typeof raw.id !== 'string' || raw.id === '' || raw.id.length > 64) {
    fail(`${where}.id must be a non-empty string of at most 64 characters`);
  }
  if (seenIds.has(raw.id)) fail(`duplicate task id "${raw.id}"`);
  seenIds.add(raw.id);

  // Exactly one schedule form.
  const forms = ['at', 'every', 'daily'].filter((k) => k in raw);
  if (forms.length === 0) {
    fail(`${where} (${raw.id}) is missing a schedule (need exactly one of at, every, daily)`);
  }
  if (forms.length > 1) {
    fail(`${where} (${raw.id}) has conflicting schedules (${forms.join(' + ')})`);
  }

  if (!Array.isArray(raw.steps) || raw.steps.length < 1 || raw.steps.length > 10) {
    fail(`${where} (${raw.id}).steps must be an array of 1..10 steps`);
  }
  const steps = raw.steps.map((s, j) => parseStep(s, j, raw.id));

  let at = null;
  let every = null;
  let daily = null;
  if ('at' in raw) {
    // The regex guarantees the no-offset ISO form, which Date.parse reads as
    // MACHINE-LOCAL time. A bare date ("2026-12-29") would silently mean UTC
    // midnight, so it is rejected outright.
    if (typeof raw.at !== 'string' || !AT_RE.test(raw.at)) {
      fail(
        `${where} (${raw.id}).at must be a full local date-time like 2026-12-29T06:00:00 (got ${JSON.stringify(raw.at)})`,
      );
    }
    if (!Number.isFinite(Date.parse(raw.at))) {
      fail(`${where} (${raw.id}).at is not a real date-time (${JSON.stringify(raw.at)})`);
    }
    at = raw.at;
  }
  if ('every' in raw) {
    if (!Number.isInteger(raw.every) || raw.every < 10) {
      fail(
        `${where} (${raw.id}).every must be an integer number of seconds, minimum 10 (got ${JSON.stringify(raw.every)})`,
      );
    }
    every = raw.every;
  }
  if ('daily' in raw) {
    if (typeof raw.daily !== 'string' || !DAILY_RE.test(raw.daily)) {
      fail(`${where} (${raw.id}).daily must be HH:MM 24h (got ${JSON.stringify(raw.daily)})`);
    }
    daily = raw.daily;
  }

  let days = null;
  if ('days' in raw) {
    if (daily === null) fail(`${where} (${raw.id}).days is only legal with "daily"`);
    if (!Array.isArray(raw.days) || raw.days.length < 1 || raw.days.length > 7) {
      fail(`${where} (${raw.id}).days must list 1..7 weekday names`);
    }
    const seen = new Set();
    for (const d of raw.days) {
      if (typeof d !== 'string' || !DAY_NAMES.includes(d)) {
        fail(
          `${where} (${raw.id}).days has an unknown day ${JSON.stringify(d)} (use lowercase: ${DAY_NAMES.join(' ')})`,
        );
      }
      if (seen.has(d)) fail(`${where} (${raw.id}).days lists "${d}" twice`);
      seen.add(d);
    }
    // Normalize to canonical mon->sun order.
    days = [...raw.days].sort((a, b) => DAY_NAMES.indexOf(a) - DAY_NAMES.indexOf(b));
  }

  let enabled = true;
  if ('enabled' in raw) {
    if (typeof raw.enabled !== 'boolean') fail(`${where} (${raw.id}).enabled must be a boolean`);
    enabled = raw.enabled;
  }

  let timeoutSec = 120;
  if ('timeoutSec' in raw) {
    if (!Number.isInteger(raw.timeoutSec) || raw.timeoutSec < 1 || raw.timeoutSec > 3600) {
      fail(
        `${where} (${raw.id}).timeoutSec must be a positive integer of at most 3600 (got ${JSON.stringify(raw.timeoutSec)})`,
      );
    }
    timeoutSec = raw.timeoutSec;
  }

  return { id: raw.id, steps, at, every, daily, days, enabled, timeoutSec };
}

function parseStep(raw, index, taskId) {
  const where = `task "${taskId}" step[${index}]`;
  if (!isPlainObject(raw)) fail(`${where} must be an object`);
  for (const key of Object.keys(raw)) {
    if (!STEP_KEYS.has(key)) {
      fail(`${where} has unknown key "${key}" (allowed: tool, args)`);
    }
  }
  if (typeof raw.tool !== 'string' || raw.tool === '') {
    fail(`${where}.tool must be a non-empty string`);
  }
  let args = {};
  if ('args' in raw) {
    if (!isPlainObject(raw.args)) {
      fail(`${where}.args must be a plain object (got ${JSON.stringify(raw.args)})`);
    }
    args = raw.args;
  }
  return { tool: raw.tool, args };
}

// --- schedule math (epoch ms in/out; local wall-clock via JS Date) ----------

function localDayStart(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

// DST-safe day increment: normalizes to local midnight of the target day.
function addLocalDays(anchorMs, n) {
  const d = new Date(anchorMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime();
}

function occurrenceOnDay(dayStartMs, hh, mm) {
  const d = new Date(dayStartMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), hh, mm).getTime();
}

function dayMatches(days, dayStartMs) {
  if (!days || days.length === 0) return true;
  return days.includes(GETDAY_TO_NAME[new Date(dayStartMs).getDay()]);
}

function splitHHMM(s) {
  const [hh, mm] = s.split(':').map(Number);
  return { hh, mm };
}

/**
 * State for a task at daemon start (or reload): when it first fires, and
 * whether that first fire is a catch-up run.
 *   at    — future one-shot fires at its moment; a PAST one-shot is skipped
 *           entirely (it was tied to a specific moment, never fired late).
 *   every — the slot that passed during downtime counts as missed: one
 *           immediate catch-up run, then the interval continues from there.
 *   daily — today's local HH:MM (respecting `days`); if already passed, one
 *           immediate catch-up run, else the next matching occurrence.
 */
export function startupState(task, loadMs) {
  if (task.at !== null) {
    const t = Date.parse(task.at);
    if (t > loadMs) return { nextFireMs: t, catchUp: false };
    return { nextFireMs: null, catchUp: false };
  }
  if (task.every !== null) {
    return { nextFireMs: loadMs, catchUp: true };
  }
  // daily
  const { hh, mm } = splitHHMM(task.daily);
  const anchor = localDayStart(loadMs);
  let candidate = null;
  for (let i = 0; i < 8; i++) {
    const ds = addLocalDays(anchor, i);
    if (!dayMatches(task.days, ds)) continue;
    candidate = occurrenceOnDay(ds, hh, mm);
    break;
  }
  if (candidate !== null && candidate <= loadMs) return { nextFireMs: loadMs, catchUp: true };
  return { nextFireMs: candidate, catchUp: false };
}

/**
 * When the task fires next after a run that finished at `ranAtMs`.
 *   at    -> null (done, never fires again)
 *   every -> ranAtMs + interval, fast-forwarded by whole intervals while the
 *            result is still in the past relative to `nowMs` (defaults to
 *            Date.now(); pass it explicitly to keep this pure).
 *   daily -> next matching local HH:MM strictly after ranAtMs (scans at most
 *            8 days ahead, which always suffices).
 */
export function nextFireAfterRun(task, ranAtMs, nowMs) {
  if (task.at !== null) return null;
  if (task.every !== null) {
    const interval = task.every * 1000;
    let next = ranAtMs + interval;
    const now = nowMs ?? Date.now();
    while (next <= now) next += interval;
    return next;
  }
  const { hh, mm } = splitHHMM(task.daily);
  const anchor = localDayStart(ranAtMs);
  for (let i = 0; i < 8; i++) {
    const ds = addLocalDays(anchor, i);
    if (!dayMatches(task.days, ds)) continue;
    const occ = occurrenceOnDay(ds, hh, mm);
    if (occ > ranAtMs) return occ;
  }
  return null; // unreachable: some day always matches within 7
}

/**
 * Human-readable schedule, single source of truth for the daemon's /tasks
 * response and the proxy tools' formatting:
 *   "at 2026-12-29T06:00:00" | "every 3600s" | "daily 06:30" | "daily 06:30 (mon-fri)"
 * (`days` listed in canonical mon->sun order; omitted when there is no filter.)
 */
export function describeSchedule(task) {
  if (task.at !== null) return `at ${task.at}`;
  if (task.every !== null) return `every ${task.every}s`;
  return task.days && task.days.length > 0
    ? `daily ${task.daily} (${task.days.join('-')})`
    : `daily ${task.daily}`;
}

/**
 * The testable heart of the scheduler. Owns no timers and touches no fs —
 * the daemon injects the clock (`now`) and the executor (`exec`, which wires
 * a task's steps through the serialized browser-lane queue) and drives
 * `tick()` from its ~10 s interval.
 *
 * Per-task state: { nextFireMs, catchUpPending, lastRun: {ts,status}|null,
 * done }, initialized via startupState(task, now()).
 *
 * tick(): if a run is in flight, return (due tasks stay due and are retried
 * on the next tick). Otherwise fire the FIRST enabled due task (file order):
 * trigger is 'catchup' for the initial overdue run, else 'schedule'. exec's
 * result { status, durationMs } becomes lastRun; an exec throw records
 * status 'error'; either way the next fire is recomputed so a broken task
 * cannot wedge the scheduler.
 *
 * reload(newTasks): rebuild state from scratch via startupState for the new
 * set, preserving lastRun for ids that survive.
 * state(): snapshot array for /tasks. close(): no-op hook (symmetry only).
 */
export function createSchedulerCore({ tasks, exec, now, log }) {
  const _log = log ?? (() => {});
  let states = new Map(); // id -> state, insertion order = file order
  let running = false;

  function initState(task, loadMs) {
    const { nextFireMs, catchUp } = startupState(task, loadMs);
    return { task, nextFireMs, catchUpPending: catchUp, lastRun: null, done: nextFireMs === null };
  }

  for (const task of tasks) states.set(task.id, initState(task, now()));

  async function tick() {
    if (running) return;
    const t = now();
    let due = null;
    for (const st of states.values()) {
      if (st.task.enabled && !st.done && st.nextFireMs !== null && st.nextFireMs <= t) {
        due = st;
        break;
      }
    }
    if (!due) return;
    running = true;
    try {
      const trigger = due.catchUpPending ? 'catchup' : 'schedule';
      due.catchUpPending = false;
      const startedAt = now();
      let result;
      try {
        result = await exec(due.task, trigger);
      } catch (e) {
        result = { status: 'error', durationMs: now() - startedAt, error: e.message };
      }
      const finishedAt = now();
      const status = result?.status ?? 'error';
      const durationMs = Number.isFinite(result?.durationMs) ? result.durationMs : finishedAt - startedAt;
      // A concurrent reload may have dropped this task; update only if it survived.
      const cur = states.get(due.task.id);
      if (cur) {
        cur.lastRun = { ts: new Date(finishedAt).toISOString(), status };
        cur.nextFireMs = nextFireAfterRun(cur.task, finishedAt, finishedAt);
        cur.done = cur.nextFireMs === null;
      }
      _log(`task ${due.task.id} ${trigger}: ${status} (${durationMs}ms)`);
    } finally {
      running = false;
    }
  }

  function state() {
    return [...states.values()].map((st) => ({
      id: st.task.id,
      schedule: describeSchedule(st.task),
      enabled: st.task.enabled,
      nextFire: st.nextFireMs === null ? null : new Date(st.nextFireMs).toISOString(),
      lastRun: st.lastRun,
    }));
  }

  function reload(newTasks) {
    const prev = states;
    states = new Map();
    const loadMs = now();
    for (const task of newTasks) {
      const st = initState(task, loadMs);
      const old = prev.get(task.id);
      if (old) st.lastRun = old.lastRun;
      states.set(task.id, st);
    }
  }

  function close() {
    // No-op: the core owns no timers; the daemon's interval is external.
  }

  return { tick, state, reload, close };
}
