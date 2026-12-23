import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { invalid, unavailable } from '#core/errors.mjs';
import { formatHost } from '#core/net.mjs';

import { INSPECT_BATCH, PROBE_TIMEOUT_MS } from './constants.mjs';
import { parseLongLines, parseLongListing, sftpName } from './listing.mjs';
import { joinRemote, quoteCommandArg, quoteShellArg } from './names.mjs';
import { runTool } from './run.mjs';
import { smb } from './smb.mjs';
import { sshEnv, sshOptions } from './ssh.mjs';
import { extractTar } from './tar.mjs';
import {
  folderOf,
  octal,
  parentFolders,
  pick,
  splitWrite,
} from './write-plan.mjs';

/**
 * @import {
 *   ExtractLimits,
 *   ExtractReport,
 *   RemoteEntry,
 *   RemoteOp,
 *   RemoteStat,
 *   RunToolOptions,
 *   Transport,
 *   WriteOp,
 * } from './types.d.ts'
 */

/**
 * Runs an sftp batch file against the remote.
 *
 * @param {RemoteOp} op - The tools, the remote and the run files
 * @param {string[]} lines - Batch commands
 * @param {{ what: string, timeoutMs: number, watch?: RunToolOptions['watch'] }}
 * call - What it is for, its timeout, and what a pull writes
 * @returns {Promise<string>} sftp's stdout
 */
