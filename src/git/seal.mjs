import { conflict, unavailable } from '#core/errors.mjs';

import { MAX_FINAL_COMMITS, MAX_SIGN_BYTES } from './constants.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */

/**
 * Runs Git with bytes in and out, one character each.
 * @typedef {(args: string[], input?: Uint8Array) => Promise<string>} RunGit
 */

/**
 * @typedef {object} Seal
 * @property {string} head - Last commit of the work
 * @property {string[]} known - Commits that are not the job's, as recorded
 * outside the repository
 * @property {string[]} named - Commits that names in the repository point to
 * @property {boolean} trusted - Whether those names come from the Git host
 * @property {{ name: string, email: string }} committer - The job's profile
 * @property {((data: Buffer) => Promise<string>) | null} sign - Makes an
 * armored signature, or null for none
 * @property {() => void} check - Throws once nobody waits for the work any more
 * @property {(body: string) => string} [reword] - What a draft says from its
 * message on in its final commit
 */

/**
 * @param {string} raw - Commit object
 * @returns {{ headers: string[], body: string }} Its headers, each with its
 * continuation lines, and the rest from the empty line on
 */
const parse = raw => {
  // A commit without a message can end after its headers.
  const end = raw.search(/\n\n|\n?$/);
  /** @type {string[]} */
  const headers = [];
  for (const line of raw.slice(0, end).split('\n')) {
    if (line.startsWith(' ')) {
      headers.push(`${headers.pop()}\n${line}`);
    } else {
      headers.push(line);
    }
  }
  return { headers, body: raw.slice(end) };
};

/**
 * @param {string} header - Header of a commit
 * @returns {boolean} Whether the header holds a signature.
 */
const isSignature = header => /^gpgsig(?:-sha256)? /.test(header);

/**
 * @param {string[]} headers - Headers of a commit
 * @returns {string[]} The parent commits.
 */
const parentsOf = headers =>
  headers
    .filter(header => header.startsWith('parent '))
    .map(header => header.slice('parent '.length));

/**
 * @param {string[]} headers - Headers of a commit
 * @returns {{ name: string; date: string; }} The committer's name and date.
 */
const committerOf = headers => {
  const line = headers.find(header => header.startsWith('committer ')) ?? '';
  // Old commits can lack the closing bracket.
  const end = line.lastIndexOf('>') + 1 || line.search(/ \d+ [+-]\d+$|$/);
  return { name: line.slice('committer '.length, end), date: line.slice(end) };
};

/**
 * @param {RunGit} run - Git
 * @param {string[]} tips - Commits to start from, and with `^` to stop at
 * @param {string[]} [options] - What else limits the list
 * @returns {Promise<Map<string, string[]>>} The commits with their parents,
 * oldest first
 */
const history = async (run, tips, options = []) => {
  const list = await run(
    [
      // Agents can write this cache, and with it other parents.
      '-c',
      'core.commitGraph=false',
      'rev-list',
      ...options,
      '--topo-order',
      '--reverse',
      '--parents',
      // Another node may have recorded a commit that is not here.
      '--ignore-missing',
      '--stdin',
    ],
    Buffer.from(`${tips.join('\n')}\n`)
  );
  return new Map(
    list
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const [commit, ...parents] = line.split(' ');
        return [commit, parents];
      })
  );
};

/**
 * @param {number} limit - The most commits
 * @returns {VespiaryError} The error for the exceeded limit.
 */
const tooMany = limit =>
  conflict(
    `The job added more than ${limit} commits, the most Vespiary writes for one job`
  );

/**
 * Finds the commits a job added. Names in the repository prove nothing, since
 * its agent can write them, unless they were just fetched from the Git host.
 * Otherwise they only count for commits that do not look like the agent's own,
 * so that a newer main it merged still stays as it is.
 *
 * @param {RunGit} run - Git
 * @param {Seal} work - The work
 * @param {number} limit - The most commits
 * @returns {Promise<{ commits: Map<string, string[]>, named: Set<string> }>}
 * Its commits, and those among them that somebody has to look at
 */
const added = async (run, { head, known, named, trusted }, limit) => {
  const recorded = [head, ...known.map(commit => `^${commit}`)];
  const names = named.map(commit => `^${commit}`);
  const own = await history(
    run,
    [...recorded, ...names],
    [`--max-count=${limit + 1}`]
  );
  if (own.size > limit) {
    throw tooMany(limit);
  }
  if (trusted || !names.length) {
    return { commits: own, named: new Set() };
  }
  const commits = await history(run, recorded);
  const claimed = [...commits.keys()].filter(commit => !own.has(commit));
  return { commits, named: new Set(claimed) };
};

