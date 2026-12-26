/**
 * What a commit in the Git jail needs, also so that Vespiary's program can sign
 * it.
 */
import { realpath } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';

import { readTextFile } from '#core/fs.mjs';
import { CLI_ENTRY } from '#core/shell.mjs';
import { SIGNER_DEFAULTS } from '#security/constants.mjs';

import { within } from './fixed.mjs';
import { networkNeeds } from './network.mjs';

/** @import { JailPlace, JailRemote } from '../types.d.ts' */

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
 * Says which branch a checkout is on, if any, and at which commit. A part of a
 * split index would be left behind by a commit, so the index is made whole. The
 * arguments are how Git starts.
 */
export const WHERE = `"$@" update-index --no-split-index 2>/dev/null
"$@" symbolic-ref --quiet HEAD
exec "$@" rev-parse --verify 'HEAD^{commit}'`;

/**
 * Makes a commit in a new Git folder of the jail. It gets the index and the
 * parents and shares the objects, so nothing else that is in the checkout's Git
 * folder counts. Git would also write the message there, through a link of a job
 * to any file of the repository. The new commit's id is the last line of the
 * output.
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

/**
 * Moves the branch to the new commit, or HEAD if the checkout is on none. The
 * checkout's Git folder also says in which repository a branch is, and the job
 * can write that. So a branch moves from a new folder, with the checkout's log.
 * The shell goes into the checkout's folder first and stays there, whatever a job
 * then puts at its name.
 */
const FINISH = `ref=$1 tree=$4 from=$PWD at=/tmp/at; cd "$GIT_DIR" || exit 1
if test "$(pwd -P)" != "$GIT_DIR"; then echo "$GIT_DIR is a link" >&2; exit 1; fi
named=$(cat gitdir) || exit 1
if test "$(realpath -ms -- "$named")" != "$tree/.git"; then echo "$GIT_DIR is the Git folder of another checkout" >&2; exit 1; fi
set -- "$1" "$2" "$3"
set -- -c core.hooksPath=/dev/null update-ref --no-deref -m commit "$@"
if test "$ref" = HEAD; then
GIT_DIR=. git "$@" || exit $?
else
mkdir "$at" || exit 1
printf '%s\\n' "$GIT_COMMON_DIR" >"$at/commondir"
printf 'ref: %s\\n' "$ref" >"$at/HEAD"
for name in logs reftable; do
if test -d "$name"; then ln -s "$GIT_DIR/$name" "$at/$name" || exit 1; fi
done
(cd "$from" && GIT_DIR=$at git "$@") || exit $?
fi
rm -f -- ${FINISHED.join(' ')}`;

/**
 * The two steps of a commit. Only the first one reaches the signer.
 *
 * @param {{ common: string, gitDir: string, head: string, ref: string, root: string }} at - The
 * shared Git folder, the checkout's own, the commit it is on, its branch or
 * `HEAD`, and the checkout
 * @param {string[]} argv - The commit
 * @returns {Promise<{ argv: string[], place: JailPlace, env: Record<string, string>, finish: (id: string) => string[] }>}
 * The first step, and the second one for a new commit
 */
export const separateCommit = async (at, argv) => {
  const { common, gitDir, head, ref, root } = at;
  const config = await readTextFile(join(common, 'config'));
  const sha256 = /^\s*objectformat\s*=\s*sha256\s*$/im.test(config ?? '');
  const partial = /^\s*(?:promisor|partialclone)\s*=/im.test(config ?? '');
  // Who may read the new objects.
  const [, shared] =
    /^\s*sharedrepository\s*=\s*(\w+)\s*$/im.exec(config ?? '') ?? [];
  const format = [
    ...(sha256 ? ['objectformat = sha256'] : []),
    ...(partial ? [PARTIAL] : []),
    ...(shared ? [`[core]\nsharedRepository = ${shared}`] : []),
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
    /**
     * @param {string} id - The new commit
     * @returns {string[]}
     * Shell arguments for finishing a controlled Git operation.
     */
    finish: id => ['/bin/sh', '-c', FINISH, 'sh', ref, id, head, root],
  };
};

/**
 * What the signing program of a commit needs: itself, Node.js, this package and
 * the signer's socket, or the network for a key that the daemon holds.
 *
 * @param {string[]} args - All arguments of the commit
 * @param {Record<string, string>} env - Its environment
 * @param {string} copies - A closed folder for copies
 * @returns {Promise<Omit<JailRemote, 'pairs'>>} What to add, nothing for a commit
 * without Vespiary's signing
 */
export const signingNeeds = async (args, env, copies) => {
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
  const { VESPIARY_URL, VESPIARY_TOKEN, VESPIARY_LEASE } = env;
  const held = Boolean(VESPIARY_URL && VESPIARY_TOKEN);
  /** @type {Record<string, string>} */
  const lease = VESPIARY_LEASE ? { VESPIARY_LEASE } : {};
  const network = await networkNeeds(held ? env : {}, copies);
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
    env: held ? { ...network.env, VESPIARY_URL, VESPIARY_TOKEN, ...lease } : {},
    place: {
      network: held,
      sockets: true,
      read: [program, ...files, ...(held ? network.read : [socket])],
    },
    missing: network.missing,
  };
};
