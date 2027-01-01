import assert from 'node:assert/strict';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';

import * as owners from '#core/owners.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';

/** @import { Server } from 'node:http' */

/** What is below a folder of this name counts as root's alone. */
const ROOTS = '/roots/';

mock.module('#core/owners.mjs', {
  namedExports: {
    ...owners,
    isRoot: () => true,
    othersOnTheWay: async (/** @type {string} */ path) => {
      const found = await owners.othersOnTheWay(path);

      return path.includes(ROOTS) ? null : found;
    },
  },
});

const { cli, fakeBin, listenAtHome, socketHome, tempDir } =
  await import('./fixtures/cli.mjs');
const linux = process.platform === 'linux' && process.getuid?.() !== 0;

describe(
  'a config of root’s own that names another user’s daemon',
  {
    skip: !linux,
  },
  () => {
    /** @type {{ dir: string, cleanup: () => Promise<void> }} */
    let temp;
    /** @type {Awaited<ReturnType<typeof tempDir>>} */
    let configDir;
    /** @type {string} */
    let home;
    /** @type {string} */
    let marker;
    /** @type {string} */
    let roots;
    /** @type {Server} */
    let server;
    const env = { PATH: SYSTEM_PATH, HOME: '/nonexistent' };

    before(async () => {
      temp = await socketHome();
      home = temp.dir;
      configDir = await tempDir('vsp-own-');
      roots = join(configDir.dir, 'roots');
      marker = join(home, 'marker');
      await mkdir(join(home, 'run'), { recursive: true });
      await mkdir(roots);
      const bin = await fakeBin(home, {
        git: `echo ran >> ${marker}; echo git version 9`,
        tmux: `echo ran >> ${marker}; echo tmux 9`,
      });
      const answers = /** @type {Record<string, unknown>} */ ({
        '/api/v1/status': { node: { version: 'x' }, orchestrator: {} },
        '/api/v1/settings': { sections: {} },
        '/api/v1/accounts': { accounts: [] },
        '/api/v1/environment': {
          user: 'vespiary',
          path: `${bin}:${SYSTEM_PATH}`,
          home,
          configFile: join(home, 'config.yaml'),
          executor: { agentUser: null },
          cluster: { labels: [], mode: 'standalone' },
        },
      });
      server = createServer((request, response) => {
        const answer = answers[(request.url ?? '').split('?')[0] ?? ''];
        const health = /^\/(healthz|readyz)$/.test(request.url ?? '');
        response.writeHead(answer || health ? 200 : 404, {
          'content-type': 'application/json',
        });
        response.end(JSON.stringify(answer ?? {}));
      });
      await listenAtHome(server, home);
    });

    after(async () => {
      server.close();
      await temp.cleanup();
      await configDir.cleanup();
    });

    it('does not lead doctor or any other command there', async () => {
      const socket = join(home, 'run', 'vespiary.sock');
      const own = join(roots, 'home');
      /** @type {[string, string][]} */
      const configs = [
        ['home', `home: ${home}\n`],
        ['socket', `home: ${own}\nsocket: ${socket}\n`],
      ];

      for (const [name, text] of configs) {
        const file = join(roots, `${name}.yaml`);
        await writeFile(file, text);
        const vars = { ...env, VESPIARY_CONFIG: file };
        /** @type {[string[], Record<string, string>][]} */
        const runs = [
          [['doctor'], vars],
          [['doctor', '--config', file], env],
          [['status'], vars],
        ];

        for (const [args, given] of runs) {
          const { code, stderr } = await cli(args, { env: given });
          assert.equal(code, 1, name);
          assert.match(stderr, new RegExp(`${home}\\S* belongs to`), name);
        }
      }

      await assert.rejects(stat(marker), { code: 'ENOENT' });
    });

    it('is used where all it names is root’s', async () => {
      const file = join(roots, 'own.yaml');
      await writeFile(file, `home: ${join(roots, 'home')}\n`);
      const result = await cli(['status'], {
        env: { ...env, VESPIARY_CONFIG: file },
      });
      assert.match(
        result.stderr,
        new RegExp(`cannot reach the Vespiary daemon at unix socket ${roots}`)
      );
    });
  }
);
