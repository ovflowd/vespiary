const summary =
  /^(?:release[ -])?(blockers?|minors?)(?:\s+(?:count|summary|findings?))?\s*[:=-]?\s*(?:(\d+|none|\((?:\d+|none)\)))?[.:]?$/i;
const total = /^(\d+)\s+(?:release[ -])?(blockers?|minors?)[.:]?$/i;
const explainedTotal =
  /^(\d+)\s+(?:release[ -])?blockers?(?:\s*[:.—–-]|\s+(?:(?:is|are)\s+)?(?:still\s+)?(?:remains?|open|outstanding|unresolved|left|pending)\b).*$/i;
const resolvedTotal =
  /^\d+\s+(?:release[ -])?blockers?\s+(?:open|outstanding|unresolved|pending)\s+in\s+R\d+\s+(?:was|were)\s+(?:fixed|resolved)\s+in\s+R\d+\.?$/i;
const blockerPath = /^blockers?\/(?:[\w.-]+\/)*[\w.-]+\.[a-z]\w*\b/i;
const extensionlessPath =
  /^blockers?\/((?:[\w.-]+\/)*)([a-z][\w-]*)(?::\d+){0,2}(?=\s*(?:[,;|)]|and\b|$))/i;

/**
 * A word after "Blockers/" can be a count or status, even with :digits.
 * Require directory context, a conventional filename or a compound name
 * in a file list.
 * @param {string} body - Summary or annotation
 * @param {number} start - Start of the current clause
 * @returns {boolean} Whether it reads as a file path
 */
function isBlockerPath(body, start) {
  const rest = body.slice(start).trimStart();
  if (blockerPath.test(rest)) {
    return true;
  }
  const match = extensionlessPath.exec(rest);
  if (!match) {
    return false;
  }
  const [path, directories, name] = match;
  return (
    !!directories ||
    /[\w.-]\/$/.test(body.slice(0, start)) ||
    /^(?:readme|dockerfile|makefile|license)$/i.test(name) ||
    (/[-_]/.test(name) &&
      /^\s*(?:[,;|]|and\b)\s*[\w.-]+\//i.test(rest.slice(path.length)))
  );
}

const explainedBlockers =
  /^0*[1-9]\d*\s+(?:release[ -])?blockers?\s*[:=.–—-]\s*\S/i;
const annotatedCount = /^0*[1-9]\d*\s+(?:release[ -])?blockers?\b/i;
const resolvedFinding =
  /^0*[1-9]\d*\s+(?:release[ -])?(?:blockers?|minors?)(?:\s+(?:from|in)\s+(?:R\d+|(?:the\s+)?(?:prior|previous|last|earlier)\s+(?:review|round)|round\s+\d+))?\s+(?:was|were|is|are|has been|have been)\s+(?:now\s+)?(?:fixed|resolved)(?:\s+before review)?(?:\s+and\s+verified)?\.?$/i;
const blockerAnnotation =
  /\b(?:severity\s*\??\s*[:=|-]\s*blocker|release[ -]blocker\s*\??\s*[:=|-]\s*yes)\b|^\[?blocker\]?(?:\s*[:.—-]|\s+|$)/i;
const declaration =
  /^(?:release[ -])?(?:blockers|blockers?\s+(?:count|summary|findings?))\s*[:=-]/i;
const namedTotal = /^\w+\s+(?:release[ -])?blockers?[.:]?$/i;

/**
 * Keep separators inside notes and collect top-level notes for each clause.
 * @param {string} body - Summary text
 * @param {string[]} pending - Annotations still to check
 * @returns {{ parts: (string | null)[], slashes: { index: number, path: boolean
 * }[], invalidNote: boolean }} The clauses, their slashes and whether a note is
 * malformed
 */
function summaryParts(body, pending) {
  const parts = [];
  const slashes = [];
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
      if (match[0].startsWith('/')) {
        slashes.push({
          index: parts.length,
          path: isBlockerPath(body, start),
        });
      }
      parts.push(withoutNotes(body, start, match.index, notes));
      notes.length = 0;
      start = match.index + match[0].length;
    }
  }
  if (depth > 0) {
    notes.push({ start: noteStart, end: body.length });
  }
  parts.push(withoutNotes(body, start, body.length, notes));
  return { parts, slashes, invalidNote: depth > 0 || unmatchedClose };
}

