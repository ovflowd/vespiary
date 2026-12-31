/** @import { Round } from './prompts.mjs' */

/** @type {[string,RegExp][]} */
const classes = [
  [
    'stale concurrent edit',
    /stale(?! (?:lease|retry))|concurrent (?:edit|update|save)|lost update|if-match|optimistic lock|overwrite[sd]? (?:a )?(?:newer|another)/i,
  ],
  ['draft loss', /draft|unsaved (?:change|edit|input)|form reset/i],
  [
    'missing authorization check',
    /authori[sz]|permission|access control|owner.only|role check/i,
  ],
  ['lease/retry race', /\blease|retr(?:y|ied|ies)|requeue|fencing/i],
];

// Bare DNS names can also be filenames, so require a URL scheme for those.
const endpoint =
  /(?<![\w@./-])(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[a-z][\w+.-]*:\/\/)?\[[\da-f:.]+\]|[a-z][\w+.-]*:\/\/[\w.-]+):\d+(?!\w|[:–-]\d)(?:[/?#][^\s),;<>]*)?/;
const fileLocation =
  /(?<![\w@.-])([\w@.-]+(?:\/[\w@.-]+)+(?=:\d+|\b)|[\w@.-]+(?=:\d+))(?::\d+(?::\d+)?(?:[-–]\d+(?::\d+)?)?)?/;
const locations = new RegExp(`${endpoint.source}|${fileLocation.source}`, 'gi');

/** @param {string} text - Report prose
 * @returns {string} The text without Markdown decorations around paths */
const undecorated = text =>
  text
    .replaceAll(/[*`]/g, '')
    .replaceAll(/\[([^\]\n]+)\]\([^\s)]+\)/g, '$1')
    .replaceAll(/(?<![\w/])(__?)(\S[^\n]*?)\1(?![\w/])/g, '$2');

/** @param {string} text - One complete blocker
 * @returns {string[]} Every file the blocker names with a path or a line */
export const mentionedFiles = text =>
  Array.from(undecorated(text).matchAll(locations), match => match[1]).filter(
    Boolean
  );

/** Ignore locations that drift between commits and group related component sites.
 * @param {string} text - One complete blocker
 * @returns {{ file: string, component: string, cause: string, endpoints:
 * Set<string> }} Location-independent parts that identify a finding. */
export function identity(text) {
  const plain = undecorated(text);
  let file = '';
  /** @type {Set<string>} */
  const endpoints = new Set();
  // The key already includes the first file. Keep other paths without coordinates.
  const normalized = plain.replaceAll(locations, (match, path) => {
    if (!path) {
      endpoints.add(match.toLowerCase().replace(/[.:]+$/, ''));
      return match;
    }
    if (file) {
      return path;
    }
    file = path;
    return '';
  });
  const component = file.includes('/')
    ? file.slice(0, file.lastIndexOf('/'))
    : file;
  const title = normalized
    .split('\n')[0]
    .replaceAll(/^\s*\d+[.)](?:\s+|$)|[a-f0-9]{40,64}|\(\s*\)|\[\s*\]/gi, '')
    .replaceAll(/^[\s:—–,-]+|[\s:—–,.-]+$/g, '')
    .replaceAll(/\s+/g, ' ')
    .toLowerCase();
  const cause =
    classes.find(([, pattern]) => pattern.test(plain))?.[0] ?? title;
  return { file, component, cause, endpoints };
}

/** @param {string[]} blockers - Report order establishes stable blocker ids
 * @returns {string[]} One line per component and cause, listing its blocker
 * ids. */
export function consolidate(blockers) {
  const groups = new Map();
  for (const [index, text] of blockers.entries()) {
    const { component, cause } = identity(text);
    const key = [component, cause].filter(Boolean).join(' — ');
    const ids = groups.get(key) ?? [];
    ids.push(`B${index + 1}`);
    groups.set(key, ids);
  }
  return Array.from(
    groups,
    ([key, ids]) => `${key.slice(0, 160)}: ${ids.join(', ')}`
  );
}

/** @param {string} text - Finding with a possibly shifted line number
 * @returns {string} Key that stays the same when line numbers shift. */
export function findingKey(text) {
  const { file, cause, endpoints } = identity(text);
  return JSON.stringify([file, cause, ...Array.from(endpoints).toSorted()]);
}

/** @param {string[]} blockers - Current report
 * @param {Round} [previous] - Last completed review
 * @returns {string[]} Ids of blockers that came back after being reported
 * fixed. */
export function recurring(blockers, previous) {
  const fixed = new Set(
    previous?.blockers.flatMap((text, i) => {
      return previous.responses?.[i]?.status === 'fixed'
        ? [findingKey(text)]
        : [];
    })
  );
  return blockers.flatMap((text, i) => {
    return fixed.has(findingKey(text)) ? [`B${i + 1}`] : [];
  });
}
