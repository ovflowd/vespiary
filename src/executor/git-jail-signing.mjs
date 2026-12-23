/**
 * What a commit in the Git jail needs so that Vespiary's program can sign it.
 */
import { realpath } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';

import { readTextFile } from '#core/fs.mjs';
import { CLI_ENTRY } from '#core/shell.mjs';
import { SIGNER_DEFAULTS } from '#security/constants.mjs';

import { within } from './git-jail-fixed.mjs';
import { networkNeeds } from './git-jail-settings.mjs';

/** @import { JailPlace } from './types.d.ts' */

/**
 * The folder that a program and the packages it loads are in.
 *
 * @param {string} file - The program
 * @returns {Promise<string>} The outermost `node_modules`, else the package
 */
const packageFolder = async file => {
  const real = await realpath(file);
  const nested = real.indexOf(`${sep}node_modules${sep}`);
  return nested < 0
    ? dirname(dirname(real))
    : real.slice(0, nested + `${sep}node_modules`.length);
};

/**
 * Makes a signed commit in a new Git folder of the jail. It gets the index and
 * the parents and shares the objects, so nothing else that is in the checkout's
 * Git folder counts. The new commit's id is the last line of the output.
 */
const COMMIT = `from=$1 head=$2 format=$3; shift 3
if test -L "$from" || ! test -f "$from/index"; then echo 'the checkout has no index' >&2; exit 1; fi
mkdir -p /tmp/checkout /tmp/git/refs /tmp/git/objects || exit 1
printf '%s\\n' "$head" >/tmp/git/HEAD
printf '[core]\\nrepositoryformatversion = 1\\n[extensions]\\n%s\\n' "$format" >/tmp/git/config
for name in index MERGE_HEAD MERGE_MODE; do
if test -f "$from/$name"; then cat <"$from/$name" >"/tmp/git/$name" || exit 1; fi
done
"$@" || exit $?
cat /tmp/git/HEAD`;

/**
 * Says that objects can be missing on purpose, as in a clone without the files
 * outside a sparse checkout. Git then takes their entries as they are. The
 * address leads nowhere.
 */
const PARTIAL = `partialClone = origin
[remote "origin"]
url = /nonexistent
promisor = true`;

/** What Git removes from the checkout's Git folder after a commit. */
const FINISHED = [
  'AUTO_MERGE',
  'CHERRY_PICK_HEAD',
  'MERGE_HEAD',
  'MERGE_MODE',
  'MERGE_MSG',
  'MERGE_RR',
  'REVERT_HEAD',
  'SQUASH_MSG',
];

/** Moves the branch to the new commit. */
const FINISH = `git -c core.hooksPath=/dev/null update-ref -m commit HEAD "$1" "$2" || exit $?
cd "$GIT_DIR" && rm -f -- ${FINISHED.join(' ')}`;

/**
 * The two steps of a signed commit. Only the first one reaches the signer.
 *
 * @param {{ common: string, gitDir: string, head: string }} at - The shared Git
 * folder, the checkout's own and the commit it is on
 * @param {string[]} argv - The commit
 * @returns {Promise<{ argv: string[], place: JailPlace, env: Record<string, string>, finish: (id: string) => string[] }>}
 * The first step, and the second one for a new commit
 */
export const signedCommit = async ({ common, gitDir, head }, argv) => {
  const config = await readTextFile(join(common, 'config'));
  const sha256 = /^\s*objectformat\s*=\s*sha256\s*$/im.test(config ?? '');
  const partial = /^\s*(?:promisor|partialclone)\s*=/im.test(config ?? '');
  const format = [
    ...(sha256 ? ['objectformat = sha256'] : []),
    ...(partial ? [PARTIAL] : []),
  ].join('\n');
  return {
    argv: ['/bin/sh', '-c', COMMIT, 'sh', gitDir, head, format, ...argv],
    // The checkout's own folder lies in one that jobs can change.
    place: { cwd: '/tmp', common },
    env: {
      GIT_DIR: '/tmp/git',
      GIT_WORK_TREE: '/tmp/checkout',
      GIT_OBJECT_DIRECTORY: join(common, 'objects'),
    },
    /** @param {string} id - The new commit */
    finish: id => ['/bin/sh', '-c', FINISH, 'sh', id, head],
  };
};

/**
 * What the signing program of a commit needs: itself, Node.js, this package and
 * the signer's socket, or the network for a key that the daemon holds.
 *
 * @param {string[]} args - All arguments of the commit
 * @param {Record<string, string>} env - Its environment
 * @returns {Promise<{ env: Record<string, string>, place: Partial<JailPlace> }>}
 * What to add, nothing for a commit without Vespiary's signing
 */
export const signingNeeds = async (args, env) => {
  const program = args
    .map(arg => /^gpg\.(?:\w+\.)?program=(.+)$/.exec(arg)?.[1])
    .find(Boolean);
  if (!program) {
    return { env: {}, place: {} };
  }
  const folder = await packageFolder(CLI_ENTRY);
  const modules = await realpath(
    join(dirname(CLI_ENTRY), '../node_modules')
  ).catch(() => folder);
  const node = await realpath(process.execPath);
  const { VESPIARY_URL, VESPIARY_TOKEN } = env;
  const held = Boolean(VESPIARY_URL && VESPIARY_TOKEN);
  const network = await networkNeeds(held ? env : {});
  const script = await readTextFile(program);
  const socket =
    /^VESPIARY_SIGNER_SOCKET='?(.+?)'? exec /m.exec(script ?? '')?.[1] ??
    SIGNER_DEFAULTS.socket;
  const files = [folder, modules, node, process.execPath, CLI_ENTRY]
    .filter((path, i, all) => !within('/usr', path) && all.indexOf(path) === i)
    .filter(
      (path, _i, all) =>
        !all.some(other => other !== path && within(other, path))
    );
  return {
    env: held ? { ...network.env, VESPIARY_URL, VESPIARY_TOKEN } : {},
    place: {
      network: held,
      sockets: true,
      read: [program, ...files, ...(held ? network.read : [socket])],
    },
  };
};
