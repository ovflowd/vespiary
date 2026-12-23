import assert from 'node:assert/strict';
import * as files from 'node:fs/promises';
import { describe, it, mock } from 'node:test';

import { createModelServer, requiresServerOwner } from '#test/model-server.mjs';

/** What the kernel's tables say here instead of the truth. */
const told = {
  /** @type {number | null} */
  uid: null,
  /** @type {string | null} */
  protocols: '',
};

const HEADER =
  'protocol  size sockets  memory press maxhdr  slab module     cl co di ac io in de sh ss gs se re bi br ha uh gp em\n';
const TCP =
  'TCP       2496     12       3   no     320   yes  kernel      y  y  y  y  y  y  y  y  y  y  y  y  n  y  y  y  y  y\n';
const SMC =
  'SMC       1208      0      -1   NI       0   no   smc         n  n  n  n  n  n  n  n  n  n  n  n  n  n  n  n  n  n\n';

const { default: defaultExport, ...namedExports } = /** @type {any} */ (files);

mock.module('node:fs/promises', {
  defaultExport,
  namedExports: {
    ...namedExports,
    /** @type {(...args: any[]) => Promise<any>} */
    readFile: async (path, ...options) => {
      if (path === '/proc/self/net/protocols') {
        if (told.protocols === null) {
          throw new Error('not readable');
        }

        return told.protocols;
      }

      const content = await files.readFile(path, ...options);

      return told.uid !== null && /^\/proc\/self\/net\/tcp6?$/.test(path)
        ? String(content).replaceAll(
            /^( *\d+: (?:\S+ +){6})\d+/gm,
            (/** @type {string} */ _row, /** @type {string} */ start) =>
              `${start}${told.uid}`
          )
        : content;
    },
  },
});

const { localFetch, serverProblem } = await import('../local-fetch.mjs');
const { rootIsUncertain } = await import('../server-owner.mjs');

describe("a local server that seems to be root's", () => {
  it('knows the module by the names the kernel lists, and no other', async () => {
    const seen = [];
    for (const protocols of [
      HEADER + TCP,
      HEADER + SMC + TCP,
      HEADER + SMC.replace('SMC ', 'SMC6') + TCP,
      HEADER + TCP.replace('kernel', 'smc   '),
      null,
    ]) {
      told.protocols = protocols;
      const uncertain = await rootIsUncertain();
      seen.push(uncertain);
    }

    // Without the list only another system can be certain.
    const unread = process.platform === 'linux';
    assert.deepEqual(seen, [false, true, true, false, unread]);
  });

  it(
    'is used while that is certain, and refused with advice while it is not',
    { skip: requiresServerOwner() },
    async () => {
      await using server = await createModelServer();
      const ollama = /** @type {const} */ ({ id: 'ollama', url: server.url });
      const look = async (/** @type {string} */ protocols) => {
        told.protocols = protocols;
        const problem = await serverProblem(ollama);

        return problem;
      };
      told.uid = 0;
      const before = await look(HEADER + TCP);
      const after = await look(HEADER + SMC + TCP);
      await assert.rejects(
        localFetch(ollama)(`${server.url}/api/embed`, {
          method: 'POST',
          body: '{"input":["private"]}',
        }),
        { code: 'E_CONFLICT' }
      );
      const any = await serverProblem({ ...ollama, serverUser: '*' });
      told.uid = null;
      const own = await look(HEADER + SMC + TCP);

      assert.equal(before, null);
      assert.match(after ?? '', /not certain.*modprobe -r smc.*serverUser/);
      assert.equal(any, null);
      assert.equal(own, null, "the daemon user's own server is not affected");
      assert.deepEqual(server.requests, []);
    }
  );
});
