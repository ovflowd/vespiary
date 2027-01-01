import { createHash } from 'node:crypto';
import { lstat, open, realpath, rm, writeFile } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

import { conflict, forbidden, invalid } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';

import { FILE_CHUNK_BYTES, MAX_FILE_BYTES } from './constants.mjs';
import { checkDirectory, pinDirectory } from './directory.mjs';
import { copyHashed, removeCreated } from './drops.mjs';
import { openRegular, sha256Of } from './roots.mjs';

/** @import { FileHandle } from 'node:fs/promises' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { AskNode } from './types.d.ts' */

/**
 * A name safe to keep on the primary's disk: the base name a node gave,
 * with anything outside a plain set of characters replaced.
 *
 * @param {string} name - The name the node gave
 * @returns {string} The safe name, at most 100 characters
 */
const safeName = name => {
  const cleaned = basename(name)
    .replaceAll(/[^A-Za-z0-9._ -]/g, '_')
    .replace(/^\.+/, '_')
    .slice(-100);

  return cleaned || 'file';
};

/**
 * Where the primary stages what it sends to nodes.
 *
 * @param {Pick<ModuleContext, 'paths'>} ctx - The module context
 * @returns {string} The folder
 */
const stagingDir = ctx => join(ctx.paths.files, 'staging', 'puts');

/**
 * Reads a file from a node chunk by chunk into an open file, hashing as it
 * goes.
 *
 * @param {AskNode} ask - Asks the node
 * @param {{ root: string, path: string, size: number }} file - The file
 * and the size the node gave
 * @param {FileHandle} handle - Where to write
 * @returns {Promise<{ size: number, sha256: string }>} What arrived
 */
const pull = async (ask, file, handle) => {
  const hash = createHash('sha256');
  let size = 0;

  for (let eof = false; !eof;) {
    const piece = await ask('files.read', {
      root: file.root,
      path: file.path,
      offset: size,
      length: FILE_CHUNK_BYTES,
    });
    const bytes = Buffer.from(piece.data, 'base64');

    size += bytes.length;

    // Checked before writing: never more than the size the node claimed,
    // which the caller bounded, reaches the disk.
    if (size > file.size) {
      throw conflict('the file grew while it was fetched');
    }

    await handle.writeFile(bytes);
    hash.update(bytes);
    eof = piece.eof || bytes.length === 0;
  }

  return { size, sha256: hash.digest('hex') };
};

/**
 * Copies a file from a node to `files/nodes/<node>/` and checks it against
 * the sha256 the node gave (or the one an approval was granted for). The
 * file is untrusted data.
 *
 * @param {Pick<ModuleContext, 'paths' | 'clock'>} ctx - The module context
 * @param {{ nodeId: string, ask: AskNode }} node - The node and how to ask it
 * @param {{ root: string, path: string, sha256?: string | null }} params
 * - The file and the sha256 it must have, if one is known
 * @returns {Promise<{ path: string, name: string, size: number, sha256: string, type: string | null }>}
 * Where it was saved and what it is
 */
export const fetchFile = async (ctx, node, params) => {
  const info = await node.ask('files.stat', {
    root: params.root,
    path: params.path,
    hash: true,
  });

  if (info.type !== 'file' || !info.sha256) {
    throw invalid(`${params.root}:${params.path} is not a file to fetch`);
  }

  if (params.sha256 && params.sha256 !== info.sha256) {
    throw conflict('the file changed since it was approved');
  }

  // The node's word bounds what is written here: a node claiming a huge
  // size could otherwise stream until the primary's disk is full.
  if (info.size > Math.min(info.maxFileBytes, MAX_FILE_BYTES)) {
    throw conflict(`${params.root}:${params.path} is too large to fetch`);
  }

  if (!/^[A-Za-z0-9_-]+$/.test(node.nodeId)) {
    throw invalid('invalid node id');
  }
  const dir = join(ctx.paths.files, 'nodes', node.nodeId);
  const name = `${ctx.clock.now()}-${safeName(info.path)}`;
  await using stack = new AsyncDisposableStack();
  const pinned = await pinDirectory(stack, dir, true);
  const path = join(pinned, name);
  await checkDirectory(pinned);
  await using handle = await open(path, 'wx+', 0o600);
  try {
    const got = await pull(node.ask, { ...params, size: info.size }, handle);
    if (got.sha256 !== info.sha256 || got.size !== info.size) {
      throw conflict('the fetched file does not match its sha256');
    }
    const prefix = Buffer.alloc(Math.min(got.size, 8192));
    await handle.read(prefix, 0, prefix.length, 0);
    // Loaded here: every `vespiary` command would pay for it otherwise.
    const { fileTypeFromBuffer } = await import('file-type');
    const type = await fileTypeFromBuffer(prefix);
    return { path: join(dir, name), name, ...got, type: type?.mime ?? null };
  } catch (error) {
    await removeCreated(handle, path);
    throw error;
  }
};

