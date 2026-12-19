import { appendFile, mkdir } from 'node:fs/promises';

import { DAY_MS } from '#core/constants.mjs';
import { conflict, forbidden, invalid } from '#core/errors.mjs';

import {
  FILE_CHUNK_BYTES,
  MAX_LS_DEPTH,
  READABLE_MODES,
} from './constants.mjs';
import { pinChild } from './directory.mjs';
import { commitDrop, landDrop, writeChunk } from './drops.mjs';
import {
  acceptHold,
  holdDrop,
  listHolds,
  rejectHold,
  requireAllowedFetch,
} from './held.mjs';
import {
  describeRoot,
  resolveIn,
  rootFor,
  openRegular,
  sha256Of,
  shareState,
  spend,
  typeOf,
  walk,
} from './roots.mjs';

export { shareState, sha256File } from './roots.mjs';

/**
 * @import {
 *   FileEntry,
 *   FileHolds,
 *   FileShare,
 *   FileShareOptions,
 *   Hold,
 *   ShareState,
 *   SharedRoot,
 * } from './types.d.ts'
 */

/**
 * Appends a line to the node's own audit log; a failing log never fails the
 * op it records.
 *
 * @param {ShareState} state - The share
 * @param {Record<string, unknown>} entry - What happened
 * @returns {Promise<void>}
 */
const record = async (state, entry) => {
  const file = state.options.auditFile;

  try {
    await mkdir(state.paths.dirname(file), { recursive: true, mode: 0o700 });
    await appendFile(
      file,
      `${JSON.stringify({ at: state.clock.now(), ...entry })}\n`,
      { mode: 0o600 }
    );
  } catch (error) {
    state.options.log?.warn(
      { err: error },
      'could not write the files audit log'
    );
  }
};

/**
 * What this node shares: its roots with their modes and limits, and whether
 * each is usable. No absolute paths leave the node.
 *
 * @param {ShareState} state - The share
 * @returns {Promise<object>} The manifest
 */
const manifest = async state => {
  const enabled = await state.options.enabled();
  const roots = [];

  for (const configured of state.config.roots) {
    const { real: _real, ...root } = await describeRoot(state, configured);

    roots.push(root);
  }

  const day = Math.floor(state.clock.now() / DAY_MS);

  return {
    enabled,
    platform: state.platform,
    roots,
    limits: state.limits,
    usedToday: state.budget.day === day ? state.budget.bytes : 0,
  };
};

/**
 * Lets a fetch from a `read` root go on only once the person on the node
 * allowed it, when the node's config asks them.
 *
 * @param {ShareState} state - The share
 * @param {SharedRoot} root - The root
 * @param {{ rel: string, size: number, mtime: number }} file - The file
 * @returns {Promise<void>}
 */
const allowedFetch = async (state, root, file) => {
  if (root.mode === 'read' && state.confirm.fetches) {
    await requireAllowedFetch(state, { root: root.name, ...file });
  }
};

/**
 * Lists a folder in a root.
 *
 * @param {ShareState} state - The share
 * @param {{ root: string, path?: string, depth?: number }} params - The root,
 * the folder and how deep to go
 * @returns {Promise<{ root: string, path: string, entries: FileEntry[], truncated: boolean }>}
 * The entries and whether the list was cut
 */
const listFolder = async (state, params) => {
  const root = await rootFor(state, params.root, null);
  await using stack = new AsyncDisposableStack();
  const target = await resolveIn(state, root, params.path ?? '', stack);
  const { info } = target;

  if (!info.isDirectory()) {
    throw invalid(`${root.name}:${target.rel} is not a folder`);
  }

  /** @type {FileEntry[]} */
  const entries = [];
  let dir = target.real;
  if (!target.atRoot) {
    dir = await pinChild(stack, dir, info);
  }
  const complete = await walk(state, {
    dir,
    rel: target.rel,
    depth: Math.min(params.depth ?? 1, MAX_LS_DEPTH),
    entries,
  });

  return { root: root.name, path: target.rel, entries, truncated: !complete };
};

