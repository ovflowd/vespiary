/**
 * The seccomp filter of the Git jail. It refuses what Git does not need there:
 * the setuid bit, new namespaces, which bubblewrap cannot switch off itself in
 * the daemon's unit, and sockets to anything outside, except for the commands
 * that use one.
 *
 * The Git folder of a repository that jobs share keeps its sticky bit: a change
 * of mode that opens a folder to others without it does nothing. Git makes
 * such a change only to folders it just made, which have the right mode already.
 */
import { mkdir } from 'node:fs/promises';
import { arch } from 'node:os';
import { dirname, join } from 'node:path';

import { unavailable } from '#core/errors.mjs';
import { writeFileAtomic } from '#core/fs.mjs';
import { GIT_DIR } from '#git/constants.mjs';

const S_ISUID = 0o4000;
const S_ISVTX = 0o1000;
/** What the group needs to change the entries of a folder. */
const GROUP_CHANGES = 0o030;
/** The same for everybody else. */
const OTHERS_CHANGE = 0o003;
/** `O_CREAT | O_TMPFILE` */
const CREATES = 0o20000100;
const DONE_NOTHING = 0x00050000;
const EPERM = 0x00050001;
const ENOSYS = 0x00050026;
const ALLOW = 0x7fff0000;
/** Every flag of `clone` that makes a namespace. */
const NAMESPACES = 0x7e020000;
const AF_UNIX = 1;
const SOCK_SEQPACKET = 5;
const SOCK_TYPE = 0xf;

/**
 * @typedef {object} SystemCalls
 * @property {number} audit - How the kernel names the processor
 * @property {number[][]} chmods - The number and the argument with the mode
 * @property {number[]} attributes - All that sets an attribute of a file, which
 * can change its mode as well
 * @property {number[][]} creates - The same for new files and, where a call only
 * sometimes makes one, the argument with the flags
 * @property {number} clone - Starts processes, and namespaces with a flag in the
 * first argument
 * @property {number[]} opaque - Newer ways without a readable argument, refused so
 * that programs use the others
 * @property {number[]} namespaces - Other ways into another namespace
 * @property {number[]} sockets - All that opens or uses a socket, or takes an
 * open file from another process
 * @property {number} pair - Makes two sockets that are joined only to each other
 * @property {boolean} [x32] - It has a second set of numbers
 */

/** @type {Partial<Record<NodeJS.Architecture, SystemCalls>>} */
const CALLS = {
  x64: {
    audit: 0xc000003e,
    // chmod, fchmod, fchmodat, fchmodat2
    chmods: [
      [90, 1],
      [91, 1],
      [268, 2],
      [452, 2],
    ],
    // setxattr, lsetxattr, fsetxattr, setxattrat
    attributes: [188, 189, 190, 463],
    // mknod, mknodat, creat, open, openat
    creates: [
      [133, 1],
      [259, 2],
      [85, 1],
      [2, 2, 1],
      [257, 3, 2],
    ],
    clone: 56,
    // openat2, io_uring_setup, clone3
    opaque: [437, 425, 435],
    // unshare, setns
    namespaces: [272, 308],
    // socket, connect, accept, sendmsg, recvmsg, bind, listen, ptrace, accept4,
    // recvmmsg, sendmmsg, pidfd_getfd
    sockets: [41, 42, 43, 46, 47, 49, 50, 101, 288, 299, 307, 438],
    pair: 53,
    x32: true,
  },
  arm64: {
    audit: 0xc00000b7,
    // fchmod, fchmodat, fchmodat2
    chmods: [
      [52, 1],
      [53, 2],
      [452, 2],
    ],
    // setxattr, lsetxattr, fsetxattr, setxattrat
    attributes: [5, 6, 7, 463],
    // mknodat, openat
    creates: [
      [33, 2],
      [56, 3, 2],
    ],
    clone: 220,
    opaque: [437, 425, 435],
    namespaces: [97, 268],
    // The same calls in the order of their numbers here.
    sockets: [117, 198, 200, 201, 202, 203, 211, 212, 242, 243, 269, 438],
    pair: 199,
  },
};

/**
 * @typedef {object} FilterKind
 * @property {boolean} [sockets] - The command needs sockets
 * @property {boolean} [shared] - It works in a repository that jobs share
 */

/** Instructions of the filter. */
const [LOAD, EQUAL, SOME, AT_LEAST, AND, DONE] = [
  0x20, 0x15, 0x45, 0x35, 0x54, 0x06,
];
/** Where the kernel shows a filter the processor. The call's number is at 0. */
const PROCESSOR = 4;

/** @param {number} index - Argument of the call */
const argument = index => [LOAD, 0, 0, 16 + 8 * index];

/**
 * @param {number} call - The call's number
 * @param {number[][]} check - What decides about it
 */
