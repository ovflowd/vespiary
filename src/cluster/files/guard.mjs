import { posix, win32 } from 'node:path';

import { forbidden, invalid } from '#core/errors.mjs';

import {
  BLOCKED_EXTENSIONS,
  MAX_FILE_NAME,
  MAX_FILE_PATH,
  WINDOWS_RESERVED,
} from './constants.mjs';

// Control characters, NUL included: never part of a name a human chose.
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

// 8.3 short names (`PROGRA~1`) are a second name for another entry, which
// would slip past the deny list.
const SHORT_NAME = /~[0-9]/;

const DRIVE = /^[A-Za-z]:/;

/**
 * Whether a platform compares paths without case: Windows, and macOS on its
 * default volumes.
 *
 * @param {NodeJS.Platform} platform - The platform
 * @returns {boolean} True on win32 and darwin
 */
const foldsCase = platform => platform === 'win32' || platform === 'darwin';

/**
 * The path module of a platform, so Windows rules can be tested anywhere.
 *
 * @param {NodeJS.Platform} platform - The platform
 * @returns {typeof posix} `path.win32` or `path.posix`
 */
export const pathsOf = platform => (platform === 'win32' ? win32 : posix);

/**
 * Checks one segment of a relative path against the platform's rules.
 *
 * @param {string} segment - The segment
 * @param {NodeJS.Platform} platform - The node's platform
 * @returns {string | null} Why it is refused, or null
 */
