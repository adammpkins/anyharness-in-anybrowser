// Unit tests for src/downloads.mjs — the pure scan logic behind the daemon's
// optional download-directory watcher: temp-name filtering, baseline
// exclusion, the two-scan stability rule, and newest-first sort with the 50
// entry cap. No filesystem involved: entries are plain data, nowMs is injected.

import test from 'node:test';
import assert from 'node:assert/strict';
import { isTempName, createScanState, scanDownloads } from '../src/downloads.mjs';

test('isTempName: partial-download suffixes (case-insensitive) and dotfiles', () => {
  for (const n of ['a.crdownload', 'B.PART', 'c.tmp', 'd.download', '.hidden']) {
    assert.equal(isTempName(n), true, `expected temp: ${n}`);
  }
});

test('isTempName: normal names are not temp', () => {
  for (const n of ['report.pdf', 'notes.txt', 'archive.tar.gz', 'x.part2', 'part']) {
    assert.equal(isTempName(n), false, `expected not temp: ${n}`);
  }
});

test('baseline names are never reported, even when stable across scans', () => {
  const state = createScanState(['old.pdf']);
  const t0 = 1_000_000;
  const mtime = t0 - 5000;
  let r = scanDownloads([{ name: 'old.pdf', size: 10, mtimeMs: mtime }], state, t0);
  assert.deepEqual(r.files, []);
  r = scanDownloads([{ name: 'old.pdf', size: 10, mtimeMs: mtime }], state, t0 + 2000);
  assert.deepEqual(r.files, [], 'baseline file must stay silent');
});

test('first-ever sighting is never reported on the scan that sees it', () => {
  const state = createScanState([]);
  const t0 = 1_000_000;
  const r = scanDownloads([{ name: 'new.pdf', size: 100, mtimeMs: t0 - 5000 }], state, t0);
  assert.deepEqual(r.files, []);
});

test('stable file is reported on the second scan, with ISO mtime and ages', () => {
  const state = createScanState([]);
  const t0 = 1_000_000;
  const mtime = t0 - 5000;
  scanDownloads([{ name: 'new.pdf', size: 100, mtimeMs: mtime }], state, t0);
  const r = scanDownloads([{ name: 'new.pdf', size: 100, mtimeMs: mtime }], state, t0 + 2000);
  assert.equal(r.files.length, 1);
  assert.deepEqual(r.files[0], {
    name: 'new.pdf',
    size: 100,
    mtime: new Date(mtime).toISOString(),
    ageMs: t0 + 2000 - mtime,
    firstSeenMs: t0,
  });
});

test('growing file is not reported until its size stops changing', () => {
  const state = createScanState([]);
  const t0 = 1_000_000;
  const mtime = t0 - 5000;
  scanDownloads([{ name: 'big.bin', size: 100, mtimeMs: mtime }], state, t0);
  let r = scanDownloads([{ name: 'big.bin', size: 250, mtimeMs: mtime }], state, t0 + 2000);
  assert.deepEqual(r.files, [], 'size changed between scans: not stable yet');
  r = scanDownloads([{ name: 'big.bin', size: 250, mtimeMs: mtime }], state, t0 + 4000);
  assert.equal(r.files.length, 1);
  assert.equal(r.files[0].size, 250);
});

test('a file whose mtime refreshed within the last second is not reported yet', () => {
  const state = createScanState([]);
  const t0 = 1_000_000;
  scanDownloads([{ name: 'f.txt', size: 10, mtimeMs: t0 - 5000 }], state, t0);
  // mtime refreshed 400 ms BEFORE this scan: younger than the 1 s stability
  // window (measured against the scan time), so still not stable.
  const r = scanDownloads([{ name: 'f.txt', size: 10, mtimeMs: t0 + 2000 - 400 }], state, t0 + 2000);
  assert.deepEqual(r.files, [], 'mtime younger than 1 s: not stable yet');
});

test('partial-download names are never reported, even when stable across scans', () => {
  const state = createScanState([]);
  const t0 = 1_000_000;
  const mtime = t0 - 5000;
  scanDownloads([{ name: 'x.pdf.crdownload', size: 10, mtimeMs: mtime }], state, t0);
  const r = scanDownloads([{ name: 'x.pdf.crdownload', size: 10, mtimeMs: mtime }], state, t0 + 2000);
  assert.deepEqual(r.files, []);
});

test('files are sorted newest mtime first and capped at 50', () => {
  const state = createScanState([]);
  const t0 = 1_000_000;
  const entries = [];
  for (let i = 0; i < 60; i++) {
    entries.push({ name: `f${i}.pdf`, size: i + 1, mtimeMs: t0 - 5000 - i * 1000 });
  }
  scanDownloads(entries, state, t0);
  const r = scanDownloads(entries, state, t0 + 2000);
  assert.equal(r.files.length, 50);
  assert.equal(r.files[0].name, 'f0.pdf', 'newest mtime first');
  assert.equal(r.files[49].name, 'f49.pdf', 'oldest of the kept 50');
  for (let i = 1; i < r.files.length; i++) {
    assert.ok(
      new Date(r.files[i - 1].mtime) > new Date(r.files[i].mtime),
      `files[${i}] out of order`,
    );
  }
});

test('empty entries give empty files (and state keeps working afterwards)', () => {
  const state = createScanState([]);
  const t0 = 1_000_000;
  assert.deepEqual(scanDownloads([], state, t0).files, []);
  scanDownloads([{ name: 'a.txt', size: 5, mtimeMs: t0 - 5000 }], state, t0);
  const r = scanDownloads([{ name: 'a.txt', size: 5, mtimeMs: t0 - 5000 }], state, t0 + 2000);
  assert.equal(r.files.length, 1);
});

test('malformed entries are skipped without breaking the scan', () => {
  const state = createScanState([]);
  const t0 = 1_000_000;
  const r = scanDownloads([null, {}, { name: 'ok.txt', size: 1, mtimeMs: t0 - 5000 }, 'junk'], state, t0);
  assert.deepEqual(r.files, []);
});
