import { z } from 'zod';

import { RESULT_TEXT_MAX } from '../constants.mjs';

export const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const report = z.string().trim().min(1).max(RESULT_TEXT_MAX);
const verdict = /^(?:verdict:\s*)?(APPROVED|CHANGES REQUESTED)$/i;
const legacy = /^(?:\[?(blocker|minor)\]?)(?:\s*[:.—-]\s*|\s+)(?=\S)/i;
const summary =
  /^(?:release[ -])?(blockers?|minors?)(?:\s+(?:count|summary|findings?))?\s*[:=-]?\s*(?:\(?(\d+)\)?|(none))?[.:]?$/i;
const field = /\b(release[ -]blocker|severity)\s*\??\s*[:=|-]\s*/gi;
const reviewed =
  /\b(?:reviewed (?:commit|sha|head)|commit sha|head sha|commit|sha)(?:\s*[:=]\s*|\s+(?=[\da-f]{7,}\b))/gi;
const refusal = [
  /\b(?:i|we)\s+(?:can(?:not|['’]t)|won['’]t|could(?: not|n['’]t)|(?:have to |must )?(?:decline|refuse))\b/i,
  /\b(?:do not|don['’]t|did not|didn['’]t) have access\b/i,
  /\b(?:unable to|not able to|cannot) (?:perform|complete|review|verify|assist|inspect|conduct|access|provide|do|help|comply)\b/i,
  /\b(?:i|we)\s+(?:did not|didn['’]t|have not|haven['’]t|never)\s+(?:actually )?(?:inspect|read|review|check|examine|access|perform|complete)(?:ed|d)?\b/i,
  /\b(?:did not|didn['’]t|without) (?:actually )?(?:inspect|read|review)(?:ing)? (?:the |any )?(?:code|diff|files?)\b/i,
  /\b(?:review (?:refused|declined|not performed|not completed|incomplete)|no (?:code|files?|diff|review) (?:was |were )?(?:inspected|reviewed|read|performed|done|carried out|conducted|completed))\b/i,
];

/** Ignore Markdown decorations for matching, preserving original finding text.
 * @param {string} line - Raw report line */
const plain = line =>
  line
    .replaceAll(/[*_`]/g, '')
    .trim()
    .replace(/^(?:#+|[-+>])\s*/, '')
    .replace(/^\d+[.)]\s+/, '')
    .trim();

/** A comparison base and historical references are not checkout evidence.
 * @param {string} line - Undecorated report line
 * @param {string} head - Pinned commit */
function matchesHead(line, head) {
  const standalone =
    /^(?:\(|\[)?([a-f\d]{40}(?:[a-f\d]{24})?)(?:\)|\])?$/i.exec(line);
  if (standalone && standalone[1].toLowerCase() !== head) {
    return false;
  }
  for (const match of line.matchAll(reviewed)) {
    const prefix = line.slice(0, match.index);
    if (
      /\b(?:base|previous|prior|historical|original|parent|old|comparison|ancestor)\s+$/i.test(
        prefix
      )
    ) {
      continue;
    }
    const id = line
      .slice(match.index + match[0].length)
      .match(/^([\da-f]+)\b/i)?.[1];
    if (id?.toLowerCase() !== head) {
      return false;
    }
  }
  return true;
}

/** @param {string} line - Markdown table row */
const cells = line =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map(plain);

/** Require a header and matching separator before interpreting pipes as columns.
 * @param {string} line - Possible header
 * @param {string} [separator] - Following line */
function tableHeader(line, separator = '') {
  if (!line.includes('|') || !separator.includes('|')) {
    return;
  }
  const header = cells(line);
  const rules = cells(separator);
  const column = header.findIndex(cell =>
    /^(?:release blocker\??|severity)$/i.test(cell)
  );
  if (
    column >= 0 &&
    header.length === rules.length &&
    rules.every(cell => /^:?-+:?$/.test(cell))
  ) {
    return { header, column };
  }
}

/** @typedef {{text:string,level?:string,required:boolean}} Finding */

/** @param {string[]} lines - Review body
 * @param {number} start - Header position
 * @param {NonNullable<ReturnType<typeof tableHeader>>} table - Column names
 * @param {string} head - Pinned commit */
function tableRows(lines, start, { header, column }, head) {
  const commit = header.findIndex(cell =>
    /^(?:reviewed )?(?:commit|sha|head)$/i.test(cell)
  );
  const rows = [];
  for (let i = start + 2; lines[i]?.includes('|'); i++) {
    const text = lines[i];
    const row = cells(text);
    if (
      row.length !== header.length ||
      row.some(cell => !cell) ||
      (commit >= 0 && row[commit].toLowerCase() !== head)
    ) {
      return;
    }
    rows.push({ text, level: row[column].toLowerCase(), required: true });
  }
  return rows;
}

/** @param {string} line - Section or count */
function sectionLabel(line) {
  if (/^(?:release )?blockers?:?$/i.test(line)) {
    return 'blocker';
  }
  if (/^minors?:?$/i.test(line)) {
    return 'minor';
  }
}

/**
 * Keep every explicit count so a later zero cannot hide a contradiction.
 * @param {string} raw - Original line
 * @param {boolean} steps - Inside numbered reproduction steps
 * @param {number[]} counts - Blocker totals claimed in this report
 */
function boundary(raw, steps, counts) {
  const line = plain(raw);
  const count = summary.exec(line);
  if (count && /^blocker/i.test(count[1]) && (count[2] || count[3])) {
    counts.push(Number(count[2] ?? 0));
  }
  if (
    count ||
    /^(?:summary|findings|review summary|none|no (?:release )?blockers?(?: found)?)[.:]?$/i.test(
      line
    )
  ) {
    return 'section';
  }
  if (
    legacy.test(line) ||
    /^#+\s*Finding\b/i.test(raw) ||
    (!steps && /^(?:#+\s*)?\d+[.)]\s+/.test(raw))
  ) {
    return 'title';
  }
  if (
    /^(?:reviewed (?:commit|sha|head)|base (?:commit|sha)|commit sha)\b/i.test(
      line
    )
  ) {
    return 'metadata';
  }
  return 'body';
}

/** Collect complete paragraphs before interpreting their severity. Numbered
 * reproduction steps are part of the current paragraph.
 * @param {string[]} lines - Report body
 * @param {string} head - Verified checkout */
function records(lines, head) {
  /** @type {Finding[]} */
  const result = [];
  /** @type {string[]} */
  let block = [];
  /** @type {number[]} */
  const counts = [];
  let required = false;
  let steps = false;
  /** @type {string|undefined} */
  let section;
  /** End a finding at the next title or summary. */
  function flush() {
    const text = block.join('\n').trim();
    if (text) {
      result.push({ text, level: section, required });
    }
    block = [];
    required = steps = false;
  }
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = plain(raw);
    const table = tableHeader(raw, lines[i + 1]);
    if (table) {
      flush();
      const rows = tableRows(lines, i, table, head);
      if (!rows?.length) {
        return;
      }
      result.push(...rows);
      i += rows.length + 1;
      continue;
    }
    if (!matchesHead(line, head) || verdict.test(line)) {
      return;
    }
    const kind = boundary(raw, steps, counts);
    if (kind === 'section') {
      flush();
      section = sectionLabel(line);
      continue;
    }
    if (kind === 'metadata' && !block.length) {
      continue;
    }
    if (kind === 'title') {
      flush();
      required = true;
    }
    if (/^(?:repro(?:duction)?|steps to reproduce):\s*$/i.test(line)) {
      steps = true;
    } else if (/^(?:suggested )?fix\b/i.test(line)) {
      steps = false;
    }
    if (line || block.length) {
      block.push(raw);
    }
  }
  flush();
  return { findings: result, counts };
}

/** @param {string} line - Undecorated line
 * @param {Set<string>} levels - All severity claims in this record */
function readField(line, levels) {
  if (
    /^\[?(?:critical|high|medium|low|major|trivial|unknown|P\d+)(?:\]|:)/i.test(
      line
    )
  ) {
    levels.add('invalid');
  }
  const tag = legacy.exec(line);
  if (tag) {
    levels.add(tag[1].toLowerCase());
  }
  const [marker, extra] = line.matchAll(field);
  if (!marker) {
    if (/^(?:release[ -]blocker|severity)\b/i.test(line)) {
      levels.add('invalid');
    }
    return (
      !!line && !/^(?:reviewed (?:commit|sha|head)|commit|sha)\s*:/i.test(line)
    );
  }
  const value = line
    .slice(marker.index + marker[0].length)
    .replace(/[.|\s]+$/, '')
    .toLowerCase();
  const valid = /severity/i.test(marker[1])
    ? /^(blocker|minor)$/
    : /^(yes|no)$/;
  levels.add(!extra && valid.test(value) ? value : 'invalid');
  return /\w/.test(line.slice(0, marker.index));
}

/** Reject conflicting labels and malformed fields even alongside valid notes.
 * @param {Finding} record - One complete finding
 * @param {boolean} bare - Legacy BLOCKER heading */
function classify({ text, level, required }, bare) {
  /** @type {Set<string>} */
  const levels = new Set();
  const lines = text.split('\n').map(plain);
  if (
    /^(?:suggested fix|reproduction|location|fix):\s*$/i.test(
      lines.at(-1) ?? ''
    )
  ) {
    return 'invalid';
  }
  if (level) {
    levels.add(level);
  }
  let content = false;
  for (const line of lines) {
    if (readField(line, levels)) {
      content = true;
    }
  }
  if (!levels.size) {
    if (bare && content) {
      return 'blocker';
    }
    return required ? 'invalid' : undefined;
  }
  if (!content && !/^\|\s*release blocker\s*\|\s*yes\s*\|$/i.test(text)) {
    return 'invalid';
  }
  if ([...levels].every(value => value === 'blocker' || value === 'yes')) {
    return 'blocker';
  }
  return [...levels].every(value => value === 'minor' || value === 'no')
    ? 'minor'
    : 'invalid';
}

/** Invalid reviews never approve a head. */
const failed = () => ({
  verdict: 'review failed',
  reviewedSha: null,
  blockers: [],
  minors: [],
});

/** Accept legacy reports without a printed SHA only with a pinned checkout.
 * @param {unknown} text - Full provider response
 * @param {unknown} expected - Parent commit
 * @param {unknown} actual - Executor checkout */
export function parseVerdict(text, expected, actual) {
  const value = report.safeParse(text).data;
  const reviewedSha = sha.safeParse(expected).data;
  if (
    !value ||
    !reviewedSha ||
    actual !== reviewedSha ||
    refusal.some(pattern => pattern.test(value))
  ) {
    return failed();
  }
  const [first, ...body] = value.split(/\r?\n/);
  const header = plain(first);
  const bare = /^blocker[:.]?$/i.test(header);
  if (!bare && !verdict.test(header)) {
    if (legacy.exec(header)?.[1].toLowerCase() !== 'blocker') {
      return failed();
    }
    body.unshift(first);
  }
  return interpret(header, body, reviewedSha, bare);
}

/** @param {string} header - Verdict line
 * @param {string[]} body - Finding lines
 * @param {string} reviewedSha - Verified commit
 * @param {boolean} bare - Legacy BLOCKER heading */
function interpret(header, body, reviewedSha, bare) {
  const parsed = records(body, reviewedSha);
  if (!parsed) {
    return failed();
  }
  /** @type {string[]} */
  const blockers = [];
  /** @type {string[]} */
  const minors = [];
  for (const finding of parsed.findings) {
    const level = classify(finding, bare);
    if (level === 'invalid') {
      return failed();
    }
    if (level) {
      (level === 'blocker' ? blockers : minors).push(finding.text);
    }
  }
  const approved = /approved$/i.test(header);
  if (
    parsed.counts.some(
      count => count !== blockers.length || (count > 0 && approved)
    ) ||
    (!blockers.length && (bare || (!minors.length && !approved)))
  ) {
    return failed();
  }
  return {
    verdict: blockers.length ? 'CHANGES REQUESTED' : 'APPROVED',
    reviewedSha,
    blockers,
    minors,
  };
}
