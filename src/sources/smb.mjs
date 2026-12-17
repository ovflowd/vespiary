import { join } from 'node:path';

import { invalid } from '#core/errors.mjs';

import { PROBE_TIMEOUT_MS } from './constants.mjs';
import { parseSmbListing } from './listing.mjs';
import { checkPath, quoteCommandArg } from './names.mjs';
import { runTool } from './run.mjs';
import { extractTar } from './tar.mjs';
import { parentFolders, planWrite } from './write-plan.mjs';

/**
 * @import {
 *   ExtractLimits,
 *   ExtractReport,
 *   RemoteEntry,
 *   RemoteOp,
 *   Transport,
 *   WriteOp,
 * } from './types.d.ts'
 */

/**
 * The remote's root as a folder of its share, '' for the share's top.
 *
 * @param {{ root: string }} remote - The remote
 * @returns {string} The folder, without leading or trailing `/`
 */
const smbFolder = remote =>
  remote.root === '.' ? '' : remote.root.replaceAll(/^\/+|\/+$/gu, '');

/**
 * The smbclient arguments every call shares: the share, the authentication
 * file, SMB3 at least and the protection the remote asks for.
 *
 * @param {RemoteOp} op - The remote and its run files
 * @returns {string[]} The arguments
 */
const smbArgs = op => {
  const { remote, files } = op;

  if (!files.smbAuth) {
    throw invalid(`${remote.name} has no Samba credentials`);
  }

  if (!remote.share) {
    throw invalid(`${remote.name} names no share`);
  }

  const folder = smbFolder(remote);
  const root = folder ? ['-D', folder] : [];

  return [
    `//${remote.host}/${remote.share}`,
    '-p',
    String(remote.port ?? 445),
    '-A',
    files.smbAuth,
    '--option=client min protocol=SMB3',
    `--client-protection=${remote.protection}`,
    ...root,
  ];
};

/**
 * A relative path with Samba's separators.
 *
 * @param {string} path - A `/` path
 * @returns {string} The `\` path
 */
const smbPath = path => path.replaceAll('/', '\\');

/**
 * Whether smbclient's output reports an error other than an existing folder.
 *
 * @param {{ stdout: string, stderr: string, code: number | null }} result
 * - The run
 * @returns {boolean} True when something failed
 */
const smbFailed = result =>
  result.code !== 0 ||
  `${result.stdout}\n${result.stderr}`
    .split('\n')
    .some(
      line =>
        /NT_STATUS_/u.test(line) &&
        !/NT_STATUS_OBJECT_NAME_COLLISION/u.test(line)
    );

/**
 * Runs smbclient commands, read from its stdin one per line, so no command is
 * ever part of argv.
 *
 * @param {RemoteOp} op - The tools, the remote and the run files
 * @param {string[]} lines - The commands
 * @param {{ what: string, timeoutMs: number, lenient?: boolean }} call - What
 * it is for, its timeout, and whether a failed command is ignored
 * @returns {Promise<string>} smbclient's stdout
 */
const smbCommands = async (op, lines, call) => {
  const result = await runTool(op, op.tools.bin.smbclient, {
    args: smbArgs(op),
    env: { ...op.tools.env, LC_ALL: 'C' },
    input: `${lines.join('\n')}\nexit\n`,
    timeoutMs: call.timeoutMs,
    what: call.what,
    failed: call.lenient ? () => false : smbFailed,
  });

  return result.stdout;
};

/** Samba: smbclient, with tar mode for pulls. */
export const smb = /** @type {Transport} */ ({
  /**
   * Lists a folder under the remote's root.
   *
   * @param {RemoteOp} op - The tools, the remote and the run files
   * @param {string} path - A relative folder, '' for the root
   * @returns {Promise<RemoteEntry[]>} Its entries
   */
  async list(op, path) {
    const pattern = path ? `${smbPath(checkPath(path))}\\*` : '*';
    const out = await smbCommands(op, [`ls ${quoteCommandArg(pattern)}`], {
      what: 'listing',
      timeoutMs: PROBE_TIMEOUT_MS,
    });

    return parseSmbListing(out);
  },

  /**
   * Copies the remote's root into `dest`.
   *
   * @param {RemoteOp} op - The tools, the remote and the run files
   * @param {string} dest - A folder that does not exist yet
   * @param {ExtractLimits & { timeoutMs: number }} limits - Size, count and
   * time limits
   * @returns {Promise<ExtractReport | void>} What was skipped, where the
   * transport knows
   */
  async pull(op, dest, limits) {
    const tarFile = join(op.files.dir, 'pull.tar');
    await runTool(op, op.tools.bin.smbclient, {
      args: [...smbArgs(op), '-Tc', tarFile],
      env: { ...op.tools.env, LC_ALL: 'C' },
      timeoutMs: limits.timeoutMs,
      what: 'pull',
    });

    // smbclient names tar entries from the share's top, whatever folder
    // `-D` moved to.
    return extractTar(tarFile, dest, limits, { prefix: smbFolder(op.remote) });
  },

  /**
   * Nothing to tell: the server resolves links itself, inside the share,
   * and a share has no POSIX modes to keep.
   *
   * @returns {Promise<null>} No stats
   */
  async inspect() {
    return null;
  },

  /**
   * Writes every file to a temporary name, then renames them all into place
   * in a second call, then deletes in a third, so a failed put stops the
   * write before anything is replaced. A failure removes the temporary files
   * left.
   *
   * @param {RemoteOp} op - The tools, the remote and the run files
   * @param {WriteOp[]} ops - The puts and deletes
   * @param {number} timeoutMs - How long the whole write may take
   * @returns {Promise<void>}
   */
  async write(op, ops, timeoutMs) {
    const { puts, deletes } = planWrite(ops);
    const folders = parentFolders(puts.map(entry => entry.path)).map(
      folder => `mkdir ${quoteCommandArg(smbPath(folder))}`
    );

    // smbclient goes on after a failed command, so each step is a call of
    // its own that must succeed before the next one runs.
    try {
      if (puts.length > 0) {
        await smbCommands(
          op,
          [
            ...folders,
            ...puts.map(
              entry =>
                `put ${quoteCommandArg(entry.local ?? '')} ${quoteCommandArg(smbPath(entry.tmp))}`
            ),
          ],
          { what: 'write', timeoutMs }
        );
        await smbCommands(
          op,
          puts.map(
            entry =>
              `rename ${quoteCommandArg(smbPath(entry.tmp))} ${quoteCommandArg(smbPath(entry.path))} -f`
          ),
          { what: 'write', timeoutMs }
        );
      }
    } catch (error) {
      try {
        await smbCommands(
          op,
          puts.map(entry => `del ${quoteCommandArg(smbPath(entry.tmp))}`),
          { what: 'cleanup', timeoutMs: PROBE_TIMEOUT_MS, lenient: true }
        );
      } catch {
        // The write's own error says more; a temporary file may stay.
      }

      throw error;
    }

    if (deletes.length > 0) {
      await smbCommands(
        op,
        deletes.map(entry => `del ${quoteCommandArg(smbPath(entry.path))}`),
        { what: 'write', timeoutMs }
      );
    }
  },
});
