import { createHash } from 'node:crypto';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { git } from './executor.mjs';

/**
 * Changes one of Git's binary index files and signs it again.
 *
 * @param {string} file - The file
 * @param {(data: Buffer, chunk: (id: string) => number) => void} change -
 * What to change, given where each chunk starts
 * @returns {Promise<void>}
 */
const rewrite = async (file, change) => {
  const data = await readFile(file);
  change(data, id => Number(data.readBigUInt64BE(data.indexOf(id) + 4)));
  createHash('sha1')
    .update(data.subarray(0, -20))
    .digest()
    .copy(data, data.length - 20);
  await rm(file, { force: true });
  await writeFile(file, data);
};

/**
 * @param {Buffer} data - An index file
 * @param {number} names - Where its sorted object ids start
 * @param {string} id - One of them
 * @returns {number} Its position
 */
const position = (data, names, id) =>
  (data.indexOf(Buffer.from(id, 'hex'), names) - names) / 20;

/**
 * Leaves a commit-graph that gives a commit another tree than the commit has.
 *
 * @param {string} repo - A repository with a working tree
 * @param {string} commit - The commit
 * @param {string} tree - The tree the graph names
 * @returns {Promise<void>}
 */
export const staleCommitGraph = async (repo, commit, tree) => {
  git(repo, ['commit-graph', 'write', '--reachable']);
  await rewrite(
    join(repo, '.git', 'objects', 'info', 'commit-graph'),
    (data, chunk) => {
      const at = position(data, chunk('OIDL'), commit);
      Buffer.from(tree, 'hex').copy(data, chunk('CDAT') + at * 36);
    }
  );
};

/**
 * Leaves a multi-pack-index that finds one object where another one is.
 *
 * @param {string} repo - A repository with a working tree
 * @param {string} object - The object
 * @param {string} other - What the index finds for it
 * @returns {Promise<void>}
 */
export const staleMultiPackIndex = async (repo, object, other) => {
  git(repo, ['repack', '-adfq', '--window=0']);
  git(repo, ['multi-pack-index', 'write']);
  const pack = join(repo, '.git', 'objects', 'pack');
  const names = await readdir(pack);
  await rewrite(join(pack, 'multi-pack-index'), (data, chunk) => {
    /**
     * @param {string} id - An object
     * @returns {number} Where the index says it is
     */
    const entry = id => chunk('OOFF') + position(data, chunk('OIDL'), id) * 8;
    data.copy(data, entry(object), entry(other), entry(other) + 8);
  });
  if (!names.some(name => name.endsWith('.pack'))) {
    throw new Error('expected a pack');
  }
};

/**
 * Leaves a commit-graph that gives a commit a parent further back than the one
 * it has.
 *
 * @param {string} repo - A repository with a working tree
 * @param {string} commit - The commit
 * @param {string} parent - The parent the graph names
 * @returns {Promise<void>}
 */
export const shortCommitGraph = async (repo, commit, parent) => {
  git(repo, [
    '-c',
    'commitGraph.generationVersion=1',
    'commit-graph',
    'write',
    '--reachable',
  ]);
  await rewrite(
    join(repo, '.git', 'objects', 'info', 'commit-graph'),
    (data, chunk) => {
      /**
       * @param {string} id - A commit
       * @returns {number} Where the graph describes it
       */
      const entry = id =>
        chunk('CDAT') + position(data, chunk('OIDL'), id) * 36;
      data.writeUInt32BE(
        position(data, chunk('OIDL'), parent),
        entry(commit) + 20
      );
    }
  );
};
