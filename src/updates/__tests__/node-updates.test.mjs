import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { cli as runCli } from '#cli/__tests__/fixtures/cli.mjs';
import { createClusterModule } from '#cluster/index.mjs';
import { ownerPost, startTestDaemon } from '#test/daemon.mjs';
import { ageSessions } from '#test/sessions.mjs';
import { waitUntil } from '#test/wait.mjs';

import { SYSTEM_NODE_TARGET, SYSTEM_UPDATE_FILES } from '../constants.mjs';
import { createUpdatesModule } from '../index.mjs';
import { inspectNode } from '../inspect.mjs';
import { HELPER_PROTOCOL } from '../system-helper.mjs';
import { requestPath } from '../system-updates.mjs';
import { debianHost, fakeSystem } from './fake-system.mjs';
import { callUpdatesApi } from './updates-api.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { UpdateItem } from '../types.d.ts' */
/** @import { FakeSystem } from './fake-system.mjs' */

const HOME = '/home/v/.local/share/vespiary';
const OLD = '/opt/node-v24.13.0-linux-x64';
const NEW = '/opt/node-v24.14.0-linux-x64';
const LINK = '/usr/local/bin/node';
/** @type {Record<string, string>} */
const DIST_ARCH = { x64: 'x64', arm64: 'arm64' };
const ARCH = DIST_ARCH[process.arch] ?? process.arch;

/**
 * A Debian host whose Node.js is a nodejs.org release folder behind a link
 * in /usr/local/bin.
 *
 * @param {Partial<FakeSystem>} [over] - What differs
 * @returns {FakeSystem} The system
 */
const releaseHost = (over = {}) => {
  const host = debianHost();

  return {
    ...host,
    execPath: `${OLD}/bin/node`,
    runningNode: '24.13.0',
    bins: { ...host.bins, node: LINK },
    links: { ...host.links, [LINK]: `${OLD}/bin/node` },
    commands: {
      ...host.commands,
      [`${OLD}/bin/node --version`]: { stdout: 'v24.13.0\n' },
      [`${LINK} --version`]: { stdout: 'v24.13.0\n' },
    },
    ...over,
  };
};

/**
 * The root helper as installed for a data folder.
 *
 * @param {string} home - The data folder
 * @returns {Pick<FakeSystem, 'existing' | 'files'>} Its unit and config
 */
const helperFiles = home => ({
  existing: [SYSTEM_UPDATE_FILES.unit],
  files: {
    [SYSTEM_UPDATE_FILES.config]: JSON.stringify({
      version: HELPER_PROTOCOL,
      user: 'vespiary',
      uid: 1000,
      request: requestPath(home),
      result: SYSTEM_UPDATE_FILES.result,
      node: LINK,
      keyring: SYSTEM_UPDATE_FILES.keyring,
    }),
  },
});

/**
 * Node.js as a scan of a fake system reports it.
 *
 * @param {FakeSystem} host - The system
 * @param {string} [home] - The data folder
 * @returns {Promise<UpdateItem | undefined>} The item
 */
const nodeItem = async (host, home = HOME) => {
  const items = await inspectNode({
    deps: fakeSystem(host),
    providers: {},
    home,
    latest: {},
    now: 1000,
    force: false,
  });

  return items.find(item => item.id === SYSTEM_NODE_TARGET);
};

