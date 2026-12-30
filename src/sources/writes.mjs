import { createHash } from 'node:crypto';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SECOND_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';

import {
  atOrUnder,
  blobIds,
  pulledConflicts,
  remoteConflicts,
  treeKinds,
} from './conflicts.mjs';
import { writeRunFiles } from './credentials.mjs';
import { excluded, pathProblem } from './names.mjs';
import { pullDir, pullTree, syncOptions } from './snapshot.mjs';
import { transportOf } from './transports.mjs';

/**
 * @import {
 *   ApplyInput,
 *   ApplyResult,
 *   ChangeSet,
 *   FileChange,
 *   SourceGit,
 *   WriteOp,
 * } from './types.d.ts'
 */

const SYMLINK_MODE = '120000';
const GITLINK_MODE = '160000';
const EXECUTABLE_MODE = '100755';
const HIDDEN = 'at or under something the snapshot left out';

/**
 * Parses `git diff --raw -z` output into changes.
 *
 * @param {string} raw - The output
 * @returns {{ mode: string, status: string, path: string }[]} One entry per
 * changed path
 */
const parseRaw = raw => {
  const parts = raw.split('\0');
  const entries = [];

  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i] ?? '';
    const path = parts[i + 1] ?? '';
    const [, newMode = '', , , status = ''] = meta
      .replace(/^:/u, '')
      .split(' ');

    if (path) {
      entries.push({ mode: newMode, status: status.charAt(0), path });
    }
  }

  return entries;
};

/**
 * Why one changed path is not written back, or null when it is.
 *
 * @param {{ mode: string, status: string, path: string }} entry - The change
 * @param {{ smb: boolean, hidden: Set<string> }} remote - Whether the remote
 * is a Samba share, and what the last pull skipped there
 * @returns {string | null} The reason
 */
const notWritten = (entry, { smb, hidden }) => {
  if (entry.status !== 'D' && entry.mode === SYMLINK_MODE) {
    return 'symbolic link';
  }

  if (entry.mode === GITLINK_MODE) {
    return 'submodule';
  }

  // A remote link, device or unreadable file the snapshot left out: a file
  // "added" under or over it would go wherever it points, or replace a file
  // nobody compared.
  if (atOrUnder(entry.path, hidden)) {
    return HIDDEN;
  }

  return pathProblem(entry.path, { smb });
};

/**
 * What a job changed against its snapshot: files added, modified and deleted,
 * and those that are never written back (links, submodules, unsafe names,
 * excluded paths, paths at or under what the last pull skipped).
 *
 * @param {SourceGit} git - git
 * @param {string} repoDir - The snapshot repository
 * @param {{ base: string, head: string, smb: boolean, exclude?: string[], hidden?: string[] }}
 * range - The snapshot commit, the job's head, whether the remote is Samba,
 * the project's exclude globs and the paths the last pull skipped
 * @returns {Promise<ChangeSet>} The change set
 */
export const changeSet = async (git, repoDir, range) => {
  const raw = await git.run(
    ['diff', '--raw', '-z', '--no-renames', range.base, range.head, '--'],
    { cwd: repoDir }
  );
  /** @type {ChangeSet} */
  const set = { changes: [], skipped: [] };
  const remote = { smb: range.smb, hidden: new Set(range.hidden ?? []) };

  for (const entry of parseRaw(raw)) {
    // An excluded path is never kept in the snapshot, so the conflict check
    // can't see the remote's copy: writing it could overwrite a file nobody
    // compared.
    const reason = excluded(entry.path, range.exclude ?? [])
      ? 'excluded'
      : notWritten(entry, remote);

    if (reason) {
      set.skipped.push({ path: entry.path, reason });
      continue;
    }

    let action = /** @type {FileChange['action']} */ ('modify');

    if (entry.status === 'A') {
      action = 'add';
    } else if (entry.status === 'D') {
      action = 'delete';
    }

    set.changes.push({ path: entry.path, action });
  }

  return set;
};

/**
 * The mode a modified file gets when the job turned its execute bits on or
 * off: the remote's, with execute following each read bit, as `chmod +x`
 * does under a usual umask, or without any execute bit.
 *
 * @param {number} remote - The remote file's mode
 * @param {string} after - Its git mode in the job's commit
 * @returns {number} The mode
 */