/**
 * Opens and verifies the same descriptor the caller will consume.
 *
 * @param {string} path - Staged path
 * @param {string} digest - Approved sha256
 * @returns {Promise<FileHandle>} Owned handle
 */
const verifiedAt = async (path, digest) => {
  await using stack = new AsyncDisposableStack();
  await checkDirectory(dirname(path));
  const opened = await openRegular(path).catch(() => null);
  const handle = stack.use(opened);
  if (handle) {
    const actual = await sha256Of(handle);
    if (actual === digest) {
      stack.move();
      return handle;
    }
  }
  throw conflict('the file to send is no longer staged as approved');
};

/**
 * Reopens a saved fetch for streaming, retaining only the verified file.
 *
 * @param {string} path - Local destination of the fetch
 * @param {string} digest - Expected content
 * @returns {Promise<FileHandle>} Owned handle
 */
export const verifiedFile = async (path, digest) => {
  await using stack = new AsyncDisposableStack();
  const parent = await pinDirectory(stack, dirname(path));
  const handle = await verifiedAt(join(parent, basename(path)), digest);
  return handle;
};

/**
 * Creates a copy exclusively and checks the bytes actually written.
 *
 * @param {FileHandle} source - Open source
 * @param {string} path - New file
 * @param {string} digest - Expected content
 */
const copyExclusive = async (source, path, digest) => {
  await using target = await open(path, 'wx', 0o600);
  try {
    const actual = await copyHashed(source, target);
    if (actual !== digest) {
      throw conflict('file changed during copy');
    }
  } catch (error) {
    await removeCreated(target, path);
    throw error;
  }
};

/**
 * Copies a file the orchestrator may send into the staging folder, so the
 * bytes a human approves are the bytes that go out. Only regular files
 * under `$VESPIARY_HOME/files` (chat attachments, `outgoing/`, earlier
 * fetches) qualify: never the store, the key or a job's files.
 *
 * @param {Pick<ModuleContext, 'paths'>} ctx - The module context
 * @param {string} source - The file, absolute or relative to `files/`
 * @param {(path: string) => Promise<void>} [admit] - Throws to refuse the
 * file, before it is read
 * @returns {Promise<{ size: number, sha256: string, name: string, path: string }>}
 * The staged copy, and where the file is
 */
export const stageSource = async (ctx, source, admit) => {
  const filesDir = await realpath(ctx.paths.files);
  const wanted = resolve(filesDir, source);
  const rel = relative(filesDir, wanted);
  if (
    !rel ||
    isAbsolute(rel) ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.split(sep)[0]?.toLowerCase() === 'staging'
  ) {
    throw forbidden(`${source} is not a file Vespiary may send`);
  }
  await using stack = new AsyncDisposableStack();
  const parent = await pinDirectory(stack, dirname(wanted));
  const real = join(parent, basename(wanted));
  const link = await lstat(real).catch(() => null);
  if (!link?.isFile()) {
    throw invalid(`${source} is not a regular file under files/`);
  }

  if (link.size > MAX_FILE_BYTES) {
    throw conflict(`${source} is too large`);
  }

  const file = join(ctx.paths.files, rel);
  await admit?.(file);

  await using handle = await openRegular(real, link);
  const sha256 = await sha256Of(handle);
  const dir = await pinDirectory(stack, stagingDir(ctx), true);
  await stageOnce(join(dir, sha256), sha256, path =>
    copyExclusive(handle, path, sha256)
  );

  return { size: link.size, sha256, name: basename(real), path: file };
};

/**
 * Only reuse a previous staging if its contents still match.
 *
 * @param {string} path - Destination
 * @param {string} digest - Expected content
 * @param {(path:string)=>Promise<void>} create - Exclusive write
 */
const stageOnce = async (path, digest, create) => {
  try {
    await checkDirectory(dirname(path));
    await create(path);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') {
      throw error;
    }
    const existing = await verifiedAt(path, digest);
    await existing.close();
  }
};

/**
 * Stages bytes an admin uploaded.
 *
 * @param {Pick<ModuleContext, 'paths'>} ctx - The module context
 * @param {Buffer} bytes - The file's content
 * @returns {Promise<{ size: number, sha256: string }>} The staged copy
 */
