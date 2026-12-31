import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, lstat, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { syncDir } from '#core/atomic-write.mjs';
import { conflict } from '#core/errors.mjs';
import { isNotFound } from '#core/file-entry.mjs';

import { examples } from '../arguments.mjs';
import { responseError } from '../client.mjs';
import { BACKUP_FILE_MODE } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatBytes } from '../format.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, CommandContext, Io } from '../types.d.ts' */

/**
 * @typedef {object} SavedBackup
 * @property {string} path - Where it was written
 * @property {number} size - Its size in bytes
 * @property {string} sha256 - Its SHA-256, as the daemon sent it
 */

/**
 * The refusal to replace a file without `--force`.
 *
 * @param {string} path - The file
 * @returns {Error} The conflict
 */
const exists = path => conflict(`${path} exists: pass --force to replace it`);

/**
 * Refuses a file that exists, unless it may be replaced.
 *
 * @param {string} path - The file
 * @param {boolean} force - Whether to replace it
 * @returns {Promise<void>}
 */
const assertWritable = async (path, force) => {
  if (force) {
    return;
  }

  try {
    await lstat(path);
  } catch (error) {
    if (isNotFound(error)) {
      return;
    }

    throw error;
  }

  throw exists(path);
};

/**
 * Puts the finished copy at `path`. With `force` a rename replaces what is
 * there; without it a hard link refuses a file atomically, even one created
 * since the first check, and the temporary name is then removed.
 *
 * @param {string} tmp - The finished copy
 * @param {string} path - Where it goes
 * @param {boolean} force - Whether to replace a file there
 * @returns {Promise<void>}
 */
const putInPlace = async (tmp, path, force) => {
  if (force) {
    await rename(tmp, path);

    return;
  }

  try {
    await link(tmp, path);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EEXIST') {
      throw exists(path);
    }

    throw error;
  }

  await rm(tmp);
};

/**
 * Writes the response body to a new owner-only file, fsynced before it is
 * closed.
 *
 * @param {Response} response - The daemon's answer
 * @param {string} tmp - The file to create
 * @returns {Promise<string>} The SHA-256 of what was written
 */
const writeBody = async (response, tmp) => {
  const hash = createHash('sha256');

  await pipeline(
    Readable.fromWeb(/** @type {any} */ (response.body)),
    /**
     * Hashes each chunk on its way to the file.
     *
     * @param {AsyncIterable<Buffer>} source - The body
     * @yields {Buffer} The same chunks
     * @returns {AsyncGenerator<Buffer>} The chunks
     */
    async function* hashed(source) {
      for await (const chunk of source) {
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(tmp, { flags: 'wx', mode: BACKUP_FILE_MODE, flush: true })
  );

  return hash.digest('hex');
};

/**
 * Downloads a backup of the daemon's store to `path`, through a temporary
 * file next to it that takes its place only once complete and matching
 * the SHA-256 the daemon sent, so `path` is never a partial copy.
 *
 * @param {Client} client - The daemon
 * @param {string} path - Where the copy goes
 * @param {{ force: boolean }} options - Whether to replace a file there
 * @returns {Promise<SavedBackup>} What was written
 */
export const saveBackup = async (client, path, { force }) => {
  await assertWritable(path, force);

  const response = await client.send('GET', '/api/v1/backup', {
    headers: { accept: 'application/octet-stream' },
  });

  if (!response.ok || !response.body) {
    const error = await responseError(response, 'GET /backup');

    throw error;
  }

  const suffix = randomBytes(6).toString('hex');
  const tmp = join(dirname(path), `.${basename(path)}.${suffix}.tmp`);
  await using cleanup = new AsyncDisposableStack();

  cleanup.defer(() => rm(tmp, { force: true }));

  const sha256 = await writeBody(response, tmp);

  if (sha256 !== response.headers.get('x-vespiary-sha256')) {
    throw conflict('the backup does not match the SHA-256 the daemon sent');
  }

  await putInPlace(tmp, path, force);
  cleanup.move();
  await syncDir(dirname(path));

  const saved = await lstat(path);

  return { path, size: saved.size, sha256 };
};

/**
 * Says to save the key, once: it is printed to a terminal the first time, and
 * only named where the output may go to a log.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @returns {Promise<void>}
 */
const remindKey = async (ctx, client) => {
  // The backup is saved by now: a daemon that cannot tell, as an older one,
  // does not fail the command.
  const status = await client.get('/backups/status').catch(() => null);
  const key = status?.key;

  if (!key || key.shownAt !== null) {
    return;
  }

  if (!ctx.interactive || ctx.out.json) {
    ctx.out.warn(
      'save the key of your backups, without it they are lost: vespiary backup-key show'
    );

    return;
  }

  const shown = await client.post('/backups/key/show');
  ctx.out.line(
    `The key of your backups, shown once. Save it away from the backups: without it they are lost.\n\n  ${shown.key}\n\nTo read it again: vespiary backup-key show`
  );
};

/**
 * Registers `vespiary backup-key`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
const registerKeyCommands = (io, program) => {
  const group = program
    .command('backup-key')
    .description('the key that backups are encrypted with');
  const show = clientOptions(
    group.command('show').description('print the key, to save it')
  );
  const change = clientOptions(
    group
      .command('change')
      .description(
        'make a new key; backups made before open only with the old one'
      ),
    { yes: true }
  );

  examples(show, ['vespiary backup-key show']);
  examples(change, ['vespiary backup-key change']);

  bind(io, show, async ctx => {
    const client = await ctx.client();
    const shown = await client.post('/backups/key/show');

    ctx.out.result(shown, data => ctx.out.line(data.key));
  });

  bind(io, change, async ctx => {
    await ctx.confirm(
      'Make a new backup key? Backups made until now open only with the old key: keep it as long as you keep them.'
    );
    const client = await ctx.client();
    const made = await client.post('/backups/key/change');

    ctx.out.result(made, data =>
      ctx.out.success(
        `the backup key is changed (id ${data.id}). Save it: vespiary backup-key show`
      )
    );
  });
};

/**
 * Registers `vespiary backup <file>` and `vespiary backup-key`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerBackupCommand = (io, program) => {
  const command = program
    .command('backup')
    .argument('<file>', 'where to write the copy (mode 0600)')
    .option('--force', 'replace the file if it exists')
    .description(
      "copy the database through the daemon's own connection into one encrypted file, the only safe way while it runs"
    );

  examples(command, [
    'vespiary backup ~/vespiary-backup.vbak',
    'vespiary backup /var/backups/vespiary.vbak --force',
  ]);

  bind(io, clientOptions(command), async (ctx, file) => {
    const client = await ctx.client();
    const saved = await saveBackup(client, resolve(io.cwd, file), {
      force: Boolean(ctx.opts.force),
    });

    ctx.out.result(saved, data =>
      ctx.out.success(
        `saved ${data.path} (${formatBytes(data.size)}, sha256 ${data.sha256})`
      )
    );
    await remindKey(ctx, client);
  });

  registerKeyCommands(io, program);
};
