/**
 * Puts a checkout back after a merge that was cut off, for example by a damaged
 * object. Such a read-tree leaves files gone, empty or already merged beside
 * the index it began with, and refuses to run again over them.
 */

/** @import {GitOptions, WorkspaceContext} from './types.d.ts' */

/** The blob without content, for each hash that a repository can use. */
const EMPTY_BLOBS = new Set([
  'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
  '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813',
]);
const GONE = '000000';

/** Names as bytes, since they need not be UTF-8.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Job worktree
 * @param {string[]} trees - The two to compare
 * @returns {Promise<Map<string,{mode:string,id:string}>>} Each path that
 * differs, and what the second tree has there */
const changes = async (context, options, trees) => {
  const listed = await context.run(
    ['diff-tree', '-r', '-z', '--no-renames', ...trees],
    { ...options, encoding: 'latin1' }
  );
  // Two fields for each path: the modes, ids and status, then its name.
  const fields = listed.split('\0');
  const found = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode, , id] = fields[i].split(' ');
    found.set(fields[i + 1], { mode, id });
  }
  return found;
};

/** The checkout goes back only if it differs in no other way than a cut off
 * merge leaves. Anything else is somebody's work, which stays for read-tree to
 * refuse.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Job worktree
 * @param {{jobId:string,ours:string,tree:string,saved:string}} cut - Where the
 * merge began, what it makes, and a commit of all that is on disk, which the
 * index holds too */
export const putBack = async (context, options, cut) => {
  const { jobId, ours, tree, saved } = cut;
  const dirty = await changes(context, options, [ours, saved]);
  const incoming = await changes(context, options, [ours, tree]);
  const leftOver = [...dirty].every(([path, { mode, id }]) => {
    const next = incoming.get(path);
    return (
      next !== undefined &&
      (mode === GONE ||
        EMPTY_BLOBS.has(id) ||
        (mode === next.mode && id === next.id))
    );
  });
  if (!leftOver) {
    // Only the index, which saving the work filled.
    await context.run(['read-tree', '-m', ours], options);
    return;
  }
  if (dirty.size) {
    context.log.warn(
      { jobId, saved },
      'putting back the files of a merge that was cut off; the commit holds them'
    );
    await context.run(['read-tree', '-m', '-u', saved, ours], options);
  }
};