/**
 * A signature covers all of a commit, and reading it takes several times its
 * size in memory.
 *
 * @param {RunGit} run - Git
 * @param {Iterable<string>} commits - What will be read
 * @returns {Promise<void>}
 */
const assertSizes = async (run, commits) => {
  const list = await run(
    ['cat-file', '--batch-check=%(objectname) %(objectsize)'],
    Buffer.from([...commits].join('\n'))
  );
  for (const line of list.split('\n')) {
    const [commit, size] = line.split(' ');
    if (Number(size) > MAX_SIGN_BYTES) {
      throw conflict(
        `Commit ${commit} is larger than ${MAX_SIGN_BYTES / 1024} KiB, the most Vespiary signs`
      );
    }
  }
};

/**
 * @param {Seal} work - How to write the commits
 * @param {boolean} kept - The message is signed, or may be somebody else's
 * @returns {(body: string) => string} What its message becomes
 */
const rewordOf = ({ reword }, kept) =>
  !kept && reword ? reword : body => body;

/**
 * Writes the commits a job added again, oldest first: the same files, message,
 * author and dates, with the job's profile as committer and its signature. Only
 * `reword` changes a message, and never that of a signed or claimed commit.
 * Until then they are only drafts. Git runs no program for the signature, so
 * nothing the agent can change or call takes part.
 *
 * @param {RunGit} run - Git, without replaced objects
 * @param {Seal} work - The work and how to sign it
 * @param {number} [limit] - The most commits
 * @returns {Promise<Map<string, string>>} The final commit of each draft that
 * had to change
 */
export const seal = async (run, work, limit = MAX_FINAL_COMMITS) => {
  const { sign } = work;
  const { name, email } = work.committer;
  // Git drops the same characters from a name as in any other commit.
  const ident = await run([
    '-c',
    `committer.name=${name}`,
    '-c',
    `committer.email=${email}`,
    'var',
    'GIT_COMMITTER_IDENT',
  ]);
  const committer = ident.slice(0, ident.lastIndexOf('>') + 1);
  const { commits, named } = await added(run, work, limit);
  await assertSizes(run, commits.keys());
  /** @type {Map<string, string>} */
  const written = new Map();
  for (const [commit, parents] of commits) {
    work.check();
    const raw = await run(['cat-file', 'commit', commit]);
    const { headers, body } = parse(raw);
    // Git can be told to hide parents. The signature would still cover them,
    // so a job could get one for the history of another repository.
    if (parentsOf(headers).join(' ') !== parents.join(' ')) {
      throw conflict(`The history of commit ${commit} is incomplete`);
    }
    const old = committerOf(headers);
    const moved = parents.some(parent => written.has(parent));
    const foreign =
      named.has(commit) &&
      (old.name !== committer || headers.some(isSignature));
    const claimed = named.has(commit) || headers.some(isSignature);
    const message = rewordOf(work, claimed)(body);
    const unchanged = !sign && old.name === committer && message === body;
    if (!moved && (foreign || unchanged)) {
      continue;
    }
    if (written.size === limit) {
      throw tooMany(limit);
    }
    const final = headers
      .filter(header => !isSignature(header))
      .map(header => {
        if (header.startsWith('parent ')) {
          const parent = header.slice('parent '.length);
          return `parent ${written.get(parent) ?? parent}`;
        }
        return header.startsWith('committer ')
          ? `committer ${committer}${old.date}`
          : header;
      });
    if (sign) {
      const signature = await signed(sign, `${final.join('\n')}${message}`);
      const header = commit.length === 64 ? 'gpgsig-sha256' : 'gpgsig';
      final.push(`${header} ${signature.trimEnd().replaceAll('\n', '\n ')}`);
    }
    // An old history can have commits that Git would no longer create.
    const object = await run(
      ['hash-object', '--literally', '-t', 'commit', '-w', '--stdin'],
      Buffer.from(`${final.join('\n')}${message}`, 'latin1')
    );
    written.set(commit, object.trim());
  }
  return written;
};

/**
 * @param {(data: Buffer) => Promise<string>} sign - Makes the signature
 * @param {string} payload - Commit without one
 * @returns {Promise<string>} The armored signature
 */
const signed = async (sign, payload) => {
  try {
    const signature = await sign(Buffer.from(payload, 'latin1'));
    return signature;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw unavailable(`could not sign the commits: ${reason}`, error);
  }
};
