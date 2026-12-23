/**
 * Files of a checkout that the daemon reads or writes itself. Processes of the
 * agent user can rename and replace everything in a checkout at any time, so a
 * path that was checked can lead elsewhere the next time it is used. On Linux
 * each folder is therefore opened once, without following a link, and what is
 * in it is reached through the open folder. macOS and Windows have no agent
 * user and no such paths: there the folders are checked by path.
 */
import { randomUUID } from 'node:crypto';
import { open, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { buffer } from 'node:stream/consumers';

import { pinChild, pinDirectory } from '#cluster/files/directory.mjs';
import { openRegular } from '#cluster/files/roots.mjs';
import { conflict, forbidden } from '#core/errors.mjs';

/**
 * Opens a folder of a checkout and every folder on the way. Only those above
 * the checkout may be links.
 *
 * @param {AsyncDisposableStack} stack - How long the folders stay open
 * @param {string} root - The checkout
 * @param {string} folder - The folder, relative to it
 * @returns {Promise<string>} Where to reach the folder until then
 */
export const pinFolder = async (stack, root, folder) => {
  const top = resolve(root);
  const wanted = resolve(top, folder);
  if (wanted !== top && !wanted.startsWith(top + sep)) {
    throw forbidden('outside the checkout');
  }
  const above = await realpath(dirname(top));
  let dir = await pinDirectory(stack, above);
  const below = wanted.slice(top.length).split(sep).filter(Boolean);
  for (const name of [basename(top), ...below]) {
    dir = await pinChild(stack, join(dir, name));
  }
  return dir;
};

/**
 * Reads a file in a pinned folder once, through one descriptor. Refuses links,
 * a second name of a file from elsewhere, and anything but a regular file.
 *
 * @param {string} path - The file in its pinned folder
 * @param {number} maxBytes - The largest file to read
 * @returns {Promise<{ bytes: Buffer, mode: number }>} Its contents and mode
 */
export const readPinned = async (path, maxBytes) => {
  await using handle = await openRegular(path);
  const { mode, nlink, size } = await handle.stat();
  if (nlink !== 1) {
    throw forbidden('file has another name');
  }
  if (size > maxBytes) {
    throw conflict(`file is larger than ${maxBytes} bytes`);
  }
  // One byte more than expected shows a file that grew.
  const bytes = await buffer(
    handle.createReadStream({ start: 0, end: size, autoClose: false })
  );
  if (bytes.length !== size) {
    throw conflict('file changed while reading');
  }
  return { bytes, mode };
};

/**
 * Puts a new file in the place of one in a pinned folder, so nothing is written
 * to what the name leads to by now.
 *
 * @param {string} path - The file in its pinned folder
 * @param {string} text - The new contents
 * @param {number} mode - The mode of the file it replaces
 * @returns {Promise<void>}
 */
export const replacePinned = async (path, text, mode) => {
  const fresh = join(dirname(path), `.vespiary-${randomUUID()}`);
  await using cleanup = new AsyncDisposableStack();
  {
    await using handle = await open(fresh, 'wx', 0o600);
    cleanup.defer(async () => {
      await rm(fresh, { force: true }).catch(() => {});
    });
    await handle.writeFile(text);
    // The new file belongs to the daemon's user, so it never gets setuid.
    await handle.chmod(mode & 0o777);
  }
  await rename(fresh, path);
  cleanup.move();
};
