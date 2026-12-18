import { join } from 'node:path';

import { invalid, unavailable } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';

import { INSPECT_BATCH, PROBE_TIMEOUT_MS } from './constants.mjs';
import { parseSmbListing, parseSmbStat } from './listing.mjs';
import { checkPath, pathProblem, quoteCommandArg } from './names.mjs';
import { runTool } from './run.mjs';
import { extractTar } from './tar.mjs';
import { parentFolders, splitWrite } from './write-plan.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */
/**
 * @import {
 *   ExtractLimits,
 *   ExtractReport,
 *   RemoteEntry,
 *   RemoteOp,
 *   RemoteStat,
 *   Transport,
 *   WriteOp,
 * } from './types.d.ts'
 */

// What smbclient's tar mode prints for a file it could not open (access
// denied, or open elsewhere on a Windows server), then leaves out.
const OPEN_FAILED = /^(NT_STATUS_\w+) opening remote file \\(.+)$/u;

// What an old smbclient's `readlink` says over SMB2 and later.
const NO_READLINK = "Server doesn't support UNIX CIFS calls";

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
 * @param {{ what: string, timeoutMs: number, failed?: (result: CommandResult) => boolean }}
 * call - What it is for, its timeout, and what counts as a failure (by
 * default any error a command printed)
 * @returns {Promise<string>} smbclient's stdout
 */
const smbCommands = async (op, lines, call) => {
  const result = await runTool(op, op.tools.bin.smbclient, {
    args: smbArgs(op),
    env: { ...op.tools.env, LC_ALL: 'C' },
    input: `${lines.join('\n')}\nexit\n`,
    timeoutMs: call.timeoutMs,
    what: call.what,
    failed: call.failed ?? smbFailed,
  });

  return result.stdout;
};

/**
 * Whether smbclient itself failed, such as to connect: its commands go on
 * after one fails, and a check reads their errors itself.
 *
 * @param {CommandResult} result - The run
 * @returns {boolean} True on a non-zero exit
 */
const exitFailed = result => result.code !== 0;

/**
 * The files a tar pull could not open, which smbclient leaves out and still
 * exits 0 for, so the pull lists them as skipped and nothing is ever written
 * over them. Any other error it printed fails the pull.
 *
 * @param {RemoteOp} op - The remote
 * @param {string} stdout - What smbclient printed
 * @returns {ExtractReport['skipped']} The files left out, and why
 */
const unreadable = (op, stdout) => {
  const folder = smbFolder(op.remote);
  const prefix = folder ? `${folder}/` : '';
  /** @type {ExtractReport['skipped']} */
  const skipped = [];

  for (const line of stdout.split('\n')) {
    if (!line.includes('NT_STATUS_')) {
      continue;
    }

    const match = OPEN_FAILED.exec(line.trimEnd());
    const full = match?.[2]?.replaceAll('\\', '/') ?? '';
    const path = full.startsWith(prefix) ? full.slice(prefix.length) : '';

    if (!match || pathProblem(path, { smb: true }) !== null) {
      throw unavailable(
        `pull on ${op.remote.name} failed: ${scrubText(line.trim(), 500, op.password)}`
      );
    }

    skipped.push({ path, reason: `not readable (${match[1]})` });
  }

  return skipped;
};

/** Samba: smbclient, with tar mode for pulls. */
export const smb = /** @type {Transport} */ ({
  resolvesLinks: true,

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
    const result = await runTool(op, op.tools.bin.smbclient, {
      args: [...smbArgs(op), '-Tc', tarFile],
      env: { ...op.tools.env, LC_ALL: 'C' },
      timeoutMs: limits.timeoutMs,
      what: 'pull',
      watch: { path: tarFile, tar: true, limits },
    });
    const missed = unreadable(op, result.stdout);
    // smbclient names tar entries from the share's top, whatever folder
    // `-D` moved to.
    const report = await extractTar(tarFile, dest, limits, {
      prefix: smbFolder(op.remote),
    });

    return { ...report, skipped: [...report.skipped, ...missed] };
  },

  /**
   * What each path is, by smbclient's `readlink` and `allinfo`. Samba
   * follows a link itself, anywhere in the share, so a pull shows a linked
   * folder or file as an ordinary one: only `readlink` tells it apart. A
   * path that neither says is missing nor answers plainly is `other`. A
   * share has no POSIX modes to tell.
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
      const batch = paths.slice(i, i + INSPECT_BATCH);
      // `pwd` prints a line no other answer starts with, after each path's.
      const out = await smbCommands(
        op,
        batch.flatMap(path => {
          const arg = quoteCommandArg(smbPath(checkPath(path)));

          return [`readlink ${arg}`, `allinfo ${arg}`, 'pwd'];
        }),
        { what: 'check', timeoutMs, failed: exitFailed }
      );

      if (out.includes(NO_READLINK)) {
        throw unavailable(
          `check on ${op.remote.name} failed: this smbclient cannot read links over SMB3; update it`
        );
      }

      const answers = out.split(/^Current directory is .*$/mu);

      if (answers.length !== batch.length + 1) {
        throw unavailable(
          `check on ${op.remote.name} failed: smbclient answered ${answers.length - 1} of ${batch.length} paths`
        );
      }

      for (const [index, path] of batch.entries()) {
        const stat = parseSmbStat(answers[index] ?? '');

        if (stat) {
          seen.set(path, stat);
        }
      }
    }

    return seen;
  },

  /**
   * Writes every file over its target in place, which keeps its mode and
   * owner on the server, in one call, then deletes in a second only once
   * every put went through. smbclient goes on after a failed command, so a
   * failed put leaves the others written.
   *
   * @param {RemoteOp} op - The tools, the remote and the run files
   * @param {WriteOp[]} ops - The puts and deletes
   * @param {number} timeoutMs - How long the whole write may take
   * @returns {Promise<void>}
   */
  async write(op, ops, timeoutMs) {
    const { puts, deletes } = splitWrite(ops);
    const folders = parentFolders(puts.map(entry => entry.path)).map(
      folder => `mkdir ${quoteCommandArg(smbPath(folder))}`
    );

    if (puts.length > 0) {
      await smbCommands(
        op,
        [
          ...folders,
          ...puts.map(
            entry =>
              `put ${quoteCommandArg(entry.local ?? '')} ${quoteCommandArg(smbPath(entry.path))}`
          ),
        ],
        { what: 'write', timeoutMs }
      );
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