describe('how Node.js is installed', () => {
  it('lets the root helper update a release folder behind a link', async () => {
    const node = await nodeItem(releaseHost(helperFiles(HOME)));

    assert.deepEqual(
      [node?.install, node?.applicable, node?.state, node?.latest],
      ['tarball', true, 'outdated', '24.14.0']
    );
    assert.equal(node?.command, null);
    assert.equal(node?.source, 'nodejs.org v24');
  });

  it('keeps the helper disabled if either Debian ownership lookup fails', async () => {
    const host = releaseHost(helperFiles(HOME));
    for (const file of [LINK, `${OLD}/bin/node`]) {
      const node = await nodeItem({
        ...host,
        execPath: LINK,
        commands: {
          ...host.commands,
          [`dpkg-query -S ${file}`]: { code: 2 },
        },
      });
      assert.equal(node?.applicable, false);
      assert.equal(node.command, null);
      assert.equal(node.state, 'unknown');
    }
  });

  it('shows the helper’s install while root has not run it', async () => {
    const node = await nodeItem(releaseHost());

    assert.equal(node?.applicable, false);
    assert.equal(
      node?.command,
      `sudo vespiary install system-updates --vespiary-home ${HOME}`
    );
    assert.match(node?.note ?? '', /once root installs its helper/);
  });

  it('updates nothing off apt, nor a release folder no link leads to', async () => {
    const node = `${OLD}/bin/node`;
    const pacman = releaseHost({
      ...helperFiles(HOME),
      bins: { node: LINK, pacman: '/usr/bin/pacman' },
      commands: {
        [`${node} --version`]: { stdout: 'v24.13.0\n' },
        [`${LINK} --version`]: { stdout: 'v24.13.0\n' },
        [`pacman -Qoq ${node}`]: {
          code: 1,
          stderr: `error: No package owns ${node}\n`,
        },
      },
    });
    const offApt = await nodeItem(pacman);
    assert.equal(offApt?.applicable, false);
    assert.match(offApt?.note ?? '', /Debian and Ubuntu only/);

    const host = releaseHost(helperFiles(HOME));
    const other = await nodeItem({
      ...host,
      bins: { ...host.bins, node: '/usr/bin/node' },
    });
    assert.equal(other?.applicable, false);
    assert.match(other?.note ?? '', /no link on PATH leads to/);
  });

  it('says a restart would keep the release when the daemon starts its binary itself', async () => {
    const host = releaseHost(helperFiles(HOME));

    for (const over of [
      { bins: { ...host.bins, node: `${OLD}/bin/node` } },
      { argv0: `${OLD}/bin/node` },
    ]) {
      const node = await nodeItem({ ...host, ...over });

      assert.equal(node?.applicable, false);
      assert.match(
        node?.note ?? '',
        /starts \/opt\/node-v24\.13\.0-linux-x64\/bin\/node itself/
      );
    }

    const linked = await nodeItem({ ...host, argv0: LINK });
    assert.equal(linked?.applicable, true, 'the unit starts the link');
  });

  it('updates no release folder holding global npm packages, nor one the helper does not switch', async () => {
    const host = releaseHost(helperFiles(HOME));
    const packages = await nodeItem({
      ...host,
      dirs: {
        [`${OLD}/lib/node_modules`]: ['corepack', 'npm', '@anthropic-ai'],
      },
    });
    assert.equal(packages?.applicable, false);
    assert.match(packages?.note ?? '', /global npm packages \(@anthropic-ai\)/);

    const installed = helperFiles(HOME);
    const config = JSON.parse(
      installed.files?.[SYSTEM_UPDATE_FILES.config] ?? '{}'
    );
    const elsewhere = await nodeItem({
      ...releaseHost(),
      existing: installed.existing,
      files: {
        [SYSTEM_UPDATE_FILES.config]: JSON.stringify({
          ...config,
          node: `${OLD}/bin/node`,
        }),
      },
    });
    assert.equal(elsewhere?.applicable, false);
    assert.match(
      elsewhere?.note ?? '',
      /helper switches \/opt\/node-v24\.13\.0-linux-x64\/bin\/node, not a link/
    );
    assert.equal(
      elsewhere?.command,
      `sudo vespiary install system-updates --vespiary-home ${HOME}`
    );
  });

  it('waits for a restart once the links lead to the newer release', async () => {
    const host = releaseHost(helperFiles(HOME));
    const node = await nodeItem({
      ...host,
      links: { ...host.links, [LINK]: `${NEW}/bin/node` },
      commands: {
        ...host.commands,
        [`${LINK} --version`]: { stdout: 'v24.14.0\n' },
      },
    });

    assert.deepEqual(
      [node?.installed, node?.state, node?.restartPending],
      ['24.13.0', 'current', true]
    );
    assert.equal(node?.command, 'systemctl --user restart vespiary');
    assert.equal(
      node?.note,
      '24.14.0 is installed: restart the daemon to run it'
    );
  });

  it('shows the restart, not an update, when a newer release came out before it', async () => {
    const host = releaseHost(helperFiles(HOME));
    const node = await nodeItem({
      ...host,
      links: { ...host.links, [LINK]: '/opt/node-v24.13.5-linux-x64/bin/node' },
      commands: {
        ...host.commands,
        [`${LINK} --version`]: { stdout: 'v24.13.5\n' },
      },
    });

    assert.deepEqual(
      [node?.state, node?.restartPending, node?.applicable],
      ['outdated', true, true]
    );
    assert.equal(node?.command, 'systemctl --user restart vespiary');
  });

  it('shows the commands for a tarball unpacked straight into /usr/local', async () => {
    const host = debianHost();
    const node = await nodeItem({
      ...host,
      execPath: LINK,
      existing: ['/usr/local/include/node/node_version.h'],
      commands: {
        ...host.commands,
        [`dpkg-query -S ${LINK}`]: { code: 1 },
        [`${LINK} --version`]: { stdout: 'v24.13.0\n' },
      },
    });

    assert.deepEqual([node?.install, node?.applicable], ['tarball', false]);
    assert.match(node?.note ?? '', /unpacked straight into \/usr\/local/);
    assert.equal(
      node?.command,
      [
        'work=$(mktemp -d)',
        'cd "$work"',
        `curl -fsSLO https://nodejs.org/dist/v24.14.0/node-v24.14.0-linux-${ARCH}.tar.xz`,
        'curl -fsSLO https://nodejs.org/dist/v24.14.0/SHASUMS256.txt',
        `awk -v file=node-v24.14.0-linux-${ARCH}.tar.xz 'substr($0, 67) == file' SHASUMS256.txt | sha256sum --check --strict`,
        `sudo tar -xJf node-v24.14.0-linux-${ARCH}.tar.xz -C /usr/local --strip-components=1 --no-same-owner`,
        'systemctl --user restart vespiary',
      ].join(' && ')
    );
  });

  it('names the version manager that installed it', async () => {
    const host = debianHost();
    const execPath =
      '/home/v/.local/share/fnm/node-versions/v24.13.0/installation/bin/node';
    const node = await nodeItem({
      ...host,
      execPath,
      commands: {
        ...host.commands,
        [`${execPath} --version`]: { stdout: 'v24.13.0\n' },
      },
    });

    assert.deepEqual([node?.install, node?.applicable], ['other', false]);
    assert.equal(node?.note, 'installed with fnm: update it with fnm');
  });

  const diversion =
    'local diversion from: /usr/bin/node\nlocal diversion to: /usr/bin/node.distrib\n';
  for (const { scenario, result, expected } of [
    {
      scenario: 'dpkg-query fails',
      result: { code: 2 },
      expected: /unknown.*dpkg-query/,
    },
    {
      scenario: 'a diversion lists no owner',
      result: { stdout: diversion },
      expected: /unknown.*dpkg-query/,
    },
    {
      scenario: 'two packages claim the same path',
      result: { stdout: 'nodejs: /usr/bin/node\nother: /usr/bin/node\n' },
      expected: /unknown.*dpkg-query/,
    },
    {
      scenario: 'a diversion also lists the nodejs owner',
      result: { stdout: `${diversion}nodejs:amd64: /usr/bin/node\n` },
      expected: /outdated.*apt-get install --only-upgrade -y nodejs/,
    },
  ]) {
    it(`updates check avoids extracting Node.js over /usr when ${scenario}`, async () => {
      const host = debianHost();
      const deps = fakeSystem({
        ...host,
        existing: ['/usr/include/node/node_version.h'],
        commands: {
          ...host.commands,
          'dpkg-query -S /usr/bin/node': result,
          'apt-cache policy nodejs': {
            stdout:
              'nodejs:\n  Installed: 24.12.0-1nodesource1\n  Candidate: 24.14.0-1nodesource1\n',
          },
        },
      });
      await using daemon = await startTestDaemon({
        modules: [createUpdatesModule({ deps, scanIntervalMs: 0 })],
      });
      const check = await runCli(['updates', 'check'], {
        env: { VESPIARY_SOCKET: daemon.socket },
      });
      assert.equal(check.code, 0, check.stderr);
      const row = check.stdout.match(/^system:node\s.*$/m)?.[0];
      assert.ok(row, check.stdout);
      assert.doesNotMatch(row, /tarball|sudo tar/);
      assert.match(row, expected);
    });
  }

  it('waits for a restart after apt upgraded the nodejs package', async () => {
    const host = debianHost();
    const node = await nodeItem({
      ...host,
      runningNode: '24.13.0',
      commands: {
        ...host.commands,
        '/usr/bin/node --version': { stdout: 'v24.14.0\n' },
        'dpkg-query -S /usr/bin/node': { stdout: 'nodejs: /usr/bin/node' },
        'apt-cache policy nodejs': {
          stdout:
            'nodejs:\n  Installed: 24.14.0-1nodesource1\n  Candidate: 24.14.0-1nodesource1\n',
        },
      },
    });

    assert.deepEqual(
      [node?.install, node?.installed, node?.state, node?.restartPending],
      ['package', '24.13.0', 'current', true]
    );
    assert.equal(node?.command, 'systemctl --user restart vespiary');
  });
});

