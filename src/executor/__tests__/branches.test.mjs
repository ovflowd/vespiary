import assert from 'node:assert/strict';
import { it } from 'node:test';

import { mergeBases } from '../branches.mjs';

/** @import {WorkspaceContext} from '../types.d.ts' */

it('asks git once for what two commits have in common', async () => {
  /** @type {string[]} */
  const asked = [];
  const context = /** @type {WorkspaceContext} */ (
    /** @type {unknown} */ ({
      /** Branches that each began one commit later on main.
       * @param {string[]} args - Git arguments
       * @returns {Promise<string>}
       */
      async probe(args) {
        const pair = args.slice(-2).toSorted();
        asked.push(pair.join(' '));
        const depths = pair.map(
          name => Number(name.slice(1)) - Number(name.startsWith('b'))
        );
        return `m${Math.min(...depths)}\n`;
      },
    })
  );
  const branches = Array.from({ length: 12 }, (_, i) => `b${i + 1}`);
  const bases = await mergeBases(context, { env: {} }, branches);
  assert.deepEqual(
    new Set(bases),
    new Set(Array.from({ length: 11 }, (_, i) => `m${i}`))
  );
  assert.equal(asked.length, new Set(asked).size);
});
