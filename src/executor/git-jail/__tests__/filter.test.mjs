import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runSeccomp } from '#executor/__tests__/fixtures/seccomp.mjs';

import { jailFilter } from '../filter.mjs';

/** What the kernel does with a call. */
const ALLOWED = 0x7fff0000;
const NOT_PERMITTED = 0x00050001;
const NOT_THERE = 0x00050026;
const PRETENDED = 0x00050000;

/** `O_CREAT` and `__O_TMPFILE`, each with a way to write. */
const CREATE = 0o101;
const TEMPORARY = 0o20000002;

/** Bits of `clone` for a new process, and for one in a new user namespace. */
const FORK = 0x01200011;
const NEW_USER = 0x10000000;

/**
 * Numbers from the headers of Linux: `asm/unistd_64.h` for x64 and
 * `asm-generic/unistd.h` for arm64.
 */
const PROCESSORS = /** @type {const} */ ({
  x64: {
    audit: 0xc000003e,
    refused: {
      setxattr: 188,
      lsetxattr: 189,
      fsetxattr: 190,
      setxattrat: 463,
      unshare: 272,
      setns: 308,
    },
    absent: { openat2: 437, io_uring_setup: 425, clone3: 435 },
    sockets: {
      socket: 41,
      connect: 42,
      accept: 43,
      sendmsg: 46,
      recvmsg: 47,
      bind: 49,
      listen: 50,
      ptrace: 101,
      accept4: 288,
      recvmmsg: 299,
      sendmmsg: 307,
      pidfd_getfd: 438,
    },
    socketpair: 53,
    clone: 56,
    // The call and its argument with the mode.
    modes: {
      chmod: [90, 1],
      fchmod: [91, 1],
      fchmodat: [268, 2],
      fchmodat2: [452, 2],
    },
    // These always make a file.
    makes: { creat: [85, 1], mknod: [133, 1], mknodat: [259, 2] },
    // Of these it depends on the flags, which come right before the mode.
    opens: { open: [2, 2], openat: [257, 3] },
  },
  arm64: {
    audit: 0xc00000b7,
    refused: {
      setxattr: 5,
      lsetxattr: 6,
      fsetxattr: 7,
      setxattrat: 463,
      unshare: 97,
      setns: 268,
    },
    absent: { openat2: 437, io_uring_setup: 425, clone3: 435 },
    sockets: {
      ptrace: 117,
      socket: 198,
      bind: 200,
      listen: 201,
      accept: 202,
      connect: 203,
      sendmsg: 211,
      recvmsg: 212,
      accept4: 242,
      recvmmsg: 243,
      sendmmsg: 269,
      pidfd_getfd: 438,
    },
    socketpair: 199,
    clone: 220,
    modes: { fchmod: [52, 1], fchmodat: [53, 2], fchmodat2: [452, 2] },
    makes: { mknodat: [33, 2] },
    opens: { openat: [56, 3] },
  },
});

/**
 * @param {Record<string, number>} calls - Names and numbers
 * @returns {number[]}
 */
const numbers = calls => Object.values(calls).toSorted((a, b) => a - b);

/**
 * Arguments with one that is not 0.
 *
 * @param {number} at - Its place
 * @param {number} value - Its value
 * @param {number} [before] - The value of the argument before it
 * @returns {number[]}
 */
const args = (at, value, before = 0) => [
  ...Array.from({ length: at - 1 }, () => 0),
  before,
  value,
];

