import { scrubText, secretMatcher } from '#core/scrub.mjs';

/** @import { RepoRef } from './types.d.ts' */

const SCP_LIKE = /^(?:[^\s/:@]+@)?([\w.-]+):(?!\/\/)([\w./~-]+)$/;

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
 * The public GitHub host for its well-known web and SSH addresses. Use this
 * for repository identity and links, leaving the transport host literal.
 *
 * @param {string} host - Host, with a possible port on the SSH endpoint
 * @returns {string} Canonical host for the repository
 */
export const repositoryHost = host =>
  host === 'www.github.com' || /^ssh\.github\.com(?::\d+)?$/.test(host)
    ? 'github.com'
    : host;

/**
 * One name for a repository, however its address is written: whatever the
 * transport, login, port, letter case, trailing slash or `.git`. Known GitHub
 * aliases share a name; other aliases, mirrors and redirects keep their own.
 *
 * @param {string} source - A project's git source
 * @returns {string} The name, to compare with that of another source
 */
export const repositoryOf = source => {
  const text = source.toLowerCase();
  const remote = parseRemote(text);
  const address = remote
    ? `${repositoryHost(remote.host.replace(/\.?(?::\d+)?$/, ''))}/${remote.path.replaceAll(/\/{2,}/g, '/')}`
    : text.replace(/^file:\/\//, '');

  return address.replace(/(?:\/|\.git)+$/, '');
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
export const repoWebUrl = repo =>
  `https://${repositoryHost(repo.host)}/${repo.path}`;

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

/**
 * @param {string} login - Raw SSH username
 * @returns {boolean} Whether it resembles a normal login
 */
const safeLogin = login => {
  if (
    !/^(?!-)[\w.-]{1,32}$/.test(login) ||
    scrubText(login, Infinity) !== login
  ) {
    return false;
  }
  if (login.length < 20) {
    return true;
  }
  // Shannon entropy in bits per character for opaque, unprefixed tokens.
  let entropy = 0;
  for (const character of new Set(login)) {
    const p = (login.split(character).length - 1) / login.length;
    entropy -= p * Math.log2(p);
  }
  return entropy < 3.5;
};

/**
 * Rejects embedded credentials and query strings before a remote is stored.
 * SCP-style remotes retain their SSH transport username.
 *
 * @param {string} source - The proposed source
 * @returns {boolean} Whether the address is safe to keep
 */
const safeAddress = source => {
  if (/[?#\\\s]/.test(source)) {
    return false;
  }
  if (!source.includes('://')) {
    const at = source.indexOf('@');
    if (at >= 0 && !safeLogin(source.slice(0, at))) {
      return false;
    }
    const address = source.slice(at + 1);
    return (
      (source.startsWith('/') || SCP_LIKE.test(source)) &&
      scrubText(address, Infinity) === address
    );
  }
  const url = URL.parse(source);
  if (!url || url.password || (url.username && url.protocol !== 'ssh:')) {
    return false;
  }
  const login = /^ssh:\/\/([^/]*)@/i.exec(source);
  if (login && !safeLogin(login[1])) {
    return false;
  }
  // Inspect the rest of the address without treating an SSH login as a password.
  const address =
    url.protocol === 'ssh:'
      ? source.replace(/^ssh:\/\/[^/]*@/i, 'ssh://')
      : source;
  return scrubText(address, Infinity) === address;
};

/**
 * Validate each decoding layer before URL parsing can remove path segments.
 * Reject malformed or excessively nested escapes.
 *
 * @param {string} source - Remote address
 * @param {string[] | ((value: string) => boolean)} [secrets] - Credentials or a prepared matcher
 * @returns {boolean} Whether the remote can be stored
 */
export const safeRemote = (source, secrets = []) => {
  const matches =
    typeof secrets === 'function' ? secrets : secretMatcher(secrets);
  let address = source;
  for (let depth = 0; depth < 8; depth++) {
    if (!safeSource(address) || !safeAddress(address) || matches(address)) {
      return false;
    }
    if (!address.includes('%')) {
      return true;
    }
    try {
      address = decodeURIComponent(address);
    } catch {
      return false;
    }
  }
  return false;
};
