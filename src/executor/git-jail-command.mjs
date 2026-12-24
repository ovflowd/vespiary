/**
 * The bubblewrap command line of the Git jail: what a jailed command sees of
 * this system, and nothing else. Every path in it is one the caller named.
 */
import { readlink } from 'node:fs/promises';
import { join } from 'node:path';

import { lstatOrNull } from '#core/fs.mjs';

import { SETTINGS } from './git-jail-fixed.mjs';

/** @import { JailPlace } from './types.d.ts' */

/** AppArmor allows user namespaces to the program at exactly this path. */
export const BWRAP = '/usr/bin/bwrap';

/** Folders in / that are links into /usr on most systems. */
const SYSTEM = ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'];

/** Files of /etc without secrets that programs need to start. */
const ETC = [
  'passwd',
  'group',
  'gitattributes',
  'nsswitch.conf',
  'ld.so.cache',
  'localtime',
].map(name => join('/etc', name));

/** What finding and trusting a host takes, too. */
export const ETC_NETWORK = [
  'resolv.conf',
  'hosts',
  'ssl/certs',
  'ssl/openssl.cnf',
  'ca-certificates',
  'pki/tls/certs',
  'pki/ca-trust',
  'crypto-policies',
].map(name => join('/etc', name));

const GIB = 1024 ** 3;

/**
 * What one command can use up. The kernel counts the
 * processes of each jail alone. Large repositories stay far below.
 */
const LIMITS = [
  '--nproc=1024',
  `--data=${8 * GIB}`,
  `--fsize=${64 * GIB}`,
  '--core=0',
];

/**
 * Opens the filter for bubblewrap, which `execFile` cannot pass itself. What Git
 * makes for jobs stays open to their group, whatever umask the daemon has. The
 * shell waits for bubblewrap: as its parent it lets a command finish that the
 * daemon started just before it stopped, as Git killed on the way leaves half a
 * checkout behind.
 */
const START = `for file in "$0" "$1"; do
test -r "$file" || { echo "$file is missing" >&2; exit 126; }
done
umask 7
"$@" 9<"$0"
exit $?`;

/**
 * /usr, and the folders of / that belong to it.
 *
 * @returns {Promise<string[]>} Bubblewrap arguments
 */
export const systemFolders = async () => {
  const args = ['--ro-bind', '/usr', '/usr'];
  for (const dir of SYSTEM) {
    const info = await lstatOrNull(dir);
    if (info?.isSymbolicLink()) {
      const target = await readlink(dir);
      args.push('--symlink', target, dir);
    } else if (info) {
      args.push('--ro-bind', dir, dir);
    }
  }
  return args;
};

/**
 * @param {string} how - Bubblewrap's option
 * @returns {(path: string) => string[]} Binds a path at its own place
 */
const bind = how => path => [how, path, path];

/**
 * Folders and files with the way they are bound. The checkout comes before the
 * Git folder, which lies in it in a snapshot repository.
 *
 * @param {JailPlace} place - What the command works on
 * @returns {string[]} Bubblewrap arguments
 */
const bindings = place => {
  const { common } = place;
  let tree = place.tree ? bind('--bind')(place.tree) : [];
  if (place.tree && place.closedTree) {
    tree = ['--tmpfs', place.tree];
  }
  return [
    ...tree,
    ...(place.own ?? []).flatMap(bind('--bind')),
    ...(common ? bind('--bind')(common) : []),
    // Git deletes what is behind a link there, and a job can make one any time.
    ...(common && place.noCheckouts
      ? ['--tmpfs', join(common, 'worktrees')]
      : []),
    ...(common && place.list
      ? ['--bind', place.list, join(common, 'worktrees')]
      : []),
    ...(common && !place.settings
      ? SETTINGS.map(name => join(common, name)).flatMap(bind('--ro-bind'))
      : []),
    ...(place.read ?? []).flatMap(bind('--ro-bind-try')),
    ...(place.link ? ['--ro-bind', place.link.copy, place.link.file] : []),
  ];
};

/**
 * The jail around a command. It has no `/proc`: the daemon's
 * unit cannot mount a new one, and Git needs none. Whatever the command started ends with it, and all of it
 * after `seconds`.
 *
 * @param {{ bwrap: string, filter: string, system: string[] }} jail - The
 * program, the filter's file and the arguments for the system's folders
 * @param {JailPlace} place - What the command works on
 * @param {{ argv: string[], seconds: number }} command - What to run, and how
 * long it may take
 * @returns {string[]} The command line
 */
export const jailArguments = (jail, place, { argv, seconds }) => [
  '/bin/sh',
  '-c',
  START,
  jail.filter,
  jail.bwrap,
  '--unshare-user',
  '--unshare-pid',
  '--unshare-ipc',
  '--unshare-uts',
  '--unshare-cgroup-try',
  ...(place.network ? [] : ['--unshare-net']),
  '--new-session',
  '--die-with-parent',
  '--cap-drop',
  'ALL',
  ...jail.system,
  '--dev',
  '/dev',
  '--tmpfs',
  '/tmp',
  ...[...ETC, ...(place.network ? ETC_NETWORK : [])].flatMap(path => [
    '--ro-bind-try',
    path,
    path,
  ]),
  ...bindings(place),
  '--dir',
  place.cwd,
  '--chdir',
  place.cwd,
  '--seccomp',
  '9',
  '--',
  'timeout',
  '-k',
  '10',
  String(seconds),
  'prlimit',
  ...LIMITS,
  ...argv,
];