for (const cpu of /** @type {const} */ (['x64', 'arm64'])) {
  const { audit, refused, absent, sockets, ...calls } = PROCESSORS[cpu];

  /**
   * Asks the filter for a kind of command.
   *
   * @param {{ sockets?: boolean, shared?: boolean }} kind - The command
   * @returns {(call: number, values?: number[]) => number}
   */
  const filterFor = kind => {
    const filter = jailFilter(kind, cpu);
    assert.ok(filter);
    /**
     * @param {number} call - Its number
     * @param {number[]} [values] - Its arguments
     * @returns {number}
     */
    return (call, values) => runSeccomp(filter, { audit, call, args: values });
  };

  describe(`the filter of the Git jail on ${cpu}`, () => {
    it('refuses the calls that Git does not need, and no others', () => {
      for (const [kind, not] of /** @type {const} */ ([
        [{}, numbers({ ...refused, ...sockets, pair: calls.socketpair })],
        [
          { shared: true },
          numbers({ ...refused, ...sockets, pair: calls.socketpair }),
        ],
        [{ sockets: true }, numbers(refused)],
      ])) {
        const ask = filterFor(kind);
        const answers = Array.from({ length: 1024 }, (_, call) => ask(call));
        /**
         * @param {number} wanted - An answer
         * @returns {number[]}
         */
        const withAnswer = wanted =>
          answers.flatMap((answer, call) => (answer === wanted ? [call] : []));
        assert.deepEqual(withAnswer(NOT_PERMITTED), not);
        assert.deepEqual(withAnswer(NOT_THERE), numbers(absent));
        const rest = answers.length - not.length - numbers(absent).length;
        assert.equal(withAnswer(ALLOWED).length, rest);
      }
    });

    it('knows no other processor and no other set of numbers', () => {
      const filter = jailFilter({}, cpu);
      assert.ok(filter);
      const { audit: other } = PROCESSORS[cpu === 'x64' ? 'arm64' : 'x64'];
      const foreign = runSeccomp(filter, { audit: other, call: 63 });
      assert.equal(foreign, NOT_THERE);
      const ask = filterFor({});
      const second = ask(0x40000000 + 41);
      assert.equal(second, cpu === 'x64' ? NOT_THERE : ALLOWED);
    });

    it('lets processes start, but no new namespace', () => {
      const ask = filterFor({});
      assert.equal(ask(calls.clone, [FORK]), ALLOWED);
      assert.equal(ask(calls.clone, [FORK | NEW_USER]), NOT_PERMITTED);
    });

    it('allows only a pair of sockets that sends nothing elsewhere', () => {
      const ask = filterFor({});
      const CLOSE_ON_EXEC = 0o2000000;
      // AF_UNIX and AF_INET; stream, datagram and sequenced packets
      for (const [family, type, wanted] of [
        [1, 5, ALLOWED],
        [1, 5 | CLOSE_ON_EXEC, ALLOWED],
        [1, 1, NOT_PERMITTED],
        [1, 2, NOT_PERMITTED],
        [2, 5, NOT_PERMITTED],
      ]) {
        assert.equal(ask(calls.socketpair, [family, type]), wanted);
      }
    });

    it('refuses the setuid bit on every way to a mode', () => {
      const ask = filterFor({});
      for (const [call, at] of Object.values({
        ...calls.modes,
        ...calls.makes,
      })) {
        assert.equal(ask(call, args(at, 0o4755)), NOT_PERMITTED);
        assert.equal(ask(call, args(at, 0o2775)), ALLOWED);
      }
      for (const [call, at] of Object.values(calls.opens)) {
        assert.equal(ask(call, args(at, 0o4755, CREATE)), NOT_PERMITTED);
        assert.equal(ask(call, args(at, 0o4755, TEMPORARY)), NOT_PERMITTED);
        assert.equal(ask(call, args(at, 0o644, CREATE)), ALLOWED);
        // Without a new file the argument means nothing.
        assert.equal(ask(call, args(at, 0o4755)), ALLOWED);
      }
    });

    it('keeps the sticky bit where jobs share a repository', () => {
      const ask = filterFor({ shared: true });
      const alone = filterFor({});
      for (const [call, at] of Object.values(calls.modes)) {
        for (const mode of [0o770, 0o2770, 0o777, 0o707, 0o030, 0o003]) {
          assert.equal(ask(call, args(at, mode)), PRETENDED, mode.toString(8));
          assert.equal(alone(call, args(at, mode)), ALLOWED);
        }
        for (const mode of [0o1770, 0o3777, 0o750, 0o755, 0o664, 0o600]) {
          assert.equal(ask(call, args(at, mode)), ALLOWED, mode.toString(8));
        }
        assert.equal(ask(call, args(at, 0o5770)), NOT_PERMITTED);
      }
    });
  });
}