const executeMode = (remote, after) =>
  after === EXECUTABLE_MODE
    ? remote | ((remote & 0o444) >> 2)
    : remote & ~0o111;

/**
 * Throws unless the bytes are those their blob id names: git reads an object
 * without checking it.
 *
 * @param {Buffer} content - The bytes git returned
 * @param {string} id - The blob id
 * @param {string} path - The file, for the message
 */
const assertBlob = (content, id, path) => {
  const actual = createHash(id.length === 40 ? 'sha1' : 'sha256')
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest('hex');

  if (actual !== id) {
    throw conflict(`${path} does not match its blob id, nothing was written`);
  }
};

/**
 * Reads the job's version of each added or modified file out of git into a
 * private folder, under flat names. A modified file is written over in
 * place and keeps its mode, unless the job turned execute on or off.
 *
 * @param {ApplyInput} input - The repository, the write and git
 * @param {string} dir - The folder
 * @param {Map<string, number>} modes - The remote's mode of each modified
 * file, where the transport can tell
 * @returns {Promise<WriteOp[]>} The operations, puts then deletes
 */
const stageFiles = async (input, dir, modes) => {
  const { git, repoDir, write } = input;
  const puts = write.changes.filter(change => change.action !== 'delete');
  const paths = puts.map(change => change.path);
  const after = await blobIds(git, repoDir, {
    commit: write.headCommit,
    paths,
  });
  const before = await blobIds(git, repoDir, {
    commit: write.baseCommit,
    paths,
  });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  /** @type {WriteOp[]} */
  const ops = [];

  for (const [index, change] of puts.entries()) {
    const blob = after.get(change.path);

    if (!blob) {
      continue;
    }

    const local = join(dir, String(index));
    const content = await git.blob(repoDir, blob.id);
    assertBlob(content, blob.id, change.path);
    // sftp and scp give a new remote file the local file's mode, less the
    // server's umask, as any upload would: the git mode keeps an
    // executable executable. A file that exists keeps its own.
    const fresh = blob.mode === EXECUTABLE_MODE ? 0o755 : 0o644;
    await writeFile(local, content, { mode: fresh, flag: 'wx' });
    await chmod(local, fresh);
    const remote = modes.get(change.path);
    const was = before.get(change.path)?.mode;

    ops.push({
      action: 'put',
      path: change.path,
      local,
      ...(remote === undefined || was === undefined || was === blob.mode
        ? {}
        : { mode: executeMode(remote, blob.mode) }),
    });
  }

  for (const change of write.changes) {
    if (change.action === 'delete') {
      ops.push({ action: 'delete', path: change.path });
    }
  }

  return ops;
};

/**
 * Writes an approved change set back to its remote. The remote is read again
 * first: a file changed there since the snapshot, or a link where the job
 * writes, is a conflict, and then nothing is written. Every file is written
 * over in place, so it keeps its owner, group, mode and ACLs, then the
 * deletes run; a failed upload deletes nothing, but can leave the files
 * before it written. Once `signal` aborts, it stops before writing.
 *
 * @param {ApplyInput} input - The remote, credentials, tools, git, the
 * snapshot repository and the approved write
 * @returns {Promise<ApplyResult>} Applied, or the conflicting paths
 */
export const applyWrite = async input => {
  const dir = await pullDir(input.home);

  try {
    const { tree, report } = await pullTree(input, dir);
    const kinds = await treeKinds(tree);
    const pulled = await pulledConflicts(input, { tree, kinds, report });

    if (pulled.length > 0) {
      return { state: 'conflict', conflicts: pulled };
    }

    const files = await writeRunFiles(
      input.home,
      input.remote,
      input.credentials
    );

    try {
      const op = {
        tools: input.tools,
        remote: input.remote,
        files,
        password: input.credentials.password,
      };
      const timeoutMs = syncOptions(input.sync).timeoutSec * SECOND_MS;
      const { conflicts, modes } = await remoteConflicts(op, {
        changes: input.write.changes,
        kinds,
        timeoutMs,
      });

      if (conflicts.length > 0) {
        return { state: 'conflict', conflicts };
      }

      const ops = await stageFiles(input, join(dir, 'out'), modes);
      // Another node may hold the lease and write the project by now.
      input.signal?.throwIfAborted();
      await transportOf(input.remote.kind).write(op, ops, timeoutMs);
    } finally {
      await files.dispose();
    }

    return { state: 'applied', conflicts: [] };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};
