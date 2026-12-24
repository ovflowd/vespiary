import assert from 'node:assert/strict';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { GATE_CONFIG_FILE } from '#security/constants.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { gateCommand } from '../agent-access.mjs';

/** @import { ExecutorRuntime } from '../types.d.ts' */

describe('gateCommand', () => {
  it(
    'starts no job whose rules the daemon cannot open',
    { skip: process.getuid?.() === 0 && 'root opens every file' },
    async () => {
      await using home = await tempDirectory('vsp-gate-');
      const runtime = /** @type {ExecutorRuntime} */ (
        /** @type {unknown} */ ({
          isolated: true,
          paths: { home: home.path },
          ctx: {
            config: { cluster: { mode: 'standalone' } },
            services: {
              settings: {
                getAll: async () => ({ security: { gate: { enabled: true } } }),
              },
            },
          },
        })
      );
      const rules = join(home.path, GATE_CONFIG_FILE);
      await writeFile(rules, '{}');
      await chmod(rules, 0);
      const endpoint = { url: 'http://localhost', token: 't', mcpUrl: '' };
      await assert.rejects(gateCommand(runtime, endpoint, 'claude'), {
        code: 'EACCES',
      });
    }
  );
});