const sftpBatch = async (op, lines, call) => {
  const batch = join(op.files.dir, `batch-${randomBytes(4).toString('hex')}`);
  await writeFile(batch, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
  const result = await runTool(op, op.tools.bin.sftp, {
    // The options come before `-b`: sftp turns `-b` into `-obatchmode yes`,
    // and ssh keeps the first value of an option, so a password login's
    // `BatchMode=no` must be seen first or the askpass helper never runs.
    args: [
      ...sshOptions(op.remote, op.files),
      '-b',
      batch,
      '--',
      formatHost(op.remote.host),
    ],
    env: sshEnv(op.tools, op.files),
    timeoutMs: call.timeoutMs,
    what: call.what,
    watch: call.watch,
  });

  return result.stdout;
};

/** SFTP: listings, pulls and writes as sftp batch files. */
const sftp = /** @type {Transport} */ ({
  /**
   * Lists a folder under the remote's root.
   *
   * @param {RemoteOp} op - The tools, the remote and the run files
   * @param {string} path - A relative folder, '' for the root
   * @returns {Promise<RemoteEntry[]>} Its entries
   */
  async list(op, path) {
    const out = await sftpBatch(
      op,
      [`ls -la ${quoteCommandArg(joinRemote(op.remote.root, path))}`],
      { what: 'listing', timeoutMs: PROBE_TIMEOUT_MS }
    );

    return parseLongListing(out, sftpName);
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
    await sftpBatch(
      op,
      [`get -r ${quoteCommandArg(op.remote.root)} ${quoteCommandArg(dest)}`],
      {
        what: 'pull',
        timeoutMs: limits.timeoutMs,
        watch: { path: dest, tar: false, limits },
      }
    );
  },

  /**
   * What each path is, from listings of the folders they are in: the
   * listing shows a link as a link, where `ls` of the path itself would list
   * the folder it points to. Every folder asked about was in the pull, so a
   * listing that shows nothing, not even `.`, failed: the paths in it are
   * then `other`, which no check takes for absent.
   *
   * @param {RemoteOp} op - The tools, the remote and the run files
   * @param {string[]} paths - Relative paths
   * @param {number} timeoutMs - How long it may take
   * @returns {Promise<Map<string, RemoteStat>>} The paths that exist
   */
  async inspect(op, paths, timeoutMs) {
    const folders = [...new Set(paths.map(folderOf))];
    // `-n` has sftp print each line itself, with numeric ids, rather than
    // pass on the server's own format. `-`: a folder that is gone lists
    // nothing rather than ending the batch.
    const out = await sftpBatch(
      op,
      folders.map(
        folder =>
          `-ls -lan ${quoteCommandArg(joinRemote(op.remote.root, folder))}`
      ),
      { what: 'check', timeoutMs }
    );
    // Each listing follows the command sftp echoes for it.
    const listings = out.split(/^sftp> .*$/mu).slice(1);
    /** @type {Map<string, RemoteStat>} */
    const seen = new Map();

    for (const [index, folder] of folders.entries()) {
      const entries = parseLongLines(listings[index] ?? '');

      if (entries.length === 0) {
        for (const path of paths) {
          if (folderOf(path) === folder) {
            seen.set(path, { type: 'other' });
          }
        }

        continue;
      }

      for (const entry of entries) {
        const name = sftpName(entry.name.split('/').pop() ?? '');
        const path = folder ? `${folder}/${name}` : name;

        // Two that sftp prints alike: nobody can tell which one this is.
        seen.set(
          path,
          seen.has(path)
            ? { type: 'other' }
            : { type: entry.type, mode: entry.mode }
        );
      }
    }

    return pick(seen, paths);
  },

  /**
   * Writes every file over its target in place, so it keeps its owner,
   * group, mode, ACLs and hard links, then deletes, in one batch that stops
   * at the first command that fails: a failed upload deletes nothing, but
   * the files before it stay written.
   *
   * @param {RemoteOp} op - The tools, the remote and the run files
   * @param {WriteOp[]} ops - The puts and deletes
   * @param {number} timeoutMs - How long the whole write may take
   * @returns {Promise<void>}
   */
  async write(op, ops, timeoutMs) {
    const root = op.remote.root;
    const { puts, deletes } = splitWrite(ops);
    const lines = [];

    // `-` lets a batch go on when the folder exists already.
    for (const folder of parentFolders(puts.map(entry => entry.path))) {
      lines.push(`-mkdir ${quoteCommandArg(joinRemote(root, folder))}`);
    }

    for (const entry of puts) {
      // Without `-p`, sftp gives a new file the local mode, less the
      // server's umask, and leaves an existing one's alone.
      const target = quoteCommandArg(joinRemote(root, entry.path));
      lines.push(`put ${quoteCommandArg(entry.local ?? '')} ${target}`);

      if (entry.mode !== undefined) {
        lines.push(`chmod ${octal(entry.mode)} ${target}`);
      }
    }

    for (const entry of deletes) {
      lines.push(`rm ${quoteCommandArg(joinRemote(root, entry.path))}`);
    }

    await sftpBatch(op, lines, { what: 'write', timeoutMs });
  },
});

/**
 * Runs a command line in the remote's shell over ssh, for the `scp` kind,
 * whose servers may lack the SFTP subsystem.
 *
 * @param {RemoteOp} op - The tools, the remote and the run files
 * @param {string} command - The remote command line, already quoted
 * @param {{ what: string, timeoutMs: number, outFile?: string, watch?: RunToolOptions['watch'] }}
 * call - What it is for, its timeout, a file for binary stdout, and what a
 * pull writes
 * @returns {Promise<string>} The command's stdout ('' with `outFile`)
 */
const remoteShell = async (op, command, call) => {
  const result = await runTool(op, op.tools.bin.ssh, {
    args: [
      ...sshOptions(op.remote, op.files),
      '-T',
      '--',
      formatHost(op.remote.host),
      command,
    ],
    env: sshEnv(op.tools, op.files),
    timeoutMs: call.timeoutMs,
    what: call.what,
    outFile: call.outFile,
    watch: call.watch,
  });

  return result.stdout;
};

/**
 * Runs scp in its legacy protocol (`-O`), where the remote shell reads the
 * path: it is quoted for that shell.
 *
 * @param {RemoteOp} op - The tools, the remote and the run files
 * @param {string[]} paths - Source and target, remote ones as `host:path`
 * @param {{ what: string, timeoutMs: number }} call - What it is for and
 * its timeout
 * @returns {Promise<void>}
 */
const scpCopy = async (op, paths, call) => {
  await runTool(op, op.tools.bin.scp, {
    args: ['-O', '-q', ...sshOptions(op.remote, op.files), '--', ...paths],
    env: sshEnv(op.tools, op.files),
    timeoutMs: call.timeoutMs,
    what: call.what,
  });
};

/**
 * A remote path as scp's legacy protocol takes it.
 *
 * @param {RemoteOp} op - The remote
 * @param {string} path - The remote path
 * @returns {string} `host:'path'`
 */
const scpTarget = (op, path) =>
  `${formatHost(op.remote.host)}:${quoteShellArg(path)}`;

/**
 * SCP, for servers without the SFTP subsystem: the remote shell lists,
 * streams a pull as tar and renames; scp uploads each file.
 */
const scp = /** @type {Transport} */ ({
  /**
   * Lists a folder under the remote's root.
   *
   * @param {RemoteOp} op - The tools, the remote and the run files
   * @param {string} path - A relative folder, '' for the root
   * @returns {Promise<RemoteEntry[]>} Its entries
   */
  async list(op, path) {
    const out = await remoteShell(
      op,
      `LC_ALL=C ls -la -- ${quoteShellArg(joinRemote(op.remote.root, path))}`,
      { what: 'listing', timeoutMs: PROBE_TIMEOUT_MS }
    );

    return parseLongListing(out);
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
    // `scp -r` would follow the server's symbolic links out of the root; tar
    // stores them as links, which the reader then skips.
    const tarFile = join(op.files.dir, 'pull.tar');
    await remoteShell(op, `tar -cf - -C ${quoteShellArg(op.remote.root)} .`, {
      what: 'pull',
      timeoutMs: limits.timeoutMs,
      outFile: tarFile,
      watch: { path: tarFile, tar: true, limits },
    });

    return extractTar(tarFile, dest, limits);
  },

  /**
   * What each path is, from `ls -ld`, which shows a link or a folder itself.
   * A missing path prints nothing; a line that does not parse fails the
   * check rather than pass for one.
   *
   * @param {RemoteOp} op - The tools, the remote and the run files
   * @param {string[]} paths - Relative paths
   * @param {number} timeoutMs - How long it may take
   * @returns {Promise<Map<string, RemoteStat>>} The paths that exist
   */
  async inspect(op, paths, timeoutMs) {
    /** @type {Map<string, RemoteStat>} */
    const seen = new Map();

    for (let i = 0; i < paths.length; i += INSPECT_BATCH) {
      const byRemote = new Map(
        paths
          .slice(i, i + INSPECT_BATCH)
          .map(path => [joinRemote(op.remote.root, path), path])
      );
      const quoted = [...byRemote.keys()].map(quoteShellArg).join(' ');
      // `-n`: numeric ids, so an owner name with a space cannot shift the
      // fields. A missing path is only a message on stderr; `|| :` keeps the
      // exit status for ssh's own failures.
      const out = await remoteShell(
        op,
        `LC_ALL=C ls -ldn -- ${quoted} 2>/dev/null || :`,
        { what: 'check', timeoutMs }
      );
      const lines = out.split('\n').filter(line => line.trim() !== '');
      const entries = parseLongLines(out);

      if (entries.length !== lines.length) {
        throw unavailable(
          `check on ${op.remote.name} failed: ls printed a line it could not read`
        );
      }

      for (const entry of entries) {
        const path = byRemote.get(entry.name);

        if (path !== undefined) {
          seen.set(path, { type: entry.type, mode: entry.mode });
        }
      }
    }

    return seen;
  },

  /**
   * Copies every file over its target in place, as scp does without `-p`,
   * so it keeps its owner, group, mode, ACLs and hard links; then changes
   * the modes a job changed and deletes, in one command line. A failed copy
   * stops the write: nothing is deleted, but the files before it stay
   * written.
   *
   * @param {RemoteOp} op - The tools, the remote and the run files
   * @param {WriteOp[]} ops - The puts and deletes
   * @param {number} timeoutMs - How long the whole write may take
   * @returns {Promise<void>}
   */
  async write(op, ops, timeoutMs) {
    const root = op.remote.root;
    const { puts, deletes } = splitWrite(ops);
    const folders = parentFolders(puts.map(entry => entry.path));

    if (folders.length > 0) {
      const quoted = folders.map(folder =>
        quoteShellArg(joinRemote(root, folder))
      );
      await remoteShell(op, `mkdir -p -- ${quoted.join(' ')}`, {
        what: 'write',
        timeoutMs,
      });
    }

    for (const entry of puts) {
      await scpCopy(
        op,
        [entry.local ?? '', scpTarget(op, joinRemote(root, entry.path))],
        { what: 'write', timeoutMs }
      );
    }

    const commands = [
      ...puts.flatMap(entry =>
        entry.mode === undefined
          ? []
          : [
              `chmod ${octal(entry.mode)} -- ${quoteShellArg(joinRemote(root, entry.path))}`,
            ]
      ),
      ...deletes.map(
        entry => `rm -f -- ${quoteShellArg(joinRemote(root, entry.path))}`
      ),
    ];

    if (commands.length > 0) {
      await remoteShell(op, commands.join(' && '), {
        what: 'write',
        timeoutMs,
      });
    }
  },
});

const TRANSPORTS = { sftp, scp, smb };

/**
 * The transport of a remote's kind.
 *
 * @param {string} kind - `sftp`, `scp` or `smb`
 * @returns {Transport} Its transport
 */
export const transportOf = kind => {
  const transport = TRANSPORTS[/** @type {keyof typeof TRANSPORTS} */ (kind)];

  if (!transport) {
    throw invalid(`unknown file remote kind ${kind}`);
  }

  return transport;
};

/**
 * Checks a remote answers and its credential works: its root is listed.
 *
 * @param {RemoteOp} op - The tools, the remote and the run files
 * @returns {Promise<RemoteEntry[]>} The root's entries
 */
export const testRemote = op => transportOf(op.remote.kind).list(op, '');
