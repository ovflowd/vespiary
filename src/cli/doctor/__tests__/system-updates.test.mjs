import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { SYSTEM_UPDATE_FILES } from '#updates/constants.mjs';
import { HELPER_PROTOCOL } from '#updates/system-helper.mjs';

import { systemUpdatesCheck } from '../system-updates.mjs';

/** @import { SystemUpdatesCheckOptions } from '../system-updates.mjs' */

const HOME = '/var/lib/vespiary';

/**
 * A host with apt, an agent user, a data folder uid 998 owns, and the files
 * given.
 *
 * @param {Record<string, string>} files - Path to contents
 * @param {string[]} [present] - Other paths that exist
 * @returns {SystemUpdatesCheckOptions}
 * The check's options
 */
const host = (files, present = ['/usr/bin/apt-get']) => ({
  home: HOME,
  agentUser: 'vespiary-agent',
  user: 'vespiary',
  env: {},
  realpath: async path => path,
  ownerOf: async () => 998,
  exists: async path => present.includes(path) || path in files,
  readText: async path => {
    const text = files[path];
    if (text === undefined) {
      throw new Error(`ENOENT: ${path}`);
    }
    return text;
  },
});

const INSTALLED = {
  [SYSTEM_UPDATE_FILES.unit]: '[Unit]',
  [SYSTEM_UPDATE_FILES.packageRelease]:
    "import {} from './release-provenance.mjs';",
  [SYSTEM_UPDATE_FILES.config]: JSON.stringify({
    version: HELPER_PROTOCOL,
    user: 'vespiary',
    uid: 998,
    request: `${HOME}/system-update/request.json`,
    result: SYSTEM_UPDATE_FILES.result,
  }),
};

describe('doctor: system updates', () => {
  it('skips a host without apt, or a container', async () => {
    const none = await systemUpdatesCheck(host({}, []));
    assert.equal(none.status, 'skip');
    for (const marker of ['/.dockerenv', '/run/.containerenv']) {
      const container = await systemUpdatesCheck(
        host({}, ['/usr/bin/apt-get', marker])
      );
      assert.equal(container.status, 'skip', marker);
    }
  });

  it('says the helper is off until root installs it', async () => {
    const check = await systemUpdatesCheck(host({}));
    assert.equal(check.status, 'skip');
    assert.match(check.detail, /sudo vespiary install system-updates/);
  });

  it('warns about a helper that does not check build provenance', async () => {
    for (const source of ["import {} from './system-helper-node.mjs';", null]) {
      const { [SYSTEM_UPDATE_FILES.packageRelease]: _, ...files } = INSTALLED;
      const check = await systemUpdatesCheck(
        host({
          ...files,
          ...(source ? { [SYSTEM_UPDATE_FILES.packageRelease]: source } : {}),
        })
      );
      assert.equal(check.status, 'warn');
      assert.match(
        check.detail,
        /without checking its build provenance.*sudo vespiary install system-updates/
      );
    }
  });

  it('shows the last run, and warns when it failed', async () => {
    const fresh = await systemUpdatesCheck(host(INSTALLED));
    assert.deepEqual(
      [fresh.status, fresh.detail],
      ['ok', 'helper installed; no run yet']
    );

    const run = {
      version: HELPER_PROTOCOL,
      id: 'r',
      ok: true,
      startedAt: 1,
      finishedAt: 2,
      packages: [{ name: 'git', from: '1', to: '2' }],
      skipped: [],
    };
    const done = await systemUpdatesCheck(
      host({ ...INSTALLED, [SYSTEM_UPDATE_FILES.result]: JSON.stringify(run) })
    );
    assert.equal(done.status, 'ok');
    assert.match(done.detail, /upgraded git 1 → 2/);

    const failed = await systemUpdatesCheck(
      host({
        ...INSTALLED,
        [SYSTEM_UPDATE_FILES.result]: JSON.stringify({
          ...run,
          ok: false,
          error: 'apt-get update exited 100',
        }),
      })
    );
    assert.equal(failed.status, 'warn');
    assert.match(failed.detail, /failed: apt-get update exited 100/);
  });

  it('warns about a helper installed for another user or data folder', async () => {
    const check = await systemUpdatesCheck({
      ...host(INSTALLED),
      home: '/home/alex/.vespiary',
      user: 'alex',
    });
    assert.equal(check.status, 'warn');
    assert.match(
      check.detail,
      /run sudo vespiary install system-updates --user alex --vespiary-home \/home\/alex\/\.vespiary$/
    );

    const other = await systemUpdatesCheck({
      ...host(INSTALLED),
      ownerOf: async () => 1000,
    });
    assert.equal(other.status, 'warn', 'the data folder is not its user’s');

    const linked = await systemUpdatesCheck({
      ...host(INSTALLED),
      home: '/srv/link',
      realpath: async () => HOME,
    });
    assert.equal(linked.status, 'ok', 'compared with its links resolved');
  });

  it('warns that agent jobs could start the helper without an agent user', async () => {
    const check = await systemUpdatesCheck({
      ...host(INSTALLED),
      agentUser: null,
    });
    assert.equal(check.status, 'warn');
    assert.match(check.detail, /without an agent user/);
  });
});