/**
 * Strip trailing annotations to expose the summary. A parenthetical after
 * a bare blocker label must supply a valid count.
 * @param {string} body - Summary text
 * @param {number} start - Clause start
 * @param {number} end - Clause end
 * @param {{start:number,end:number}[]} notes - Top-level parentheses
 * @returns {string | null} The text before the notes, or null for a bare
 * blocker label with one
 */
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
 * @returns {boolean | 'invalid'} Whether the line is a complete summary, or
 * `invalid`
 */
export function readSummary(line, counts) {
  /** @type {string[]} */
  const pending = [];
  const result = readClauses(line, counts, pending, false);
  for (const note of pending) {
    // Keep "and verified" with its finding. An ambiguous continuation
    // such as "and 1 remains" must fail the whole resolution check.
    const findings = note.split(
      /[,;|/](?:\s*and\b)?|\band\b(?!\s+verified\b)/i
    );
    if (
      findings.every(
        finding =>
          resolvedFinding.test(finding.trim()) ||
          resolvedTotal.test(finding.trim())
      )
    ) {
      continue;
    }
    if (readClauses(note, counts, pending, true) === 'invalid') {
      return 'invalid';
    }
  }
  return result;
}

/* A standalone "Blockers:" can introduce a section of findings. */
/**
 * Tells whether a label that lacks a number should have had one.
 *
 * @param {string} text - Label without a value
 * @param {boolean} combined - Part of an explicit or combined summary
 * @param {boolean} annotation - Inside a parenthetical note
 * @returns {boolean} Whether it counts as a missing number
 */
function missingCount(text, combined, annotation) {
  return (
    annotation ||
    /\bcount\b|[=-][.:]?$|(?:summary|findings?)\s*:/i.test(text) ||
    (combined && text.endsWith(':'))
  );
}

/**
 * A slash joining summary clauses requires a count on both sides.
 * @param {(string|null)[]} parts - Clauses without notes
 * @param {{index:number,path:boolean}[]} slashes - Slash positions and file paths
 * @returns {(RegExpExecArray | null)[] | null} The matched label of each
 * clause, or null when the counts do not add up
 */
function summaryLabels(parts, slashes) {
  const labels = parts.map(text =>
    text === null || resolvedTotal.test(text)
      ? null
      : summary.exec(
          text.replace(total, '$2: $1').replace(explainedTotal, 'Blockers: $1')
        )
  );
  for (const { index } of slashes) {
    const left = labels[index];
    const right = labels[index + 1];
    const joined = left?.[2] || right?.[2] || (left && right);
    if (joined && (!left?.[2] || !right?.[2])) {
      return null;
    }
  }
  // Check joined counts before ignoring directory names in file paths.
  for (const { index, path } of slashes) {
    if (path) {
      labels[index] = null;
    }
  }
  return labels;
}

/**
 * A clause outside the count grammar may still declare a blocker.
 * @param {string} text - Unrecognized clause
 * @param {boolean} explicit - Under a summary heading
 * @param {boolean} annotation - Inside a parenthetical note
 * @returns {boolean} Whether it declares a blocker in an unaccepted form
 */
function invalidDeclaration(text, explicit, annotation) {
  return (
    (annotation &&
      (annotatedCount.test(text) ||
        (blockerAnnotation.test(text) && !/^blockers?$/i.test(text)))) ||
    explainedBlockers.test(text) ||
    declaration.test(text) ||
    (explicit && namedTotal.test(text))
  );
}

/**
 * Validate annotation counts without letting prose in a note change the section.
 * @param {string} line - Report line or annotation
 * @param {number[]} counts - Reported blocker counts
 * @param {string[]} pending - Annotations still to check
 * @param {boolean} annotation - Inside a parenthetical note
 * @returns {boolean | 'invalid'} Whether every clause is a count, or `invalid`
 */
function readClauses(line, counts, pending, annotation) {
  const body = line.replace(/^(?:review )?(?:summary|findings):\s*/i, '');
  const explicit = body !== line;
  const { parts, slashes, invalidNote } = summaryParts(body, pending);
  let complete = true;
  let hasSummary = explicit;
  const combined = explicit || parts.length > 1;
  const labels = summaryLabels(parts, slashes);
  if (!labels) {
    return 'invalid';
  }
  for (const [index, text] of parts.entries()) {
    if (text === null) {
      return 'invalid';
    }
    const label = labels[index];
    if (!label) {
      if (invalidDeclaration(text, explicit, annotation)) {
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
      } else if (missingCount(text, combined, annotation)) {
        return 'invalid';
      }
    }
  }
  if (invalidNote && hasSummary) {
    return 'invalid';
  }
  return complete;
}