const segmentProblem = (segment, platform) => {
  if (segment === '' || segment === '.' || segment === '..') {
    return 'empty, `.` and `..` segments are not allowed';
  }

  if (platform !== 'win32') {
    return null;
  }

  if (segment.length > 255) {
    return 'Windows path component too long';
  }
  if (segment.includes(':')) {
    return 'colons (alternate data streams) are not allowed';
  }

  if (WINDOWS_RESERVED.test(segment)) {
    return 'Windows device names are not allowed';
  }

  if (/[. ]$/.test(segment)) {
    return 'names ending in a dot or a space are not allowed';
  }

  if (SHORT_NAME.test(segment)) {
    return '8.3 short names are not allowed';
  }

  return /[<>"|?*]/.test(segment)
    ? 'characters Windows reserves are not allowed'
    : null;
};

/**
 * Splits a path relative to a shared root into its segments, refusing
 * anything that could leave the root before the filesystem is asked:
 * absolute and drive paths, backslashes, `..`, control characters and, on
 * Windows, streams, device names, trailing dots and short names.
 *
 * @param {string} path - The `/`-separated path; empty for the root itself
 * @param {NodeJS.Platform} platform - The node's platform
 * @returns {string[]} The segments
 * @throws {VespiaryError} E_INVALID with the reason
 */
export const relativeSegments = (path, platform) => {
  if (path === '' || path === '.') {
    return [];
  }

  if (path.length > MAX_FILE_PATH) {
    throw invalid('the path is too long');
  }

  if (CONTROL.test(path)) {
    throw invalid('the path has control characters');
  }

  if (path.includes('\\')) {
    throw invalid('use `/` to separate folders');
  }

  if (path.startsWith('/') || DRIVE.test(path)) {
    throw invalid('the path must be relative to its root');
  }

  const segments = path.split('/');

  for (const segment of segments) {
    const problem = segmentProblem(segment, platform);

    if (problem) {
      throw invalid(`bad path: ${problem}`);
    }
  }

  return segments;
};

/**
 * A deny pattern as one regular expression per segment.
 *
 * @param {string} pattern - The pattern, `/` between segments
 * @param {boolean} fold - Whether to ignore case
 * @returns {RegExp[]} The segment expressions
 */
const compile = (pattern, fold) =>
  pattern
    .split('/')
    .filter(Boolean)
    .map(part => {
      const body = part
        .replaceAll(/[.+^${}()|[\]\\]/g, String.raw`\$&`)
        .replaceAll('*', '[^/]*')
        .replaceAll('?', '[^/]');

      return new RegExp(`^${body}$`, fold ? 'i' : '');
    });

/**
 * The first deny pattern a path matches, if any. A one-segment pattern
 * matches any segment; a longer one matches consecutive segments, so
 * `.config/op` denies `x/.config/op/y` but not `x/op`.
 *
 * @param {readonly string[]} segments - The path's segments
 * @param {readonly string[]} patterns - The deny patterns
 * @param {NodeJS.Platform} platform - The node's platform
 * @returns {string | null} The matching pattern, or null
 */
export const deniedBy = (segments, patterns, platform) => {
  const fold = foldsCase(platform);

  for (const pattern of patterns) {
    const parts = compile(pattern, fold);

    if (parts.length === 0) {
      continue;
    }

    for (let start = 0; start + parts.length <= segments.length; start += 1) {
      if (parts.every((part, index) => part.test(segments[start + index]))) {
        return pattern;
      }
    }
  }

  return null;
};

/**
 * The segments of an absolute path, without its root (`/` or `C:\`).
 *
 * @param {string} path - The absolute path
 * @param {NodeJS.Platform} platform - The node's platform
 * @returns {string[]} The segments
 */
export const absoluteSegments = (path, platform) => {
  const paths = pathsOf(platform);
  const { root } = paths.parse(path);

  return path.slice(root.length).split(paths.sep).filter(Boolean);
};

/**
 * Whether a path is a folder or inside it, comparing whole segments (so
 * `/a/bc` is not inside `/a/b`), without case where the platform ignores it.
 *
 * @param {string} parent - The folder, absolute and resolved
 * @param {string} child - The path, absolute and resolved
 * @param {NodeJS.Platform} platform - The node's platform
 * @returns {boolean} True when `child` is `parent` or below it
 */
export const isInside = (parent, child, platform) => {
  const paths = pathsOf(platform);
  const fold = foldsCase(platform);
  const from = fold ? parent.toLowerCase() : parent;
  const to = fold ? child.toLowerCase() : child;
  const rel = paths.relative(from, to);

  return (
    rel === '' ||
    (!rel.startsWith(`..${paths.sep}`) &&
      rel !== '..' &&
      !paths.isAbsolute(rel))
  );
};

/**
 * Why a resolved folder cannot be shared: the filesystem root, the home
 * folder or anything containing it, a denied path, or a folder holding or
 * inside Vespiary's own files.
 *
 * @param {string} real - The root, absolute and resolved
 * @param {{ home: string, protectedPaths: readonly string[], deny: readonly string[], platform: NodeJS.Platform }}
 * where - The user's home, Vespiary's own paths, the deny patterns and the
 * platform
 * @returns {string | null} The reason, or null when it may be shared
 */
export const rootProblem = (real, where) => {
  const { home, protectedPaths, deny, platform } = where;
  const paths = pathsOf(platform);

  if (platform === 'win32') {
    if (!/^[a-z]:[\\/]/i.test(real)) {
      return 'use a local drive path, not UNC or device paths';
    }
    if (
      absoluteSegments(real, platform).some(part =>
        segmentProblem(part, platform)
      )
    ) {
      return 'invalid Windows folder name';
    }
  }
  if (paths.parse(real).root === real) {
    return 'a filesystem root cannot be shared';
  }

  if (isInside(real, home, platform)) {
    return 'the home folder, or a folder containing it, cannot be shared';
  }

  const pattern = deniedBy(absoluteSegments(real, platform), deny, platform);

  if (pattern) {
    return `the folder matches the deny pattern ${pattern}`;
  }

  for (const own of protectedPaths) {
    if (isInside(real, own, platform) || isInside(own, real, platform)) {
      return "the folder holds or is inside Vespiary's own files or a CLI's sessions";
    }
  }

  return null;
};

/**
 * Checks the name of a file dropped into an inbox: one plain segment, not
 * too long, not denied, and not something a double click runs.
 *
 * @param {string} name - The file name
 * @param {readonly string[]} deny - The deny patterns
 * @param {NodeJS.Platform} platform - The node's platform
 * @returns {string} The name
 * @throws {VespiaryError} E_INVALID or E_FORBIDDEN with the reason
 */
export const checkDropName = (name, deny, platform) => {
  const segments = relativeSegments(name, platform);

  if (segments.length !== 1) {
    throw invalid('a drop names one file, not a path');
  }

  // Windows strips these on create anyway; refusing them everywhere keeps
  // a drop's name the same on every platform.
  if (
    name.length > MAX_FILE_NAME ||
    /[. ]$/.test(name) ||
    name.startsWith(' ')
  ) {
    throw invalid('bad file name');
  }

  const extension = posix.extname(name).toLowerCase();

  if (BLOCKED_EXTENSIONS.has(extension)) {
    throw forbidden(`files ending in ${extension} cannot be dropped`);
  }

  const pattern = deniedBy(segments, deny, platform);

  if (pattern) {
    throw forbidden(`the name matches the deny pattern ${pattern}`);
  }

  return name;
};

/**
 * The name a drop gets on its `n`-th clash: `report (2).pdf`.
 *
 * @param {string} name - The wanted name
 * @param {number} n - The clash count, from 1
 * @returns {string} The name to try
 */
export const clashName = (name, n) => {
  const extension = posix.extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;

  return `${stem} (${n})${extension}`;
};
