import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { useFixtureUmask } from '#test/host.mjs';

import {
  activatePackage,
  refreshService,
  replacePackage,
  saveService,
  stageRelease,
} from '../package-release.mjs';
import { checkedNode } from '../system-helper-node.mjs';

/** @import { TestContext } from 'node:test' */

const UID = process.getuid?.() ?? 1000;
const NPM = 'lib/node_modules/npm/bin/npm-cli.js';

describe('a Vespiary release through the root helper', () => {
  useFixtureUmask();
  /** @type {string} */
  let root;
  /** @type {string} */
  let units;
  /** @type {string[][]} */
  let ran;
  /** @type {any} */
  let tools;
  const config = /** @type {any} */ ({
    user: 'vespiary',
    request: '/var/lib/vespiary/system-update/request.json',
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'vsp-package-'));
    units = join(root, 'units');
    ran = [];
    tools = {
      node: '/usr/bin/node',
      path: '/usr/bin:/usr/sbin',
      unitDir: units,
      run: async (
        /** @type {string} */ command,
        /** @type {string[]} */ args,
        /** @type {any} */ options
      ) => {
        ran.push([options.env.PATH, command, ...args]);
      },
    };
    await mkdir(units);
    await writeFile(join(units, 'vespiary.service'), 'old service\n');
    await writeFile(join(units, 'vespiary.socket'), 'old socket\n');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /**
   * A Node.js release folder with its npm and a link to it.
   *
   * @returns {Promise<{ node: string, npm: string }>} The link and npm's file
   */
  const nodeRelease = async () => {
    const dir = join(root, 'node-v26');
    const npm = join(dir, NPM);
    await mkdir(join(dir, 'bin'), { recursive: true });
    await mkdir(join(npm, '..'), { recursive: true });
    await writeFile(join(dir, 'bin', 'node'), 'node');
    await writeFile(npm, 'npm');
    await symlink(join(dir, 'bin', 'node'), join(root, 'node'));

    return { node: join(root, 'node'), npm };
  };

  it('runs the release’s installer with the Node.js the install checked', async () => {
    await refreshService(config, '/pkg/bin/vespiary.mjs', tools);
    assert.deepEqual(ran, [
      [
        tools.path,
        '/usr/bin/node',
        '/pkg/bin/vespiary.mjs',
        'install',
        'service',
        '--systemd-system',
        '--user',
        'vespiary',
        '--home',
        '/var/lib/vespiary',
        '--no-start',
      ],
      [tools.path, 'systemctl', 'restart', 'vespiary.service'],
    ]);
  });

  it('takes the npm that came with that Node.js, and only root’s', async () => {
    const release = await nodeRelease();
    const found = await checkedNode(release.node, { owner: UID, top: root });
    assert.deepEqual(found, release);

    await assert.rejects(
      checkedNode(release.node, { owner: UID + 1, top: root }),
      /is not root's alone/
    );
    await chmod(join(release.npm, '..'), 0o777);
    await assert.rejects(
      checkedNode(release.node, { owner: UID, top: root }),
      /npm\/bin is not root's alone/
    );
    await rm(release.npm);
    await assert.rejects(
      checkedNode(release.node, { owner: UID, top: root }),
      /came with no npm/
    );
  });

  /**
   * Publishes a release and an npm that installs it.
   *
   * @param {TestContext} t - The test
   * @param {object} manifest - The release's package.json
   * @returns {Promise<string>} That npm
   */
  const publish = async (t, manifest) => {
    const npm = join(root, 'trusted');
    await writeFile(
      npm,
      `#!/bin/sh\n[ "$NODE_DISABLE_COMPILE_CACHE" = 1 ] || exit 1\nmkdir -p ${root}/lib/node_modules/vespiary\necho '${JSON.stringify(manifest)}' > ${root}/lib/node_modules/vespiary/package.json\n`
    );
    await chmod(npm, 0o755);
    const data = Buffer.from('release');
    const sum = createHash('sha256').update(data).digest('hex');
    t.mock.method(
      globalThis,
      'fetch',
      async (/** @type {string} */ url) =>
        new Response(
          url.endsWith('SHA256SUMS') ? `${sum}  vespiary-9.9.9.tgz\n` : data
        )
    );
    return npm;
  };

  it('stages with the npm it is given, whatever PATH names', async t => {
    const planted = join(root, 'planted');
    const trusted = await publish(t, {
      version: '9.9.9',
      engines: { node: `>=${process.versions.node}` },
    });
    await writeFile(planted, `#!/bin/sh\necho ran > ${root}/marker\n`);
    await chmod(planted, 0o755);
    await mkdir(join(root, 'bin'));
    await symlink(planted, join(root, 'bin', 'npm'));
    await stageRelease(root, '9.9.9', {
      npm: [trusted],
      path: `${join(root, 'bin')}:/usr/bin:/bin`,
    });
    const entries = await readdir(root);
    assert.ok(!entries.includes('marker'));
  });

  it('refuses a release that needs a newer Node.js, before it replaces anything', async t => {
    const trusted = await publish(t, {
      version: '9.9.9',
      engines: { node: '>=99.1.0' },
    });
    await assert.rejects(
      stageRelease(root, '9.9.9', { npm: [trusted], path: '/usr/bin:/bin' }),
      /Vespiary 9\.9\.9 needs Node\.js 99\.1\.0 or later.* Nothing was changed/
    );
  });

  it('says that the old release still runs when it stops before the switch', async () => {
    const result = await replacePackage(
      { id: 'one', vespiary: '9.9.9' },
      config,
      root
    );
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, true, 'the node takes jobs again');
    assert.match(result.error ?? '', /ENOENT/);
  });

  it('puts the previous units back itself when the release fails, running nothing of the older one', async () => {
    const paths = {
      root: join(root, 'current'),
      staged: join(root, 'next'),
      previous: join(root, 'previous'),
    };
    await mkdir(paths.root);
    await mkdir(paths.staged);
    const restore = await saveService(tools);
    const failure = await activatePackage(
      paths,
      async () => {
        await writeFile(join(units, 'vespiary.service'), 'new service\n');
        await writeFile(join(units, 'vespiary-agent.socket'), 'new\n');
      },
      async () => {
        throw new Error('health timeout');
      },
      restore
    );
    assert.match(failure ?? '', /health timeout/);
    const service = await readFile(join(units, 'vespiary.service'), 'utf8');
    assert.equal(service, 'old service\n');
    const left = await readdir(units);
    assert.deepEqual(left.toSorted(), ['vespiary.service', 'vespiary.socket']);
    assert.deepEqual(ran, [
      [tools.path, 'systemctl', 'daemon-reload'],
      [tools.path, 'systemctl', 'restart', 'vespiary.service'],
    ]);
  });
});
