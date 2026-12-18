import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import { fileTypeFromFile } from 'file-type';

import { conflict, forbidden, invalid } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';

import { FILE_CHUNK_BYTES, MAX_FILE_BYTES } from './constants.mjs';
import { sha256File } from './roots.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { AskNode } from './types.d.ts' */

/**
 * A name safe to keep on the primary's disk: the base name a node gave,
 * with anything outside a plain set of characters replaced.
 *
 * @param {string} name - The name the node gave
 * @returns {string} The safe name, at most 100 characters
 */
export const safeName = name => {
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
 * @param {import('node:fs/promises').FileHandle} handle - Where to write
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

    await handle.write(bytes);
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

  const dir = join(ctx.paths.files, 'nodes', node.nodeId);
  const name = `${ctx.clock.now()}-${safeName(info.path)}`;
  const part = join(dir, `.${name}.part`);

  await mkdir(dir, { recursive: true, mode: 0o700 });

  const handle = await open(part, 'wx', 0o600);
  let got;

  try {
    got = await pull(node.ask, { ...params, size: info.size }, handle);
  } catch (error) {
    await rm(part, { force: true });

    throw error;
  } finally {
    await handle.close();
  }

  if (got.sha256 !== info.sha256 || got.size !== info.size) {
    await rm(part, { force: true });

    throw conflict('the fetched file does not match its sha256');
  }

  const path = join(dir, name);

  await rename(part, path);

  const type = await fileTypeFromFile(path);

  return { path, name, ...got, type: type?.mime ?? null };
};

/**
 * Copies a file the orchestrator may send into the staging folder, so the
 * bytes a human approves are the bytes that go out. Only regular files
 * under `$VESPIARY_HOME/files` (chat attachments, `outgoing/`, earlier
 * fetches) qualify: never the store, the key or a job's files.
 *
 * @param {Pick<ModuleContext, 'paths'>} ctx - The module context
 * @param {string} source - The file, absolute or relative to `files/`
 * @returns {Promise<{ size: number, sha256: string, name: string }>} The
 * staged copy
 */
export const stageSource = async (ctx, source) => {
  const filesDir = await realpath(ctx.paths.files);
  const wanted = resolve(filesDir, source);
  const link = await lstat(wanted).catch(() => null);

  if (!link?.isFile()) {
    throw invalid(`${source} is not a regular file under files/`);
  }

  const real = await realpath(wanted);
  const rel = relative(filesDir, real);

  if (
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.split(sep)[0] === 'staging'
  ) {
    throw forbidden(`${source} is not a file Vespiary may send`);
  }

  if (link.size > MAX_FILE_BYTES) {
    throw conflict(`${source} is too large`);
  }

  const sha256 = await sha256File(real);
  const dir = stagingDir(ctx);

  await mkdir(dir, { recursive: true, mode: 0o700 });
  await rm(join(dir, sha256), { force: true });
  await copyFile(real, join(dir, sha256));

  return { size: link.size, sha256, name: basename(real) };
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
  const dir = stagingDir(ctx);

  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, sha256), bytes, { mode: 0o600 });

  return { size: bytes.length, sha256 };
};

/**
 * Sends a staged file's chunks to a node, which stages them under the
 * drop's id.
 *
 * @param {AskNode} ask - Asks the node
 * @param {{ root: string, upload: string, staged: string }} drop - The
 * inbox, the drop's id and the staged file
 * @returns {Promise<number>} The bytes sent
 */
const push = async (ask, drop) => {
  const opened = await open(drop.staged, constants.O_RDONLY);

  try {
    const { size } = await opened.stat();
    const buffer = Buffer.alloc(Math.min(FILE_CHUNK_BYTES, size));
    let offset = 0;

    do {
      const { bytesRead } = await opened.read(buffer, 0, buffer.length, offset);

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
  } finally {
    await opened.close();
  }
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

  const staged = params.staged ?? join(stagingDir(ctx), params.sha256);
  const current = await sha256File(staged).catch(() => null);

  if (current !== params.sha256) {
    throw conflict('the file to send is no longer staged as approved');
  }

  const upload = randomToken(16);
  const size = await push(ask, { root: params.root, upload, staged });
  const landed = await ask('files.commit', {
    root: params.root,
    upload,
    name: params.name,
    size,
    sha256: params.sha256,
  });

  await rm(staged, { force: true });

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
  const staged = join(stagingDir(ctx), drop.sha256);
  const current = await sha256File(staged).catch(() => null);

  if (current !== drop.sha256) {
    throw conflict('the file to send is no longer staged as approved');
  }

  const path = queuedFile(ctx, drop.id);
  const info = await lstat(staged);

  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await copyFile(staged, path);
  await rm(staged, { force: true });

  return { path, size: info.size };
};

/**
 * Where a queued drop's bytes wait.
 *
 * @param {Pick<ModuleContext, 'paths'>} ctx - The module context
 * @param {string} id - The queued drop
 * @returns {string} The path
 */
export const queuedFile = (ctx, id) =>
  join(ctx.paths.files, 'staging', 'queued', id);
