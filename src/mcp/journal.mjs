// journal — append-only JSONL session journal for aha-mcp tool calls.
//
// One line per tools/call (allowed or denied), written synchronously with
// fs.appendFileSync: at this volume (a few lines per agent turn) the
// simplicity beats buffering, and a failed write must never break the call
// path — errors go to stderr and the call continues.
//
// Arguments are stored SANITIZED (see sanitizeArgs): long strings are cut,
// image parts are reduced to { type, mimeType, bytes } so base64 payloads
// never land on disk, and long arrays are capped.

import fs from 'node:fs';

const LONG_STRING_LIMIT = 4000; // strings longer than this get truncated
const LONG_STRING_KEEP = 2000;  // ...down to this many chars + a marker
const ARRAY_LIMIT = 50;         // arrays longer than this get capped

export function createJournal(filePath) {
  if (filePath === null || filePath === undefined) {
    return { record() {}, close() {} };
  }
  return {
    record(entry) {
      try {
        fs.appendFileSync(filePath, JSON.stringify(entry) + '\n');
      } catch (e) {
        console.error('[aha-mcp] journal write failed: ' + e.message);
      }
    },
    close() {}, // appendFileSync holds no handle; kept for interface symmetry
  };
}

/** Deep-clone args for storage, dropping anything bulky or payload-shaped. */
export function sanitizeArgs(args) {
  return sanitizeValue(args);
}

function sanitizeValue(value) {
  if (typeof value === 'string') {
    if (value.length > LONG_STRING_LIMIT) {
      const dropped = value.length - LONG_STRING_KEEP;
      return value.slice(0, LONG_STRING_KEEP) + `…[truncated ${dropped} chars]`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > ARRAY_LIMIT) {
      const kept = value.slice(0, ARRAY_LIMIT).map(sanitizeValue);
      kept.push(`…[truncated ${value.length - ARRAY_LIMIT} more]`);
      return kept;
    }
    return value.map(sanitizeValue);
  }
  if (value !== null && typeof value === 'object') {
    if (value.type === 'image' && typeof value.data === 'string') {
      // Image part: store the shape, never the payload.
      return { type: 'image', mimeType: value.mimeType, bytes: value.data.length };
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = sanitizeValue(item);
    return out;
  }
  return value;
}
