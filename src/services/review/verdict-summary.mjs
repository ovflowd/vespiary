const summary =
  /^(?:release[ -])?(blockers?|minors?)(?:\s+(?:count|summary|findings?))?\s*[:=-]?\s*(?:(\d+|none|\((?:\d+|none)\)))?[.:]?$/i;
const total = /^(\d+)\s+(?:release[ -])?(blockers?|minors?)[.:]?$/i;
const declaration =
  /^(?:release[ -])?(?:blockers|blockers?\s+(?:count|summary|findings?))\s*[:=-]/i;
const namedTotal = /^\w+\s+(?:release[ -])?blockers?[.:]?$/i;

/** Keep separators inside notes and collect top-level notes for each clause.
 * @param {string} body - Summary text
 * @param {string[]} pending - Annotations still to check */
function summaryParts(body, pending) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let noteStart = 0;
  const notes = [];
  let unmatchedClose = false;
  for (const match of body.matchAll(/[()]|[,;|/](?:\s*and\b)?|\band\b/gi)) {
    if (match[0] === '(') {
      if (depth === 0) {
        noteStart = match.index;
      }
      depth++;
    } else if (match[0] === ')') {
      if (depth === 0) {
        unmatchedClose = true;
        notes.push({ start: match.index, end: match.index + 1 });
      } else if (--depth === 0) {
        notes.push({ start: noteStart, end: match.index + 1 });
        const note = body.slice(noteStart + 1, match.index).trim();
        if (/blocker/i.test(note)) {
          pending.push(note);
        }
      }
    } else if (depth === 0) {
      parts.push(withoutNotes(body, start, match.index, notes));
      notes.length = 0;
      start = match.index + match[0].length;
    }
  }
  if (depth > 0) {
    notes.push({ start: noteStart, end: body.length });
  }
  parts.push(withoutNotes(body, start, body.length, notes));
  return { parts, invalidNote: depth > 0 || unmatchedClose };
}

/** Strip trailing annotations to expose the summary. A parenthetical after
 * a bare blocker label must supply a valid count.
 * @param {string} body - Summary text
 * @param {number} start - Clause start
 * @param {number} end - Clause end
 * @param {{start:number,end:number}[]} notes - Top-level parentheses */
function withoutNotes(body, start, end, notes) {
  let tail = end;
  let part = body.slice(start, tail).trim();
  for (const note of notes.toReversed()) {
    if (
      summary.test(part) ||
      total.test(part) ||
      note.start <= start ||
      !/^\s*[.:]?\s*$/.test(body.slice(note.end, tail))
    ) {
      break;
    }
    const trimmed = body.slice(start, note.start).trim();
    const heading = summary.exec(trimmed);
    if (heading && /^blocker/i.test(heading[1]) && !heading[2]) {
      return null;
    }
    tail = note.start;
    part = trimmed;
  }
  return part;
}

/**
 * Check each part of a combined summary. Never treat a malformed blocker
 * declaration as prose or let a later zero hide a contradiction.
 * @param {string} line - Undecorated report line
 * @param {number[]} counts - Blocker totals claimed in this report
 */
export function readSummary(line, counts) {
  /** @type {string[]} */
  const pending = [];
  const result = readClauses(line, counts, pending);
  for (const note of pending) {
    if (readClauses(note, counts, pending) === 'invalid') {
      return 'invalid';
    }
  }
  return result;
}

/* A standalone "Blockers:" can introduce a section of findings. */
/** @param {string} text - Label without a value
 * @param {boolean} combined - Part of an explicit or combined summary */
function missingCount(text, combined) {
  return (
    /\bcount\b|[=-][.:]?$|(?:summary|findings?)\s*:/i.test(text) ||
    (combined && text.endsWith(':'))
  );
}

/** Validate annotation counts without letting prose in a note change the section.
 * @param {string} line - Report line or annotation
 * @param {number[]} counts - Reported blocker counts
 * @param {string[]} pending - Annotations still to check */
function readClauses(line, counts, pending) {
  const body = line.replace(/^(?:review )?(?:summary|findings):\s*/i, '');
  const explicit = body !== line;
  const { parts, invalidNote } = summaryParts(body, pending);
  let complete = true;
  let hasSummary = explicit;
  const combined = explicit || parts.length > 1;
  for (const text of parts) {
    if (text === null) {
      return 'invalid';
    }
    const label = summary.exec(text.replace(total, '$2: $1'));
    if (!label) {
      if (declaration.test(text) || (explicit && namedTotal.test(text))) {
        return 'invalid';
      }
      complete = false;
      continue;
    }
    hasSummary = true;
    const [, kind, value] = label;
    if (/^blocker/i.test(kind)) {
      if (value) {
        const count = value.replaceAll(/[()]/g, '');
        counts.push(/^none$/i.test(count) ? 0 : Number(count));
      } else if (missingCount(text, combined)) {
        return 'invalid';
      }
    }
  }
  if (invalidNote && hasSummary) {
    return 'invalid';
  }
  return complete;
}