const when = (call, check) => [[EQUAL, 0, check.length, call], ...check];

const NO_SETUID = [
  [SOME, 0, 1, S_ISUID],
  [DONE, 0, 0, EPERM],
];

/** @param {number} mode - The argument with the mode */
const keepsSticky = mode => [
  [SOME, 6, 0, S_ISVTX],
  [AND, 0, 0, GROUP_CHANGES],
  [EQUAL, 3, 0, GROUP_CHANGES],
  argument(mode),
  [AND, 0, 0, OTHERS_CHANGE],
  [EQUAL, 0, 1, OTHERS_CHANGE],
  [DONE, 0, 0, DONE_NOTHING],
];

/**
 * What the filter does with the calls of a processor.
 *
 * @param {SystemCalls} calls - Their numbers
 * @param {FilterKind} kind - What it allows
 * @returns {number[][]} The instructions
 */
const instructions = (calls, { sockets, shared }) => [
  [LOAD, 0, 0, PROCESSOR],
  [EQUAL, 1, 0, calls.audit],
  [DONE, 0, 0, ENOSYS],
  [LOAD, 0, 0, 0],
  ...(calls.x32
    ? [
        [AT_LEAST, 0, 1, 0x40000000],
        [DONE, 0, 0, ENOSYS],
      ]
    : []),
  ...calls.chmods.flatMap(([call, mode]) =>
    when(call, [
      argument(mode),
      ...NO_SETUID,
      ...(shared ? keepsSticky(mode) : []),
      [DONE, 0, 0, ALLOW],
    ])
  ),
  ...calls.creates.flatMap(([call, mode, flags]) =>
    when(call, [
      ...(flags === undefined ? [] : [argument(flags), [SOME, 0, 3, CREATES]]),
      argument(mode),
      ...NO_SETUID,
      [DONE, 0, 0, ALLOW],
    ])
  ),
  ...when(calls.clone, [
    argument(0),
    [SOME, 0, 1, NAMESPACES],
    [DONE, 0, 0, EPERM],
    [DONE, 0, 0, ALLOW],
  ]),
  ...calls.opaque.flatMap(call => when(call, [[DONE, 0, 0, ENOSYS]])),
  ...[
    ...calls.attributes,
    ...calls.namespaces,
    ...(sockets ? [] : calls.sockets),
  ].flatMap(call => when(call, [[DONE, 0, 0, EPERM]])),
  // Programs written in Rust, such as `timeout` in Ubuntu 26.04, start others
  // with such a pair. This kind is no more than a pipe: it sends nothing to an
  // address, and `sendmsg` is refused.
  ...(sockets
    ? []
    : when(calls.pair, [
        argument(0),
        [EQUAL, 0, 3, AF_UNIX],
        argument(1),
        [AND, 0, 0, SOCK_TYPE],
        [EQUAL, 1, 0, SOCK_SEQPACKET],
        [DONE, 0, 0, EPERM],
        [DONE, 0, 0, ALLOW],
      ])),
  [DONE, 0, 0, ALLOW],
];

/**
 * The seccomp filter as bubblewrap reads it.
 *
 * @param {FilterKind} [kind] - What it allows
 * @param {NodeJS.Architecture} [cpu] - The processor
 * @returns {Buffer | null} The filter, or null for a processor it cannot name
 * the calls of
 */
export const jailFilter = (
  kind = {},
  cpu = /** @type {NodeJS.Architecture} */ (arch())
) => {
  const calls = CALLS[cpu];
  if (!calls) {
    return null;
  }
  const program = instructions(calls, kind);
  const bytes = Buffer.alloc(program.length * 8);
  for (const [i, [code, yes, no, value]] of program.entries()) {
    bytes.writeUInt16LE(code, i * 8);
    bytes.writeUInt8(yes, i * 8 + 2);
    bytes.writeUInt8(no, i * 8 + 3);
    bytes.writeUInt32LE(value, i * 8 + 4);
  }
  return bytes;
};

/**
 * Writes a filter where only the daemon can change it.
 *
 * @param {string} home - Vespiary's home
 * @param {FilterKind} kind - What it allows
 * @returns {Promise<string>} The file
 * @throws {VespiaryError} E_UNAVAILABLE on a processor without a filter
 */
export const writeFilter = async (home, kind) => {
  const filter = jailFilter(kind);
  if (!filter) {
    throw unavailable(
      `the Git sandbox does not support this processor (${arch()}), only x64 and arm64`
    );
  }
  const name = [
    'jail',
    kind.sockets && 'sockets',
    kind.shared && 'shared',
  ].filter(Boolean);
  const file = join(home, GIT_DIR, `${name.join('-')}.bpf`);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(file, filter);
  return file;
};