export const stageBytes = async (ctx, bytes) => {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await using stack = new AsyncDisposableStack();
  const dir = await pinDirectory(stack, stagingDir(ctx), true);
  await stageOnce(join(dir, sha256), sha256, path =>
    writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
  );

  return { size: bytes.length, sha256 };
};

/**
 * Deletes a staged copy that is not sent now; one already sent or queued is
 * gone.
 *
 * @param {Pick<ModuleContext, 'paths'>} ctx - The module context
 * @param {string} sha256 - The staged content
 * @returns {Promise<void>}
 */
export const unstage = async (ctx, sha256) => {
  await using stack = new AsyncDisposableStack();
  const dir = await pinDirectory(stack, stagingDir(ctx));

  await rm(join(dir, sha256), { force: true });
};

/**
 * Sends a staged file's chunks to a node, which stages them under the
 * drop's id.
 *
 * @param {AskNode} ask - Asks the node
 * @param {{ root: string, upload: string, opened: FileHandle }} drop - The
 * inbox, the drop's id and the staged file
 * @returns {Promise<number>} The bytes sent
 */
const push = async (ask, drop) => {
  const { opened } = drop;
  const { size } = await opened.stat();
  const buffer = Buffer.alloc(Math.min(FILE_CHUNK_BYTES, size));
  let offset = 0;

  do {
    const { bytesRead } = await opened.read(
      buffer,
      0,
      Math.min(buffer.length, size - offset),
      offset
    );

    await ask('files.write', {
      root: drop.root,
      upload: drop.upload,
      offset,
      size,
      data: buffer.subarray(0, bytesRead).toString('base64'),
    });
    offset += bytesRead;

    if (bytesRead === 0) {
      break;
    }
  } while (offset < size);

  return size;
};

/**
 * Drops a staged file into a node's inbox root; the node checks the sha256
 * and creates a new file, never overwriting one, or holds it for the person
 * on the node.
 *
 * @param {Pick<ModuleContext, 'paths'>} ctx - The module context
 * @param {AskNode} ask - Asks the node
 * @param {{ root: string, name: string, sha256: string, staged?: string }}
 * params - The inbox, the name, the staged file's sha256, and where it is
 * staged when not under its sha256 (a queued drop)
 * @returns {Promise<any>} The name the node gave it, its size and sha256
 */
export const putFile = async (ctx, ask, params) => {
  if (!/^[0-9a-f]{64}$/.test(params.sha256)) {
    throw invalid('bad sha256');
  }

  await using stack = new AsyncDisposableStack();
  const source = params.staged ?? join(stagingDir(ctx), params.sha256);
  const dir = await pinDirectory(stack, dirname(source));
  const staged = join(dir, basename(source));
  await using opened = await verifiedAt(staged, params.sha256);
  const upload = randomToken(16);
  const size = await push(ask, { root: params.root, upload, opened });
  const landed = await ask('files.commit', {
    root: params.root,
    upload,
    name: params.name,
    size,
    sha256: params.sha256,
  });

  await removeCreated(opened, staged);

  return landed;
};

/**
 * Moves a staged file out of the way of later stagings of the same content,
 * for a drop that waits in the queue.
 *
 * @param {Pick<ModuleContext, 'paths'>} ctx - The module context
 * @param {{ sha256: string, id: string }} drop - The staged content and the
 * queued drop's id
 * @returns {Promise<{ path: string, size: number }>} Where it waits
 */
export const keepStaged = async (ctx, drop) => {
  await using stack = new AsyncDisposableStack();
  if (!/^[0-9a-f]{64}$/.test(drop.sha256)) {
    throw invalid('bad sha256');
  }
  const dir = await pinDirectory(stack, stagingDir(ctx));
  const staged = join(dir, drop.sha256);
  await using opened = await verifiedAt(staged, drop.sha256);
  const path = queuedFile(ctx, drop.id);
  const info = await opened.stat();
  const queued = await pinDirectory(stack, dirname(path), true);
  await copyExclusive(opened, join(queued, basename(path)), drop.sha256);
  await removeCreated(opened, staged);

  return { path, size: info.size };
};

/**
 * Where a queued drop's bytes wait.
 *
 * @param {Pick<ModuleContext, 'paths'>} ctx - The module context
 * @param {string} id - The queued drop
 * @returns {string} The path
 */
export const queuedFile = (ctx, id) => {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw invalid('invalid queued drop id');
  }
  return join(ctx.paths.files, 'staging', 'queued', id);
};