describe('Node.js updates', () => {
  /** @type {TestDaemon} */
  let daemon;
  /** @type {string} */
  let nodeId;
  /** @type {FakeSystem} */
  const host = releaseHost();
  const deps = fakeSystem(host);
  /** @type {string[]} */
  const requests = [];

  /**
   * Calls the API on the daemon started for the current test.
   * @param {string} path - API path
   * @param {unknown} [body] - Request payload
   * @param {string} [method] - HTTP method
   * @returns {ReturnType<typeof callUpdatesApi>}
   */
  const call = (path, body, method) =>
    callUpdatesApi(daemon, path, body, method);

  /** @returns {Promise<any>} This node's row of GET /updates */
  const self = async () => {
    const { body } = await call('/updates');
    return body.nodes[0];
  };

  /**
   * @param {Record<string, unknown>} body
   * @returns {ReturnType<typeof callUpdatesApi>}
   */
  const apply = body =>
    call('/updates/apply', {
      target: SYSTEM_NODE_TARGET,
      confirm: SYSTEM_NODE_TARGET,
      mode: 'after-drain',
      ...body,
    });

  before(async () => {
    // The helper as root would run it: the links now lead to the release.
    host.onStart = (_path, text) => {
      requests.push(text);
      const request = JSON.parse(text);
      host.links = { ...host.links, [LINK]: `${NEW}/bin/node` };
      host.commands = {
        ...host.commands,
        [`${LINK} --version`]: { stdout: `v${request.node}\n` },
      };
      /** @type {Record<string, string>} */ (host.files)[
        SYSTEM_UPDATE_FILES.result
      ] = JSON.stringify({
        version: HELPER_PROTOCOL,
        id: request.id,
        ok: true,
        startedAt: 1,
        finishedAt: 2,
        packages: [{ name: 'node', from: '24.13.0', to: request.node }],
        skipped: [],
      });
    };
    daemon = await startTestDaemon({
      modules: [
        createClusterModule(),
        createUpdatesModule({
          deps,
          scanIntervalMs: 3_600_000,
          firstScanDelayMs: 3_600_000,
          tickMs: 20,
        }),
      ],
    });
    nodeId = daemon.daemon.ctx.nodeId;
  });

  after(async () => {
    await daemon.stop();
  });

  it('refuses while the helper is not installed, and shows its install', async () => {
    await call('/updates/check', {});
    const refused = await apply({});

    assert.equal(refused.status, 409);
    assert.match(refused.body.error.message, /helper is not installed/);
    assert.match(
      refused.body.error.details.command,
      /^sudo vespiary install system-updates/
    );
  });

  it('wants the target typed, and only the latest release of the line', async () => {
    Object.assign(host, helperFiles(daemon.daemon.ctx.paths.home));
    await call('/updates/check', {});

    const typo = await apply({ confirm: 'node' });
    assert.equal(typo.status, 400);
    const other = await apply({ version: '24.13.5' });
    assert.equal(other.status, 400);
    assert.match(
      other.body.error.message,
      /latest release of its line, 24\.14\.0/
    );
  });

  it('runs the helper on the approved version, then waits for a restart', async () => {
    const owner = await daemon.services.people.create({
      name: 'Owner',
      roles: ['owner'],
    });
    const post = await ownerPost(daemon, owner.id);
    const asked = await post('/updates/apply', {
      target: SYSTEM_NODE_TARGET,
      confirm: SYSTEM_NODE_TARGET,
      mode: 'after-drain',
      version: '24.14.0',
    });
    assert.equal(asked.status, 202);
    const { request } = asked.body;
    assert.deepEqual(
      [request.state, request.version, request.packages],
      ['approval', '24.14.0', undefined]
    );

    const approval = await daemon.services.approvals.get(request.approval.ref);
    assert.equal(approval.kind, 'updates.system');
    assert.match(
      approval.summary,
      /Update Node\.js on .* 24\.13\.0 → 24\.14\.0/
    );
    assert.match(approval.summary, /release keys/);
    assert.deepEqual(approval.detail.nodejs, {
      from: '24.13.0',
      to: '24.14.0',
    });
    assert.equal(deps.started.length, 0, 'the helper waits for the approval');

    const path = `/approvals/${approval.ref}/approve`;
    // Once the confirmation from before has ended, the session cannot.
    await ageSessions(daemon, 11 * 60_000);
    const stale = await post(path, { confirm: approval.ref });
    assert.equal(stale.status, 403);
    assert.equal(stale.body.error.code, 'E_CONFIRM');
    const fresh = await ownerPost(daemon, owner.id);
    const unconfirmed = await fresh(path);
    assert.equal(unconfirmed.status, 403);
    const denied = await fresh(`/approvals/${approval.ref}/deny`, {
      confirm: approval.ref,
    });
    assert.equal(denied.status, 403);
    const approved = await fresh(path, { confirm: approval.ref });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.state, 'approved');
    const audit = await daemon.services.audit.list({
      action: 'approval.approve',
    });
    assert.equal(audit[0]?.target, approval.ref);
    assert.equal(audit[0]?.data.selfApproved, true);
    await waitUntil(async () => {
      const row = await self();
      return row.request === null;
    });

    assert.deepEqual(JSON.parse(requests[0] ?? ''), {
      version: HELPER_PROTOCOL,
      id: request.id,
      node: '24.14.0',
    });
    const row = await self();
    assert.deepEqual(
      [row.report.last.ok, row.report.last.from, row.report.last.to],
      [true, '24.13.0', '24.14.0']
    );
    assert.match(
      row.report.last.note,
      /upgraded node 24\.13\.0 → 24\.14\.0; the daemon runs the old Node\.js until it restarts/
    );
    const node = row.report.items.find(
      (/** @type {any} */ item) => item.id === SYSTEM_NODE_TARGET
    );
    assert.deepEqual(
      [node.restartPending, node.state, node.installed],
      [true, 'current', '24.13.0']
    );
    const drained = await daemon.services.nodes.get(nodeId);
    assert.equal(drained.draining, false, 'the node takes jobs again');

    const again = await apply({});
    assert.equal(again.status, 409);
    assert.match(again.body.error.message, /restart it first/);
  });
});
