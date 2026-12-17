import { invalid } from '#core/errors.mjs';

// Control characters, and the quote character the sftp and smbclient command
// parsers treat specially: a name with one could end a quoted argument early.
// Line and paragraph separators and bidi controls are refused too: names are
// shown to approvers, and those could break a line or reorder what they read.
const UNSAFE_CHARS =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f"\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
// oxlint-disable-next-line no-control-regex
const LINE_BREAK_OR_NUL = /[\u0000\n\r]/u;

/**
 * Why a relative path from a remote can't be used, or null when it can. Every
 * name is checked before it touches disk or a command.
 *
 * @param {string} path - A `/`-separated path relative to the remote root
 * @param {{ smb?: boolean }} [options] - `smb` also refuses backslashes and
 * the characters Windows names can't hold
 * @returns {string | null} The problem, or null
 */
export const pathProblem = (path, options = {}) => {
  if (path === '' || path.length > 4096) {
    return 'empty or too long';
  }

  if (path.startsWith('/')) {
    return 'absolute';
  }

  if (UNSAFE_CHARS.test(path)) {
    return 'control, separator or bidi character, or quote';
  }

  if (path.includes('\\')) {
    return 'backslash';
  }

  if (options.smb && /[<>:|?*]/.test(path)) {
    return 'character Samba refuses';
  }

  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      return 'empty, . or .. component';
    }

    if (segment.toLowerCase() === '.git') {
      return '.git component';
    }

    if (segment.length > 255) {
      return 'component longer than 255';
    }
  }

  return null;
};

/**
 * Throws unless a relative remote path is safe.
 *
 * @param {string} path - The path
 * @param {{ smb?: boolean }} [options] - Samba rules too
 * @returns {string} The path, unchanged
 */
export const checkPath = (path, options) => {
  const problem = pathProblem(path, options);

  if (problem) {
    throw invalid(`unsafe remote path ${JSON.stringify(path)}: ${problem}`);
  }

  return path;
};

/**
 * Why a remote root folder can't be used, or null. A root may be absolute,
 * `.` (the login folder or the share's top) or relative, but never climbs.
 *
 * @param {string} root - The root folder
 * @returns {string | null} The problem, or null
 */
export const rootProblem = root => {
  if (root === '.' || root === '/') {
    return null;
  }

  const trimmed = root.replace(/^\/+/, '').replace(/\/+$/, '');

  return pathProblem(trimmed);
};

/**
 * The key two names collide under on a case-insensitive or normalising file
 * system.
 *
 * @param {string} path - A relative path
 * @returns {string} Its folded form
 */
export const foldedKey = path => path.normalize('NFC').toLowerCase();

/**
 * The paths that collide with an earlier one by case or Unicode
 * normalisation: copied to a Mac, a Windows share or Samba, one would
 * overwrite the other.
 *
 * @param {string[]} paths - Relative paths
 * @returns {string[]} The later path of each colliding pair
 */
export const collisions = paths => {
  const seen = new Map();
  const clashes = [];

  for (const path of paths) {
    const key = foldedKey(path);

    if (seen.has(key)) {
      clashes.push(path);
    } else {
      seen.set(key, path);
    }
  }

  return clashes;
};

/**
 * Joins a remote root and a relative path with `/`.
 *
 * @param {string} root - The root folder (`.`, `/` or a path)
 * @param {string} path - A relative path, or '' for the root itself
 * @returns {string} The remote path
 */
export const joinRemote = (root, path) => {
  if (!path) {
    return root;
  }

  if (root === '.' || root === '') {
    return path;
  }

  return `${root.replace(/\/+$/, '')}/${path}`;
};

/**
 * Quotes an argument for the sftp batch and smbclient command parsers, which
 * both take double quotes. Names were checked to hold no quote.
 *
 * @param {string} value - The argument
 * @returns {string} The quoted argument
 */
export const quoteCommandArg = value => {
  if (UNSAFE_CHARS.test(value)) {
    throw invalid(`unsafe argument ${JSON.stringify(value)}`);
  }

  return `"${value}"`;
};

/**
 * Quotes an argument for a POSIX shell on the remote, for the `scp` kind,
 * whose commands the remote's login shell runs.
 *
 * @param {string} value - The argument
 * @returns {string} The single-quoted argument
 */
export const quoteShellArg = value => {
  if (LINE_BREAK_OR_NUL.test(value)) {
    throw invalid(`unsafe argument ${JSON.stringify(value)}`);
  }

  return `'${value.replaceAll("'", "'\\''")}'`;
};

/**
 * A glob as a regular expression over a relative path.
 *
 * @param {string} glob - The glob
 * @returns {RegExp} The expression
 */
const globPattern = glob => {
  const anchored = glob.includes('/');
  const body = glob
    .replace(/^\/+/u, '')
    .replace(/\/+$/u, '')
    .split('**')
    .map(part =>
      part
        .split('*')
        .map(text => text.replaceAll(/[.+?^${}()|[\]\\]/gu, '\\$&'))
        .join('[^/]*')
    )
    .join('.*');
  const prefix = anchored ? '^' : '^(?:.*/)?';

  return new RegExp(`${prefix}${body}(?:/.*)?$`, 'u');
};

/**
 * Whether a relative path matches one of the project's exclude globs: `*`
 * matches within a name, `**` across folders, and a glob without `/` matches
 * a name at any depth.
 *
 * @param {string} path - The relative path
 * @param {string[]} globs - The exclude globs
 * @returns {boolean} True when excluded
 */
export const excluded = (path, globs) =>
  globs.some(glob => globPattern(glob).test(path));
