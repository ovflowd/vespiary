/** @import { RepoRef } from './types.d.ts' */

const SCP_LIKE = /^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)([\w./~-]+)$/;

/**
 * The repository path without a leading slash or a trailing `.git`.
 *
 * @param {string} path - The path part of a URL
 * @returns {string} `owner/repo`
 */
const cleanPath = path =>
  path
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');

/**
 * Where a git source points: its host, repository path and transport. Local
 * paths and `file://` URLs have none.
 *
 * @param {string} source - A project's git source
 * @returns {RepoRef | null} The repository, or null for a local source
 */
export const parseRemote = source => {
  const scp = SCP_LIKE.exec(source);
  if (scp?.[1] && scp[2] && !source.includes('://')) {
    return {
      host: scp[1].toLowerCase(),
      path: cleanPath(scp[2]),
      transport: 'ssh',
    };
  }

  let url;
  try {
    url = new URL(source);
  } catch {
    return null;
  }

  if (url.protocol === 'file:' || !url.hostname) {
    return null;
  }

  /** @type {RepoRef['transport']} */
  let transport = 'other';
  if (url.protocol === 'https:' || url.protocol === 'http:') {
    transport = 'https';
  } else if (url.protocol === 'ssh:') {
    transport = 'ssh';
  }

  return {
    host: url.host.toLowerCase(),
    path: cleanPath(decodeURIComponent(url.pathname)),
    transport,
  };
};

/**
 * git config that makes URLs of the other transport use the account's, for
 * the one command it is passed to: an HTTPS token cannot open
 * `git@host:org/repo`, nor an SSH key `https://host/org/repo`.
 *
 * @param {string} host - The host
 * @param {'https' | 'ssh'} transport - The account's transport
 * @returns {[string, string][]} `url.<base>.insteadOf` pairs
 */
export const rewriteConfig = (host, transport) => {
  if (transport === 'https') {
    return [
      [`url.https://${host}/.insteadOf`, `git@${host}:`],
      [`url.https://${host}/.insteadOf`, `ssh://git@${host}/`],
    ];
  }

  return [[`url.git@${host}:.insteadOf`, `https://${host}/`]];
};

/**
 * The web URL of a repository, for links and messages.
 *
 * @param {RepoRef} repo - The repository
 * @returns {string} `https://host/owner/repo`
 */
export const repoWebUrl = repo => `https://${repo.host}/${repo.path}`;

/**
 * Only SSH may name a login. Query strings can carry signed credentials.
 *
 * @param {string} source - Git URL or local path
 * @returns {boolean} Whether it can safely appear in Git arguments
 */
export const safeSource = source => {
  if (/[\s\0?#\\]/.test(source) || source.startsWith('-')) {
    return false;
  }
  if (!source.includes('://')) {
    return source.startsWith('/') || SCP_LIKE.test(source);
  }
  const url = URL.parse(source);
  return (
    !!url &&
    ['https:', 'http:', 'git:', 'ssh:', 'file:'].includes(url.protocol) &&
    !url.password &&
    (!url.username ||
      (url.protocol === 'ssh:' && /^[\w.-]+$/.test(url.username)))
  );
};
