import {
  AWK,
  AWK_EXECUTES,
  EXEC_CONSTRUCT,
  HARMLESS_REDIRECT,
  PRINTS,
  QUOTED,
  READONLY_HEAD,
  READONLY_START,
  READS_LISTED_FILE,
  SAFE_SED,
  SEPARATOR,
  SUBSTITUTION,
} from './patterns.mjs';

/**
 * Collapses every run of whitespace into one space and trims the ends.
 *
 * @param {string} text - Command text
 * @returns {string} The squashed text
 */
export const squash = text => text.split(/\s+/).filter(Boolean).join(' ');

/**
 * Counts the occurrences of `needle` in `text`.
 *
 * @param {string} text - Text to search
 * @param {string} needle - Substring to count
 * @returns {number} How often it occurs
 */
const count = (text, needle) => text.split(needle).length - 1;

/**
 * Splits on `;`, `&&`, `||`, `|` and newlines that are outside quotes, keeping
 * the separators: `[seg, sep, seg, ...]`. With unbalanced quotes it falls back
 * to the plain split (the safe side: more segments, more asks).
 *
 * @param {string} cmd - Shell command text
 * @returns {string[]} Segments at even indexes, separators at odd ones
 */
export const splitSegments = cmd => {
  /** @type {string[]} */
  const out = [];
  let current = '';
  /** @type {string | null} */
  let quote = null;
  for (let index = 0; index < cmd.length; index++) {
    const char = /** @type {string} */ (cmd[index]);
    if (quote) {
      current += char;

      if (quote === '"' && char === '\\' && index + 1 < cmd.length) {
        current += cmd[index + 1];
        index++;
      } else if (char === quote) {
        quote = null;
      }
    } else if (char === "'" || char === '"') {
      quote = char;
      current += char;
    } else if (cmd.startsWith('&&', index) || cmd.startsWith('||', index)) {
      out.push(current, cmd.slice(index, index + 2));
      current = '';
      index++;
    } else if (char === ';' || char === '|' || char === '\n') {
      out.push(current, char);
      current = '';
    } else {
      current += char;
    }
  }

  if (quote) {
    return cmd.split(SEPARATOR);
  }

  out.push(current);

  return out;
};

/**
 * The squashed command segments of a split command, without the separators.
 *
 * @param {string[]} parts - The result of `splitSegments`
 * @returns {string[]} One squashed entry per segment
 */
export const commandSegments = parts =>
  parts.filter((_, index) => index % 2 === 0).map(segment => squash(segment));

/**
 * A segment whose command only reads text, so a quoted gated phrase in it is a
 * search pattern, not a command. awk and sed can execute commands, so they only
 * qualify in their plain forms.
 *
 * @param {string} segment - A trimmed segment
 * @returns {boolean} Whether it only reads text
 */
export const readonlyTextSegment = segment => {
  if (EXEC_CONSTRUCT.test(segment)) {
    return false;
  }

  if (READONLY_HEAD.test(segment)) {
    return true;
  }

  if (AWK.test(segment)) {
    return !AWK_EXECUTES.test(segment);
  }

  return SAFE_SED.test(segment);
};

/**
 * What an echo or printf segment runs: only its command substitutions, since a
 * gated phrase inside a printed message is not the gated command. Nested or
 * unparseable substitutions keep the whole segment.
 *
 * @param {string} part - The segment as split
 * @param {string} segment - The same segment, trimmed
 * @returns {string} The text the ask rules see
 */
const printedCommands = (part, segment) => {
  const subs = [...segment.matchAll(SUBSTITUTION)].map(
    match => match[1] ?? match[2] ?? ''
  );
  const opens = count(segment, '$(') + Math.floor(count(segment, '`') / 2);
  if (
    segment.includes('<(') ||
    segment.includes('>(') ||
    opens !== subs.length
  ) {
    return part;
  }

  return ` ${subs.join(' ; ')} `;
};

/**
 * For the `ask` rules only: echo/printf segments keep only their command
 * substitutions (`echo $(git config --global ...)` still asks), and read-only
 * text tools get their quoted arguments masked (`grep 'git config --global' f`
 * is a search). Everything after a separator is its own segment, so
 * `echo x && git ...`, `bash -c '...'`, `eval` and `xargs` still ask. The
 * `deny` rules always see the full text.
 *
 * @param {string} cmd - Shell command text
 * @returns {string} The squashed text the ask rules match
 */
export const stripInert = cmd => {
  const kept = splitSegments(cmd).map(part => {
    const segment = part.trim();
    if (PRINTS.test(segment)) {
      return printedCommands(part, segment);
    }

    if (readonlyTextSegment(segment)) {
      return part.replaceAll(QUOTED, '""');
    }

    return part;
  });

  return squash(kept.join(''));
};

/**
 * Whether a segment redirects output into a file.
 *
 * @param {string} segment - A trimmed segment
 * @returns {boolean} True when it writes a file
 */
const writesFile = segment =>
  segment.replaceAll(HARMLESS_REDIRECT, '').includes('>');

/**
 * A segment that only looks at files (`ls`, `stat`, `test`, ...): it may name a
 * credential file without reading it.
 *
 * @param {string} segment - A trimmed segment
 * @returns {boolean} True when it only inspects files
 */
export const inspectsOnly = segment =>
  READONLY_START.test(segment) &&
  !READS_LISTED_FILE.test(segment) &&
  !EXEC_CONSTRUCT.test(segment) &&
  !writesFile(segment);

/**
 * A segment that at most reads files, so naming a protected file in it changes
 * nothing.
 *
 * @param {string} segment - A trimmed segment
 * @returns {boolean} True when it changes nothing
 */
export const changesNothing = segment =>
  inspectsOnly(segment) ||
  (readonlyTextSegment(segment) && !writesFile(segment));

/**
 * A segment's output piped into `xargs`, a shell or any other command that acts
 * on it carries the names it printed there, so a read-only segment is only
 * harmless when everything downstream of it is read-only too.
 *
 * @param {{ parts: string[], segments: string[] }} command - The split command
 * and its squashed segments
 * @param {number} index - The segment to check
 * @returns {boolean} True when every segment it pipes into changes nothing
 */
export const pipedSafely = ({ parts, segments }, index) => {
  for (let next = index + 1; parts[2 * next - 1] === '|'; next++) {
    if (!changesNothing(/** @type {string} */ (segments[next]))) {
      return false;
    }
  }

  return true;
};

/**
 * Whether `text` names one of `paths` (a file or anything under a directory) up
 * to a shell word boundary.
 *
 * @param {string} text - Command text or a tool's path
 * @param {string[]} paths - Absolute paths
 * @returns {boolean} True when one of them is named
 */
export const mentionsPath = (text, paths) =>
  paths.some(path =>
    new RegExp(
      `${RegExp.escape(path.replace(/\/+$/, ''))}(?=$|[/\\s'"\`;|&)<>])`
    ).test(text)
  );
