// evaluate-result — parsing playwright-mcp's wrapped browser_evaluate output.
//
// Pure functions, no daemon/browser dependencies: the daemon's /page-state
// route uses parseEvaluateResult to pull { url, title } out of the wrapped
// evaluate result, and test/evaluate-result.test.mjs pins the REAL wire
// format (live-probed 2026-12-28) so a future change to the wrapping
// convention surfaces there first.

// playwright-mcp wraps browser_evaluate output in display sections (a
// convention, not a stable contract): the value sits under "### Result",
// followed by "### Ran Playwright code". Take the lines between them; when
// the marker is absent, fall back to the first balanced top-level {...}.
export function extractEvaluateResult(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() === '### Result');
  if (start !== -1) {
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
      if (lines[i].startsWith('### ')) {
        end = i;
        break;
      }
    }
    const section = lines.slice(start + 1, end).join('\n').trim();
    if (section !== '') return section;
  }
  const open = text.indexOf('{');
  if (open === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return null;
}

/** Parse an evaluate result into { url, title }; null when unusable. */
export function parseEvaluateResult(text) {
  const candidate = extractEvaluateResult(text);
  if (candidate === null) return null;
  let obj;
  try {
    obj = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (typeof obj.url !== 'string') return null;
  return { url: obj.url, title: typeof obj.title === 'string' ? obj.title : null };
}
