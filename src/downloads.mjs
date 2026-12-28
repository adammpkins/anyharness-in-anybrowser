// downloads — pure scan logic for the daemon's optional download-directory
// watcher (AHA_DOWNLOAD_DIR).
//
// No node:fs, no timers: the daemon does readdir+stat and hands these
// functions plain data, so the filtering/stability rules are unit-testable
// without a filesystem. The daemon polls on a ~2 s interval (NOT fs.watch —
// NTFS/explorer rename-on-complete makes watch events flaky for this use
// case) and serves the latest result from GET /downloads; see src/daemon.mjs.

const TEMP_SUFFIXES = ['.crdownload', '.part', '.tmp', '.download'];
const STABLE_MS = 1000; // mtime must be at least this old before reporting
const MAX_FILES = 50;

/**
 * True for partial-download names — `.crdownload` (Chrome), `.part`, `.tmp`,
 * `.download` (case-insensitive) — and hidden/dotfiles, which browsers use
 * for in-progress or temp files and which we never want to report as done.
 */
export function isTempName(name) {
  const n = String(name ?? '').toLowerCase();
  if (n.startsWith('.')) return true;
  return TEMP_SUFFIXES.some((s) => n.endsWith(s));
}

/**
 * Scan state for one watched directory. baselineNames: names present when
 * watching STARTED — they are baselined and never reported ("what appeared
 * since daemon start", not a census of the folder).
 */
export function createScanState(baselineNames) {
  return {
    baseline: new Set(baselineNames ?? []),
    seen: new Map(), // name -> { size, mtimeMs, firstSeenMs }
  };
}

/**
 * One poll over the directory.
 *
 * entries — Array<{ name, size, mtimeMs }> for regular files (the caller
 *           filters directories and does the stat).
 * state   — object from createScanState (updated in place).
 * nowMs   — current time in ms (injected; keeps this deterministic).
 *
 * Returns { state, files }. A file is REPORTED only when it is non-temp,
 * post-baseline, and STABLE: its mtime is at least STABLE_MS old AND its
 * size equals the size recorded in the PREVIOUS scan for that name (a
 * first-ever sighting is never stable — it needs a second scan to confirm).
 *
 * files — reported entries as { name, size, mtime (ISO string), ageMs,
 *         firstSeenMs }, sorted newest mtime first, capped at MAX_FILES.
 */
export function scanDownloads(entries, state, nowMs) {
  const reported = [];
  for (const entry of entries ?? []) {
    const { name, size, mtimeMs } = entry ?? {};
    if (typeof name !== 'string' || name === '') continue;
    if (typeof size !== 'number' || typeof mtimeMs !== 'number') continue;
    if (state.baseline.has(name) || isTempName(name)) continue;
    const prev = state.seen.get(name);
    if (!prev) {
      state.seen.set(name, { size, mtimeMs, firstSeenMs: nowMs });
      continue; // first-ever sighting: never reported on the scan that sees it
    }
    const stable = nowMs - mtimeMs >= STABLE_MS && size === prev.size;
    prev.size = size;
    prev.mtimeMs = mtimeMs;
    if (stable) {
      reported.push({ name, size, mtimeMs, firstSeenMs: prev.firstSeenMs });
    }
  }
  reported.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const files = reported.slice(0, MAX_FILES).map(({ name, size, mtimeMs, firstSeenMs }) => ({
    name,
    size,
    mtime: new Date(mtimeMs).toISOString(),
    ageMs: nowMs - mtimeMs,
    firstSeenMs,
  }));
  return { state, files };
}