/**
 * Describes one entry in a root, with its sha256 when asked for.
 *
 * @param {ShareState} state - The share
 * @param {{ root: string, path: string, hash?: boolean }} params - The root,
 * the path and whether to hash
 * @returns {Promise<Record<string, unknown> & { path: string }>} Type, size,
 * mtime and the hash
 */
const statEntry = async (state, params) => {
  const root = await rootFor(state, params.root, null);
  await using stack = new AsyncDisposableStack();
  const target = await resolveIn(state, root, params.path, stack);
  const { info } = target;
  const type = typeOf(info);
  let sha256 = null;

  if (params.hash && type === 'file' && info.size <= root.maxFileBytes) {
    await using file = await openRegular(target.real, info);
    // A hash is what a fetch is approved for, so it waits for the person on
    // the node too: they allow it before anyone on the primary is asked.
    await allowedFetch(state, root, {
      rel: target.rel,
      size: info.size,
      mtime: info.mtimeMs,
    });
    sha256 = await sha256Of(file);
  }

  return {
    root: root.name,
    path: target.rel,
    mode: root.mode,
    type,
    size: info.size,
    mtime: info.mtimeMs,
    maxFileBytes: root.maxFileBytes,
    sha256,
  };
};

/**
 * Reads one chunk of a file from a `read` or `outbox` root. The file is
 * opened without following a link swapped in after the path was checked.
 *
 * @param {ShareState} state - The share
 * @param {{ root: string, path: string, offset: number, length?: number }}
 * params - The root, the path, where to start and how much
 * @returns {Promise<{ data: string, size: number, eof: boolean, rel: string }>}
 * The bytes as base64, the file's size and whether this was the end
 */
const readChunk = async (state, params) => {
  const root = await rootFor(state, params.root, READABLE_MODES);
  await using stack = new AsyncDisposableStack();
  const target = await resolveIn(state, root, params.path, stack);
  const { info } = target;

  // Windows refuses to open a folder with its own error, so ask first.
  if (!info.isFile()) {
    throw forbidden('not a regular file');
  }

  await using handle = await openRegular(target.real, info);
  if (info.size > root.maxFileBytes) {
    throw conflict(`${root.name}:${target.rel} is larger than the root allows`);
  }

  await allowedFetch(state, root, {
    rel: target.rel,
    size: info.size,
    mtime: info.mtimeMs,
  });

  const wanted = params.length ?? FILE_CHUNK_BYTES;
  const length = Math.max(
    0,
    Math.min(wanted, FILE_CHUNK_BYTES, info.size - params.offset)
  );

  spend(state, length);

  const buffer = Buffer.alloc(length);
  const read = await handle.read(buffer, 0, length, params.offset);

  return {
    data: buffer.subarray(0, read.bytesRead).toString('base64'),
    size: info.size,
    eof: params.offset + read.bytesRead >= info.size,
    rel: target.rel,
  };
};

/**
 * Serves the folders a node's own config shares: the ceiling for anything
 * the primary or the orchestrator asks. Pure Node APIs only, so the same
 * code runs on Linux, macOS and Windows. Every op names a root and a path
 * relative to it; the path is checked before the filesystem is asked, then
 * resolved (symlinks and junctions included) and checked again. Every op
 * the node serves goes to its own audit log.
 *
 * @param {FileShareOptions} options - The config, the user's home, staging
 * and audit paths, Vespiary's own paths and the capability check
 * @param {ShareState} [state] - Its state, when the holds share it
 * @returns {FileShare} The share's tunnel handlers
 */
export const createFileShare = (options, state = shareState(options)) => {
  /**
   * Runs an op once file sharing is on, and records it.
   *
   * @template T
   * @param {string} op - The op, for the audit log
   * @param {Record<string, unknown>} params - Its parameters
   * @param {(state: ShareState, params: any) => Promise<T>} run - The op
   * @returns {Promise<T>} Its answer
   */
  const served = async (op, params, run) => {
    const enabled = await options.enabled();

    if (!enabled) {
      await record(state, { op, root: params.root, result: 'off' });

      throw forbidden('file sharing is off on this node');
    }

    try {
      const answer = await run(state, params);

      if (params.offset === undefined || params.offset === 0) {
        await record(state, { op, ...auditFields(params, answer) });
      }

      return answer;
    } catch (error) {
      await record(state, {
        op,
        root: params.root,
        path: params.path ?? params.name,
        result: /** @type {any} */ (error)?.code ?? 'error',
      });

      throw error;
    }
  };

  /**
   * Reads a chunk, without the relative path the audit log wanted.
   *
   * @param {any} params - The read's parameters
   * @returns {Promise<object>} The chunk
   */
  const read = async params => {
    const { rel: _rel, ...chunk } = await served('read', params, readChunk);

    return chunk;
  };

  return {
    /**
     * What this node shares.
     *
     * @returns {Promise<object>} The manifest
     */
    'files.roots': () => manifest(state),

    /**
     * Lists a folder.
     *
     * @param {any} params - The root, the folder and the depth
     * @returns {Promise<object>} The entries
     */
    'files.ls': params => served('ls', params, listFolder),

    /**
     * Describes an entry.
     *
     * @param {any} params - The root, the path and whether to hash
     * @returns {Promise<object>} The entry
     */
    'files.stat': params => served('stat', params, statEntry),
    'files.read': read,

    /**
     * Stages a chunk of a drop.
     *
     * @param {any} params - The inbox, the drop and the chunk
     * @returns {Promise<object>} The bytes staged
     */
    'files.write': params => served('write', params, writeChunk),

    /**
     * Lands a staged drop.
     *
     * @param {any} params - The inbox, the drop, its name and hash
     * @returns {Promise<object>} The name it got
     */
    'files.commit': params =>
      served('put', params, (current, commit) =>
        commitDrop(current, commit, current.confirm.drops ? holdDrop : landDrop)
      ),
  };
};

/**
 * The person on the node's side of the share: the drops and fetches that
 * wait for them, to accept or reject. Never a tunnel op, so the primary can
 * neither see nor answer them: only this node's own API, CLI and dashboard
 * reach them.
 *
 * @param {ShareState} state - The share's state
 * @returns {FileHolds} The holds
 */
export const createFileHolds = state => ({
  /**
   * What waits for the person on this node.
   *
   * @returns {Promise<Hold[]>} The holds, oldest first
   */
  list: () => listHolds(state),

  /**
   * Lands a held drop or allows a held fetch, while sharing is on.
   *
   * @param {string} id - The hold
   * @returns {Promise<Record<string, unknown>>} What it became
   */
  async accept(id) {
    const enabled = await state.options.enabled();

    if (!enabled) {
      throw forbidden('file sharing is off on this node');
    }

    const accepted = await acceptHold(state, id);

    await record(state, { op: 'accept', ...auditFields(accepted, accepted) });

    return accepted;
  },

  /**
   * Deletes a held drop or refuses a held fetch.
   *
   * @param {string} id - The hold
   * @returns {Promise<Hold>} The hold that went
   */
  async reject(id) {
    const hold = await rejectHold(state, id);

    await record(state, {
      op: 'reject',
      root: hold.root,
      path: hold.path,
      size: hold.size,
      result: 'rejected',
    });

    return hold;
  },
});

/**
 * What the audit log keeps of an op: where, how much and the hash, never
 * the bytes.
 *
 * @param {Record<string, unknown>} params - The op's parameters
 * @param {any} answer - Its answer
 * @returns {Record<string, unknown>} The fields
 */
const auditFields = (params, answer) => ({
  root: params.root,
  path: answer?.rel ?? answer?.path ?? answer?.name ?? params.path,
  size: answer?.size,
  sha256: answer?.sha256 ?? undefined,
  result: answer?.held ? 'held' : 'ok',
});
