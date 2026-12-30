import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { actionCell } from '#cli/commands/updates.mjs';
import { readText } from '#test/repo.mjs';

import { inspectNode } from '../inspect.mjs';
import { cachedLatest, githubRetryAt, vespiaryLatest } from '../latest.mjs';
import { syncBody } from '../schemas.mjs';
import { composeUpdateCommand, manualUpdateAction } from '../system.mjs';
import {
  aheadOfRelease,
  compareVersions,
  extractVersion,
  hasUpdate,
  isPrerelease,
  listedUpdate,
  stateOf,
  unchecked,
} from '../versions.mjs';
import {
  CLAUDE_BIN,
  CLAUDE_REAL,
  debianHost,
  fakeSystem,
  REGISTRY,
  RELEASE_URL,
} from './fake-system.mjs';

/** Where a prerelease node reads the releases. */
const RELEASES_URL =
  'https://api.github.com/repos/ovflowd/vespiary/releases?per_page=100';

const run = promisify(execFile);

/**
 * @import {
 * JsonResponse,
 * LatestCache,
 * LatestLookup,
 * UpdateItem,
 * } from '../types.d.ts'
 */

/**
 * Scans a fake system.
 *
 * @param {ReturnType<typeof fakeSystem>} deps - The system
 * @param {{ home?: string, providers?: Record<string, any> }} [options] -
 * The data folder and the providers settings
 * @returns {Promise<Map<string, UpdateItem>>} The items by id
 */
const scan = async (deps, options = {}) => {
  const items = await inspectNode({
    deps,
    providers: options.providers ?? {},
    home: options.home ?? '/home/v/.local/share/vespiary',
    latest: {},
    now: 1000,
    force: false,
  });

  return new Map(items.map(item => [item.id, item]));
};

describe('versions', () => {
  it('finds the version in a --version line', () => {
    assert.equal(extractVersion('git version 2.47.3'), '2.47.3');
    assert.equal(extractVersion('v24.12.0'), '24.12.0');
    assert.equal(extractVersion('tmux 3.5a'), '3.5');
    assert.equal(
      extractVersion('codex-cli 0.178.0-alpha.2'),
      '0.178.0-alpha.2'
    );
    assert.equal(extractVersion('no digits'), null);
  });

  it('orders versions numerically, a prerelease before its release', () => {
    assert.ok(compareVersions('2.10.0', '2.9.9') > 0);
    assert.ok(compareVersions('1.0.0-beta', '1.0.0') < 0);
    assert.equal(compareVersions('v1.2', '1.2.0'), 0);
  });

  it('orders prereleases by their numbers, as semver does', () => {
    assert.ok(compareVersions('0.3.0-rc.10', '0.3.0-rc.2') > 0);
    assert.ok(compareVersions('0.3.0-rc.2', '0.3.0-rc.1') > 0);
    assert.ok(compareVersions('1.0.0-alpha', '1.0.0-alpha.1') < 0);
    assert.ok(compareVersions('1.0.0-1', '1.0.0-alpha') < 0, 'numbers first');
    assert.ok(compareVersions('1.0.0-beta', '1.0.0-alpha.9') > 0);
    assert.equal(compareVersions('0.3.0-rc.1', '0.3.0-rc.1'), 0);
  });

  it('tells what can be updated, and a prerelease ahead of every release', () => {
    assert.equal(hasUpdate({ state: 'outdated' }), true);
    assert.equal(hasUpdate({ state: 'current', restartPending: true }), true);
    assert.equal(hasUpdate({ state: 'current' }), false);
    assert.equal(hasUpdate({ state: 'missing' }), false);
    assert.equal(
      listedUpdate({ kind: 'system', state: 'missing' }),
      true,
      'a tool Vespiary needs, not installed'
    );
    assert.equal(
      listedUpdate({ kind: 'agent', state: 'missing' }),
      false,
      'an agent CLI is a choice'
    );
    assert.equal(listedUpdate({ kind: 'agent', state: 'outdated' }), true);
    assert.equal(
      unchecked({ kind: 'system', state: 'unknown', install: 'other' }),
      true
    );
    assert.equal(
      unchecked({ kind: 'vespiary', state: 'unknown', install: 'image' }),
      true,
      'the image itself may be out of date'
    );
    assert.equal(
      unchecked({ kind: 'system', state: 'unknown', install: 'image' }),
      false,
      "the image's update brings its tools"
    );
    assert.equal(
      unchecked({ kind: 'system', state: 'current', install: 'package' }),
      false
    );
    /** @type {Pick<UpdateItem, 'kind' | 'state' | 'installed' | 'restartPending'>} */
    const rc = { kind: 'vespiary', state: 'current', installed: '0.3.0-rc.1' };
    assert.equal(aheadOfRelease(rc), true);
    assert.equal(aheadOfRelease({ ...rc, installed: '0.3.0' }), false);
    assert.equal(aheadOfRelease({ ...rc, kind: 'system' }), false);
    assert.equal(
      aheadOfRelease({ ...rc, restartPending: true }),
      false,
      'what runs is not what the state is about'
    );
    assert.equal(isPrerelease('0.3.0-rc.1'), true);
    assert.equal(isPrerelease(null), false);
  });

  it('compares package manager versions only for equality', () => {
    assert.equal(
      stateOf('1:2.47.2-1', '1:2.47.3-1', { exact: true }),
      'outdated'
    );
    assert.equal(
      stateOf('1:2.47.3-1', '1:2.47.3-1', { exact: true }),
      'current'
    );
    assert.equal(stateOf(null, '1.0.0'), 'missing');
    assert.equal(stateOf('1.0.0', null), 'unknown');
  });
});

describe('inspectNode', () => {
  it('lets the daemon update a CLI in a prefix it owns, and shows a command for one root owns', async () => {
    const items = await scan(fakeSystem(debianHost()));
    const claude = items.get('agent:claude');
    assert.deepEqual(
      {
        installed: claude?.installed,
        latest: claude?.latest,
        state: claude?.state,
        install: claude?.install,
        applicable: claude?.applicable,
        path: claude?.path,
      },
      {
        installed: '1.9.0',
        latest: '2.0.0',
        state: 'outdated',
        install: 'npm',
        applicable: true,
        path: CLAUDE_REAL,
      }
    );
    const codex = items.get('agent:codex');
    assert.equal(codex?.state, 'current');
    assert.equal(codex?.applicable, false);
    assert.equal(
      codex?.command,
      'sudo env NODE_DISABLE_COMPILE_CACHE=1 npm install --global --prefix /usr/local --no-fund --no-audit --allow-scripts=@openai/codex @openai/codex@0.178.0'
    );
  });

  it('reads system packages from apt, and Node.js from nodejs.org when apt did not install it', async () => {
    const items = await scan(fakeSystem(debianHost()));
    const git = items.get('system:git');
    assert.deepEqual(
      [git?.installed, git?.latest, git?.state, git?.source, git?.applicable],
      ['1:2.47.2-0.1', '1:2.47.3-0.1', 'outdated', 'apt', false]
    );
    assert.equal(
      git?.command,
      'sudo apt-get update && sudo apt-get install --only-upgrade -y git'
    );
    const node = items.get('system:node');
    assert.deepEqual(
      [node?.installed, node?.latest, node?.state],
      ['24.12.0', '24.14.0', 'outdated'],
      'the newest release of the same major line'
    );
    const tmux = items.get('system:tmux');
    assert.equal(tmux?.state, 'missing');
    assert.equal(tmux?.command, 'sudo apt-get install -y tmux');
    assert.equal(items.has('system:docker'), false, 'docker only when present');
  });

  it('never offers to update Vespiary itself, and says when a restart is pending', async () => {
    const deps = fakeSystem({
      ...debianHost(),
      packageRoot: '/usr/lib/node_modules/vespiary',
      diskVersion: '0.2.0',
    });
    const items = await scan(deps, { home: '/var/lib/vespiary' });
    const self = items.get('vespiary');
    assert.equal(self?.applicable, false);
    assert.equal(self?.installed, '0.1.0');
    assert.equal(self?.restartPending, true);
    assert.equal(self?.state, 'current', 'what is on disk is the latest');
    assert.match(self?.command ?? '', /^printf /);
    const behind = await scan(
      fakeSystem({
        ...debianHost(),
        packageRoot: '/usr/lib/node_modules/vespiary',
      }),
      { home: '/var/lib/vespiary' }
    );
    // One step per element: the release's tarball and SHA256SUMS, the
    // check, then npm installs the checked file, never a registry name.
    assert.deepEqual(
      String(behind.get('vespiary')?.command).split(' && ').slice(0, -1),
      [
        'work=$(mktemp -d)',
        'cd "$work"',
        'curl -fsSLO https://github.com/ovflowd/vespiary/releases/download/v0.2.0/vespiary-0.2.0.tgz',
        'curl -fsSLO https://github.com/ovflowd/vespiary/releases/download/v0.2.0/SHA256SUMS',
        "awk -v file=vespiary-0.2.0.tgz 'substr($0, 67) == file' SHA256SUMS | sha256sum --check --strict",
        'sudo env NODE_DISABLE_COMPILE_CACHE=1 npm install --global --engine-strict --prefix /usr ./vespiary-0.2.0.tgz',
      ]
    );
    assert.equal(
      behind.get('vespiary')?.source,
      'GitHub releases ovflowd/vespiary'
    );
    const owned = await scan(
      fakeSystem({
        ...debianHost(),
        packageRoot: '/home/v/.local/lib/node_modules/vespiary',
      })
    );
    const steps = String(owned.get('vespiary')?.command).split(' && ');
    assert.equal(
      steps.slice(-3, -1).join(' && '),
      '(umask go-w && npm install --global --engine-strict --prefix /home/v/.local ./vespiary-0.2.0.tgz)',
      'no sudo for a prefix the daemon owns'
    );
  });

  it('requires a service unit refresh before restarting an updated daemon', async t => {
    const packageRoot = '/usr/lib/node_modules/vespiary';
    const checkout = '/opt/vespiary';
    const host = debianHost();
    const managed = {
      packageRoot,
      commands: {
        ...host.commands,
        [`dpkg-query -S ${packageRoot}/package.json`]: {
          stdout: `vespiary: ${packageRoot}/package.json`,
        },
        'apt-cache policy vespiary': {
          stdout: 'vespiary:\n  Installed: 0.1.0\n  Candidate: 0.2.0\n',
        },
      },
    };

    /** @type {[string, Parameters<typeof fakeSystem>[0], RegExp][]} */
    const cases = [
      ['tarball', { packageRoot }, /npm install/],
      [
        'checkout',
        { packageRoot: checkout, existing: [`${checkout}/.git`] },
        /git -C/,
      ],
      ['system package', managed, /apt install/],
    ];
    for (const [kind, setup, install] of cases) {
      for (const diskVersion of ['0.1.0', '0.2.0']) {
        await t.test(`${kind}, ${diskVersion} on disk`, async () => {
          const deps = fakeSystem({ ...host, ...setup, diskVersion });
          const items = await scan(deps, { home: '/var/lib/vespiary' });
          const self = items.get('vespiary');
          const steps = (self?.command ?? '').split(' && ');
          const pending = diskVersion === '0.2.0';
          assert.equal(self?.restartPending, pending);
          if (pending) {
            assert.equal(steps.length, 1);
          } else {
            assert.match(steps.slice(0, -1).join(' && '), install);
          }
          const instructions = steps.at(-1) ?? '';
          assert.match(
            instructions,
            /^printf .*Before restarting, rerun vespiary install service/
          );
          assert.match(
            instructions,
            /--systemd-system.*--systemd-user.*--home.*--config.*--user.*restart vespiary/
          );
          assert.match(
            self?.note ?? '',
            /Before restarting, rerun vespiary install service/
          );
        });
      }
    }
  });

  it('asks GitHub, never npm, for the latest Vespiary', async () => {
    const deps = fakeSystem(debianHost());
    const items = await scan(deps);
    assert.equal(items.get('vespiary')?.latest, '0.2.0');
    assert.ok(deps.fetched.includes(RELEASE_URL));
    const fromNpm = deps.fetched.filter(url => {
      const parsed = URL.parse(url);

      return (
        parsed?.hostname === 'registry.npmjs.org' &&
        parsed.pathname.startsWith('/vespiary')
      );
    });
    assert.deepEqual(fromNpm, []);
  });

  it('offers a prerelease the newer prereleases of its own line, and says when it is ahead of every release', async () => {
    const releases = (/** @type {string[][]} */ ...tags) => ({
      [RELEASES_URL]: tags.map(([tag, kind]) => ({
        tag_name: tag,
        prerelease: kind === 'pre',
        draft: kind === 'draft',
      })),
    });
    const behind = fakeSystem({
      ...debianHost(),
      packageRoot: '/home/v/.local/lib/node_modules/vespiary',
      diskVersion: '0.3.0-rc.1',
      registry: {
        ...REGISTRY,
        ...releases(
          ['v0.4.0-rc.1', 'pre'],
          ['v0.3.0-rc.3', 'draft'],
          ['v0.3.0-rc.2', 'pre'],
          ['v0.3.0-rc.1', 'pre'],
          ['v0.2.0', 'release']
        ),
      },
    });
    behind.runningVersion = '0.3.0-rc.1';
    const offeredItems = await scan(behind);
    const offered = offeredItems.get('vespiary');
    assert.equal(offered?.latest, '0.3.0-rc.2', 'not another line, no draft');
    assert.equal(offered?.state, 'outdated');
    assert.match(String(offered?.command), /vespiary-0\.3\.0-rc\.2\.tgz/);
    assert.ok(behind.fetched.includes(RELEASES_URL));
    assert.ok(!behind.fetched.includes(RELEASE_URL), 'one call, not two');

    const ahead = fakeSystem({
      ...debianHost(),
      diskVersion: '0.3.0-rc.1',
      registry: {
        ...REGISTRY,
        ...releases(['v0.3.0-rc.1', 'pre'], ['v0.2.0', 'release']),
      },
    });
    ahead.runningVersion = '0.3.0-rc.1';
    const currentItems = await scan(ahead);
    const current = currentItems.get('vespiary');
    assert.equal(current?.state, 'current');
    assert.equal(current?.note, 'newer than the latest release 0.2.0');
    assert.ok(current && aheadOfRelease(current));

    const released = fakeSystem({
      ...debianHost(),
      diskVersion: '0.3.0-rc.1',
      registry: {
        ...REGISTRY,
        ...releases(['v0.3.0', 'release'], ['v0.3.0-rc.1', 'pre']),
      },
    });
    released.runningVersion = '0.3.0-rc.1';
    const finalItems = await scan(released);
    const final = finalItems.get('vespiary');
    assert.equal(final?.latest, '0.3.0', 'the release of its line');
    assert.equal(final?.state, 'outdated');

    const none = fakeSystem({
      ...debianHost(),
      diskVersion: '0.3.0-rc.1',
      registry: { ...REGISTRY, ...releases(['v0.3.0-rc.1', 'pre']) },
    });
    none.runningVersion = '0.3.0-rc.1';
    const onlyItems = await scan(none);
    const only = onlyItems.get('vespiary');
    assert.equal(only?.note, 'no release is out yet, only pre-releases');

    const odd = fakeSystem({
      ...debianHost(),
      diskVersion: '0.3.0-rc.1',
      registry: {
        ...REGISTRY,
        [RELEASES_URL]: [
          { tag_name: 'nightly', prerelease: true },
          { tag_name: 'v0.3.0-rc.2', prerelease: true },
          { tag_name: 'v0.2.0', prerelease: false },
        ],
      },
    });
    odd.runningVersion = '0.3.0-rc.1';
    const oddItems = await scan(odd);
    assert.equal(
      oddItems.get('vespiary')?.latest,
      '0.3.0-rc.2',
      'a tag that is no version is skipped, not the lookup failed'
    );

    const waiting = fakeSystem({
      ...debianHost(),
      diskVersion: '0.3.0-rc.2',
      registry: {
        ...REGISTRY,
        ...releases(['v0.3.0-rc.2', 'pre'], ['v0.2.0', 'release']),
      },
    });
    waiting.runningVersion = '0.3.0-rc.1';
    const waitingItems = await scan(waiting);
    const restart = waitingItems.get('vespiary');
    assert.equal(restart?.restartPending, true);
    assert.match(restart?.note ?? '', /^0\.3\.0-rc\.2 is installed\./);
    assert.ok(restart && !aheadOfRelease(restart), 'a restart, not ahead');
  });

  it('reports Ollama when it is there: its package, else its GitHub releases', async () => {
    const host = debianHost();
    const without = await scan(fakeSystem(host));
    assert.equal(without.has('system:ollama'), false);
    const scripted = fakeSystem({
      ...host,
      bins: { ...host.bins, ollama: '/usr/local/bin/ollama' },
      commands: {
        ...host.commands,
        '/usr/local/bin/ollama --version': {
          stdout: 'ollama version is 0.13.0\n',
        },
      },
      registry: {
        ...host.registry,
        'https://api.github.com/repos/ollama/ollama/releases/latest': {
          tag_name: 'v0.13.4',
        },
      },
    });
    const ollamaItems = await scan(scripted);
    const ollama = ollamaItems.get('system:ollama');
    assert.equal(ollama?.installed, '0.13.0');
    assert.equal(ollama?.latest, '0.13.4');
    assert.equal(ollama?.state, 'outdated');
    assert.equal(ollama?.command, null);
    assert.equal(
      ollama?.note,
      'not from a package manager: update it the way you installed it'
    );
    const packaged = fakeSystem({
      ...host,
      bins: { ...host.bins, ollama: '/usr/bin/ollama' },
      commands: {
        ...host.commands,
        '/usr/bin/ollama --version': { stdout: 'ollama version is 0.13.0\n' },
        'dpkg-query -S /usr/bin/ollama': { stdout: 'ollama: /usr/bin/ollama' },
        'apt-cache policy ollama': {
          stdout: 'ollama:\n  Installed: 0.13.0-1\n  Candidate: 0.13.4-1\n',
        },
      },
    });
    const fromAptItems = await scan(packaged);
    const fromApt = fromAptItems.get('system:ollama');
    assert.equal(fromApt?.source, 'apt');
    assert.equal(fromApt?.latest, '0.13.4-1');
    assert.match(
      String(fromApt?.command),
      /apt-get install --only-upgrade -y ollama/
    );
  });

  it('says when nothing is released yet, and shows no install command', async () => {
    const deps = fakeSystem({
      ...debianHost(),
      packageRoot: '/usr/lib/node_modules/vespiary',
      responses: {
        [RELEASE_URL]: { status: 404, headers: {}, body: { message: 'x' } },
      },
    });
    const items = await scan(deps);
    const self = items.get('vespiary');
    assert.equal(self?.latest, null);
    assert.equal(self?.state, 'unknown');
    assert.equal(self?.command, null);
    assert.equal(self?.note, 'no release published yet');
  });

  it('shell-quotes the paths in the commands it shows', async () => {
    const root = "/home/v/my apps/vespi'ary";
    const deps = fakeSystem({
      ...debianHost(),
      links: { [CLAUDE_BIN]: CLAUDE_REAL.replace('/home/v/.local', root) },
      readOnly: [root],
      packageRoot: root,
      existing: [`${root}/.git`],
    });
    const items = await scan(deps);
    assert.equal(
      items.get('agent:claude')?.command,
      String.raw`sudo env NODE_DISABLE_COMPILE_CACHE=1 npm install --global --prefix '/home/v/my apps/vespi'\''ary' --no-fund --no-audit --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@2.0.0`
    );
    assert.equal(
      items.get('vespiary')?.command?.split(' && ').slice(0, 2).join(' && '),
      String.raw`git -C '/home/v/my apps/vespi'\''ary' pull --ff-only && npm --prefix '/home/v/my apps/vespi'\''ary' ci --omit=dev`
    );
  });

  it('reports the OpenSSH client when it is there, and leaves it out when not', async () => {
    const host = debianHost();
    const without = await scan(fakeSystem(host));
    assert.equal(without.has('system:openssh'), false);
    const withSsh = await scan(
      fakeSystem({
        ...host,
        bins: { ...host.bins, ssh: '/usr/bin/ssh' },
        commands: {
          ...host.commands,
          '/usr/bin/ssh -V': {
            stdout: 'OpenSSH_9.6p1 Debian-4, OpenSSL 3.0\n',
          },
          'dpkg-query -S /usr/bin/ssh': {
            stdout: 'openssh-client: /usr/bin/ssh',
          },
          'apt-cache policy openssh-client': {
            stdout:
              'openssh-client:\n  Installed: 1:9.6p1-4\n  Candidate: 1:9.6p1-4\n',
          },
        },
      })
    );
    const ssh = withSsh.get('system:openssh');
    assert.equal(ssh?.state, 'current');
    assert.equal(ssh?.installed, '1:9.6p1-4');
  });

  it('in a container, points at the image for the system, Vespiary and baked-in CLIs', async () => {
    const deps = fakeSystem({
      bins: { claude: '/opt/agents/bin/claude', git: '/usr/bin/git' },
      links: {
        '/opt/agents/bin/claude':
          '/opt/agents/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe',
      },
      readOnly: ['/opt', '/usr'],
      existing: ['/.dockerenv'],
      registry: REGISTRY,
      commands: {
        '/opt/agents/bin/claude --version': { stdout: '2.0.0 (Claude Code)' },
        '/usr/bin/git --version': { stdout: 'git version 2.47.3' },
      },
    });
    const items = await scan(deps);
    const claude = items.get('agent:claude');
    assert.equal(claude?.install, 'image');
    assert.equal(claude?.applicable, false);
    assert.match(String(claude?.command), /CLAUDE_CODE_VERSION=2\.0\.0/);
    // Copying the command must not accept the terms, so only the note says how.
    assert.doesNotMatch(String(claude?.command), /ACCEPT_AGENT_TERMS/);
    assert.match(String(claude?.note), /ACCEPT_AGENT_TERMS=true/);
    assert.equal(items.get('system:git')?.install, 'image');
    assert.equal(items.get('vespiary')?.command, composeUpdateCommand('0.2.0'));
  });

  it('only offers a container upgrade to a known newer release', async t => {
    const installed = '0.3.0-rc.4';
    const cases = [
      { name: 'offline', latest: null, state: 'unknown' },
      { name: 'older stable release', latest: '0.2.0', state: 'current' },
      { name: 'equal prerelease', latest: installed, state: 'current' },
      { name: 'newer prerelease', latest: '0.3.0-rc.5', state: 'outdated' },
    ];
    for (const [deployment, env] of /** @type {const} */ ([
      ['Compose', {}],
      ['Cluster Compose', { VESPIARY_COMPOSE_FILE: 'compose.cluster.yaml' }],
      ['Helm', { KUBERNETES_SERVICE_HOST: 'cluster' }],
    ])) {
      for (const { name, latest, state } of cases) {
        await t.test(`${deployment}: ${name}`, async () => {
          const items = await scan(
            fakeSystem({
              diskVersion: installed,
              existing: ['/.dockerenv'],
              env,
              registry: latest
                ? {
                    [RELEASES_URL]: [
                      {
                        tag_name: `v${latest}`,
                        prerelease: isPrerelease(latest),
                        draft: false,
                      },
                    ],
                  }
                : {},
            })
          );
          const self = items.get('vespiary');
          assert.equal(self?.state, state);
          assert.equal(self?.latest, latest);
          if (state === 'outdated') {
            assert.ok(latest && self?.command?.includes(latest));
            const sync = syncBody.safeParse({
              report: {
                nodeId: 'satellite',
                checkedAt: 1000,
                latestCheckedAt: 1000,
                items: [self],
                last: null,
              },
            });
            assert.ok(sync.success, sync.error?.message);
          } else {
            assert.equal(self?.command, null);
          }
        });
      }
    }
  });

  it('preserves Helm tag and digest pinning when upgrading', async t => {
    try {
      await run('jq', ['--version']);
    } catch {
      t.skip('jq is required by the Helm update command');
      return;
    }
    const items = await scan(
      fakeSystem({
        env: { KUBERNETES_SERVICE_HOST: 'cluster' },
        registry: REGISTRY,
      })
    );
    const command = items.get('vespiary')?.command;
    assert.ok(command);
    const capture = String.raw`helm() {
      case "$*" in
        'get values <release> --all --output json') printf '%s\n' "$TEST_VALUES" ;;
        'upgrade <release> <chart> '*) printf '%s\n' "$@" ;;
        *) return 2 ;;
      esac
    }
    docker() {
      [ "$#" = 6 ] && [ "$1 $2 $3 $4" = 'buildx imagetools inspect --format' ] &&
        [ "$5" = '{{.Manifest.Digest}}' ] && [ "$6" = 'registry.example/vespiary:0.2.0' ] &&
        [ -n "$TEST_DIGEST" ] || return 2
      printf '%s\n' "$TEST_DIGEST"
    }`;
    const oldDigest = `sha256:${'a'.repeat(64)}`;
    const newDigest = `sha256:${'b'.repeat(64)}`;
    const cases = [
      { name: 'existing tag', digest: '', resolved: '' },
      { name: 'existing digest', digest: oldDigest, resolved: newDigest },
      {
        name: 'registry lookup fails',
        digest: oldDigest,
        resolved: '',
        fails: true,
      },
      {
        name: 'invalid registry digest',
        digest: oldDigest,
        resolved: 'invalid',
        fails: true,
      },
    ];
    for (const { name, digest, resolved, fails } of cases) {
      await t.test(name, async () => {
        const update = run('sh', ['-c', `${capture}\n${command}`], {
          env: {
            PATH: process.env.PATH,
            TEST_VALUES: JSON.stringify({
              image: { repository: 'registry.example/vespiary', digest },
            }),
            TEST_DIGEST: resolved,
          },
        });
        if (fails) {
          await assert.rejects(update, {
            code: 1,
            stderr: /Could not resolve the release digest/,
            stdout: '',
          });
          return;
        }
        const { stdout } = await update;
        const args = [
          'upgrade',
          '<release>',
          '<chart>',
          '--reuse-values',
          '--set-string',
          'image.tag=0.2.0',
        ];
        if (digest) {
          args.push('--set-string', `image.digest=${newDigest}`);
        }
        assert.deepEqual(stdout.trimEnd().split('\n'), args);
      });
    }
  });

  it('tells Compose operators to update files and prepare the host before upgrading', async t => {
    const items = await scan(
      fakeSystem({ existing: ['/.dockerenv'], registry: REGISTRY })
    );
    const update = items.get('vespiary');
    assert.ok(update?.command);
    const guide = await readText('docs/updates.md');

    for (const [site, text, nextStep] of /** @type {const} */ ([
      ['update report', update.note, 'Set VESPIARY_IMAGE'],
      ['CLI action', actionCell(update, { id: 'local' }), update.command],
      [
        'manual update error',
        manualUpdateAction(update, 'run '),
        update.command,
      ],
      ['updates guide', guide.replaceAll(/\s+/g, ' '), 'Set `VESPIARY_IMAGE'],
    ])) {
      await t.test(site, () => {
        assert.ok(text);
        assert.match(text, /use the Compose files from the target release/);
        assert.match(text, /prepare the host for .*review isolation/);
        const prepare = text.indexOf('prepare the host for');
        assert.ok(text.indexOf(nextStep, prepare) > prepare);
      });
    }
  });

  it('requires every shared-store member to exit before starting an upgraded member', async t => {
    for (const [platform, env] of /** @type {const} */ ([
      ['Compose', {}],
      ['Kubernetes', { KUBERNETES_SERVICE_HOST: 'kube' }],
    ])) {
      await t.test(platform, async () => {
        const items = await scan(
          fakeSystem({ env, existing: ['/.dockerenv'], registry: REGISTRY })
        );
        assert.match(
          items.get('vespiary')?.note ?? '',
          /stop every Vespiary member across all hosts or releases and wait for them to exit before starting any upgraded member/
        );
      });
    }
    for (const [file, stop, start] of [
      [
        'bare-metal',
        'stop every Vespiary member',
        'before starting any upgraded',
      ],
      ['coder', 'stop every Vespiary member', 'coder update <workspace>'],
      ['docker', 'stop every Vespiary', 'Start the upgraded services'],
      [
        'kubernetes',
        'Wait until every Vespiary member pod has exited',
        'helm upgrade',
      ],
    ]) {
      await t.test(file, async () => {
        const guide = await readText(`docs/deployment/${file}.md`);
        const upgrade =
          guide.split('## Upgrades\n')[1]?.replaceAll(/\s+/g, ' ') ?? '';
        assert.ok(upgrade.includes(stop), stop);
        assert.ok(upgrade.indexOf(start) > upgrade.indexOf(stop), start);
      });
    }
  });

  it('reports a missing CLI with the install command, and an unknown latest when offline', async () => {
    const deps = fakeSystem({ bins: { git: '/usr/bin/git' } });
    const items = await scan(deps);
    const claude = items.get('agent:claude');
    assert.equal(claude?.state, 'missing');
    assert.equal(claude?.command, 'vespiary install agents claude');
    assert.equal(items.get('vespiary')?.state, 'unknown');
    assert.match(String(items.get('vespiary')?.note), /latest unknown/);
  });

  it("uses a provider's command setting to find its CLI", async () => {
    const deps = fakeSystem({
      ...debianHost(),
      bins: { ...debianHost().bins, 'my-claude': CLAUDE_BIN, claude: '' },
    });
    const items = await scan(deps, {
      providers: { claude: { command: 'my-claude' } },
    });
    assert.equal(items.get('agent:claude')?.installed, '1.9.0');
  });
});

describe('cachedLatest', () => {
  it('reuses a fresh answer, asks again when forced, and keeps the last version when a lookup fails', async () => {
    /** @type {LatestCache} */
    const cache = {};
    let calls = 0;
    const lookup = async () => {
      calls += 1;
      if (calls > 2) {
        throw new Error('offline');
      }
      return `1.0.${calls}`;
    };
    const first = await cachedLatest(
      cache,
      { key: 'k', now: 0, force: false },
      lookup
    );
    const again = await cachedLatest(
      cache,
      { key: 'k', now: 1, force: false },
      lookup
    );
    assert.equal(first.version, '1.0.1');
    assert.equal(again.version, '1.0.1');
    const forced = await cachedLatest(
      cache,
      { key: 'k', now: 2, force: true },
      lookup
    );
    assert.equal(forced.version, '1.0.2');
    const failed = await cachedLatest(
      cache,
      { key: 'k', now: 3, force: true },
      lookup
    );
    assert.deepEqual(failed, { version: '1.0.2', at: 3, error: 'offline' });
  });

  it('does not ask a source that asked to wait, not even when forced', async () => {
    /** @type {LatestCache} */
    const cache = {};
    let calls = 0;
    const lookup = async () => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error('limited'), { retryAt: 100 });
      }
      return { version: '1.0.0' };
    };
    const limited = await cachedLatest(
      cache,
      { key: 'k', now: 0, force: false },
      lookup
    );
    assert.deepEqual(limited, {
      version: null,
      at: 0,
      error: 'limited',
      retryAt: 100,
    });
    const waiting = await cachedLatest(
      cache,
      { key: 'k', now: 99, force: true },
      lookup
    );
    assert.equal(waiting, limited);
    assert.equal(calls, 1);
    const after = await cachedLatest(
      cache,
      { key: 'k', now: 100, force: true },
      lookup
    );
    assert.deepEqual(after, { version: '1.0.0', at: 100 });
  });
});

/**
 * The lookup against one fake answer.
 *
 * @param {JsonResponse} response - The answer
 * @param {number} [now] - The time
 * @returns {Promise<LatestLookup>}
 */
const lookupRelease = (response, now = 1_000_000) =>
  vespiaryLatest(fakeSystem({ responses: { [RELEASE_URL]: response } }), now);

describe('the latest Vespiary release on GitHub', () => {
  it('reads the tag without its v, and calls 404 no release yet', async () => {
    const found = await lookupRelease({
      status: 200,
      headers: { 'x-ratelimit-remaining': '59' },
      body: { tag_name: 'v0.3.0' },
    });
    assert.deepEqual(found, { version: '0.3.0' });
    const none = await lookupRelease({ status: 404, headers: {}, body: null });
    assert.deepEqual(none, { version: null });
  });

  it('waits for the reset when the limit is spent', async () => {
    const reset = 2_000;
    await assert.rejects(
      lookupRelease({
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(reset),
        },
        body: { message: 'API rate limit exceeded' },
      }),
      (/** @type {any} */ error) => {
        assert.equal(error.retryAt, reset * 1000);
        assert.match(error.message, /rate limit.*1970-01-01T00:33:20/);
        return true;
      }
    );
    const last = await lookupRelease({
      status: 200,
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(reset),
      },
      body: { tag_name: 'v0.3.0' },
    });
    assert.deepEqual(
      last,
      { version: '0.3.0', retryAt: reset * 1000 },
      'the answer that spent the limit says when to ask next'
    );
  });

  it('honours retry-after on 429, and waits a minute when nothing says how long', async () => {
    await assert.rejects(
      lookupRelease({
        status: 429,
        headers: { 'retry-after': '30' },
        body: null,
      }),
      { retryAt: 1_030_000 }
    );
    await assert.rejects(
      lookupRelease({ status: 403, headers: {}, body: null }),
      {
        retryAt: 1_060_000,
      }
    );
    assert.equal(
      githubRetryAt({ status: 200, headers: {}, body: null }, 0),
      null
    );
  });

  it('fails on any other answer or a body that is not a release', async () => {
    await assert.rejects(
      lookupRelease({ status: 500, headers: {}, body: null }),
      /answered 500/
    );
    await assert.rejects(
      lookupRelease({
        status: 200,
        headers: {},
        body: { tag_name: 'nightly' },
      })
    );
  });
});

describe('system tools from pacman', () => {
  it('reads padded pacman fields, and ignores the nodejs package for a Node.js from nvm', async () => {
    const node = '/home/v/.nvm/versions/node/v26.13.0/bin/node';
    const deps = fakeSystem({
      bins: { git: '/usr/bin/git', pacman: '/usr/bin/pacman' },
      registry: {
        'https://nodejs.org/dist/index.json': [{ version: 'v26.16.0' }],
      },
      commands: {
        '/usr/bin/git --version': { stdout: 'git version 2.56.1' },
        '/usr/bin/node --version': { stdout: 'v26.13.0' },
        [`pacman -Qoq ${node}`]: {
          code: 1,
          stderr: `error: No package owns ${node}\n`,
        },
        'pacman -Qoq /usr/bin/git': { stdout: 'git' },
        'pacman -Q git': { stdout: 'git 2.56.1-1\n' },
        'pacman -Si git': {
          stdout:
            'Repository      : core\nName            : git\nVersion         : 2.56.1-2\n',
        },
        'pacman -Q nodejs': { stdout: 'nodejs 26.15.0-1\n' },
        'pacman -Si nodejs': { stdout: 'Version         : 26.15.0-1\n' },
      },
    });
    const nvm = {
      ...deps,
      execPath: node,
    };
    nvm.run = async (command, args, options) =>
      deps.run(
        command === nvm.execPath ? '/usr/bin/node' : command,
        args,
        options
      );
    const items = await scan(nvm);
    const git = items.get('system:git');
    assert.deepEqual(
      [git?.installed, git?.latest, git?.state, git?.command],
      ['2.56.1-1', '2.56.1-2', 'outdated', 'sudo pacman -Syu']
    );
    const nodeItem = items.get('system:node');
    assert.deepEqual(
      [nodeItem?.installed, nodeItem?.latest, nodeItem?.install],
      ['26.13.0', '26.16.0', 'other']
    );
  });
});

describe('agent installation ownership', () => {
  const path = '/usr/bin/claude';
  const version = { [`${path} --version`]: { stdout: '1.9.0' } };

  for (const [candidate, state] of [
    ['1.8.9-1', 'waiting'],
    ['1.9.0-1', 'waiting'],
    ['1.9.1-1', 'outdated'],
    ['2.0.0-1', 'outdated'],
  ]) {
    it(`compares pacman's ${candidate} with its own installed version`, async () => {
      const items = await scan(
        fakeSystem({
          bins: { claude: path, pacman: '/usr/bin/pacman' },
          registry: REGISTRY,
          commands: {
            ...version,
            'vercmp 1.8.9-1 1.9.0-1': { stdout: '-1' },
            'vercmp 1.9.1-1 1.9.0-1': { stdout: '1' },
            'pacman -Qoq /usr/bin/claude': { stdout: 'claude-code\n' },
            'pacman -Q claude-code': { stdout: 'claude-code 1.9.0-1' },
            'pacman -Si claude-code': { stdout: `Version : ${candidate}` },
          },
        })
      );
      const cli = items.get('agent:claude');
      assert.deepEqual(
        [cli?.state, cli?.latest, cli?.command, cli?.applicable],
        [state, candidate, 'sudo pacman -Syu claude-code', false]
      );
      assert.match(String(cli?.note), /Latest in your package manager/);
    });
  }

  it('prefers the Debian owner of a symlink target over a writable npm prefix', async () => {
    const items = await scan(
      fakeSystem({
        bins: {
          claude: path,
          'apt-cache': '/usr/bin/apt-cache',
          dpkg: '/usr/bin/dpkg',
        },
        links: { [path]: CLAUDE_REAL },
        registry: REGISTRY,
        commands: {
          ...version,
          [`dpkg-query -S ${CLAUDE_REAL}`]: {
            stdout: `vendor-cli:amd64: ${CLAUDE_REAL}`,
          },
          '/usr/bin/dpkg --compare-versions 2.0.0-1 gt 1.9.0-1': { code: 0 },
          'apt-cache policy vendor-cli': {
            stdout: 'Installed: 1.9.0-1\nCandidate: 2.0.0-1',
          },
        },
      })
    );
    const cli = items.get('agent:claude');
    assert.deepEqual(
      [cli?.state, cli?.command, cli?.applicable],
      ['outdated', 'sudo apt install --only-upgrade vendor-cli', false]
    );
  });

  it('uses the cached RPM upgrade even when npm has a newer release', async () => {
    const items = await scan(
      fakeSystem({
        bins: { claude: path, dnf: '/usr/bin/dnf' },
        registry: REGISTRY,
        commands: {
          ...version,
          'rpm -q --queryformat %{VERSION}-%{RELEASE} claude-code': {
            stdout: '1.9.0-1',
          },
          'dnf --cacheonly --quiet repoquery --upgrades --latest-limit=1 --queryformat %{version}-%{release} claude-code':
            { stdout: '1.9.1-1' },
          'rpm -qf --queryformat %{NAME} /usr/bin/claude': {
            stdout: 'claude-code',
          },
        },
      })
    );
    assert.equal(
      items.get('agent:claude')?.command,
      'sudo dnf upgrade claude-code'
    );
    assert.equal(items.get('agent:claude')?.latest, '1.9.1-1');
  });

  for (const formula of ['node', 'node@24']) {
    it(`keeps global npm packages separate from Homebrew's ${formula} formula`, async () => {
      const prefix = `/opt/homebrew/Cellar/${formula}/24.13.0`;
      const node = `${prefix}/bin/node`;
      const real = CLAUDE_REAL.replace('/home/v/.local', prefix);
      const items = await scan(
        fakeSystem({
          bins: { claude: path },
          execPath: node,
          registry: REGISTRY,
          links: { [path]: real },
          commands: {
            ...version,
            [`${node} --version`]: { stdout: 'v24.13.0' },
            [`brew list --formula --versions ${formula}`]: {
              stdout: `${formula} 24.13.0`,
            },
            [`brew list --formula ${formula}`]: {
              stdout: `${node}\n${real}\n`,
            },
            [`brew info --json=v2 --formula ${formula}`]: {
              stdout:
                '{"formulae":[{"versions":{"stable":"24.14.0"}}],"casks":[]}',
            },
          },
        })
      );
      const cli = items.get('agent:claude');
      assert.deepEqual(
        [
          cli?.install,
          cli?.installed,
          cli?.latest,
          cli?.state,
          cli?.applicable,
        ],
        ['npm', '1.9.0', '2.0.0', 'outdated', true]
      );
      assert.equal(
        cli?.command,
        `npm install --global --prefix ${prefix} --no-fund --no-audit --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@2.0.0`
      );
      assert.equal(
        items.get('system:node')?.command,
        `brew upgrade --formula ${formula}`
      );
    });
  }

  it('withholds tarball instructions when Homebrew cannot list Node files on macOS ARM64', async t => {
    const { platform, arch } = process;
    t.after(() => {
      Object.defineProperty(process, 'platform', { value: platform });
      Object.defineProperty(process, 'arch', { value: arch });
    });
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    Object.defineProperty(process, 'arch', { value: 'arm64' });
    const prefix = '/opt/homebrew/Cellar/node@24/24.13.0';
    const node = `${prefix}/bin/node`;
    const items = await scan(
      fakeSystem({
        execPath: node,
        runningNode: '24.13.0',
        existing: [`${prefix}/include/node/node_version.h`],
        registry: debianHost().registry,
        commands: {
          [`${node} --version`]: { stdout: 'v24.13.0' },
          'brew list --formula --versions node@24': {
            stdout: 'node@24 24.13.0',
          },
          'brew list --formula node@24': { code: 1 },
          'brew info --json=v2 --formula node@24': {
            stdout:
              '{"formulae":[{"versions":{"stable":"24.14.0"}}],"casks":[]}',
          },
        },
      })
    );
    const item = items.get('system:node');
    assert.equal(item?.command, null);
    assert.equal(item.applicable, false);
    assert.equal(item.state, 'unknown');
    assert.match(item.note ?? '', /Homebrew/);
  });

  it('blocks npm installs when Homebrew cannot verify an agent in a writable prefix', async () => {
    for (const store of ['Cellar', 'Caskroom']) {
      const prefix = `/opt/homebrew/${store}/claude-code/1.9.0/libexec`;
      const items = await scan(
        fakeSystem({
          bins: { claude: path },
          links: { [path]: CLAUDE_REAL.replace('/home/v/.local', prefix) },
          registry: REGISTRY,
          commands: version,
        })
      );
      const cli = items.get('agent:claude');
      assert.equal(cli?.applicable, false);
      assert.equal(cli.command, null);
      assert.equal(cli.state, 'unknown');
    }
  });

  it('requires the exact executable in a Homebrew formula’s file list', async () => {
    const real = CLAUDE_REAL.replace(
      '/home/v/.local',
      '/opt/homebrew/Cellar/claude-code/1.9.0/libexec'
    );
    for (const listed of [false, true]) {
      const items = await scan(
        fakeSystem({
          bins: { claude: path },
          links: { [path]: real },
          registry: REGISTRY,
          commands: {
            ...version,
            'brew list --formula --versions claude-code': {
              stdout: 'claude-code 1.9.0',
            },
            'brew list --formula claude-code': {
              stdout: listed ? real : `${real}-helper`,
            },
          },
        })
      );
      const cli = items.get('agent:claude');
      assert.equal(cli?.install, listed ? 'package' : 'npm');
      assert.equal(
        cli?.command,
        listed
          ? 'brew upgrade --formula claude-code'
          : 'npm install --global --prefix /opt/homebrew/Cellar/claude-code/1.9.0/libexec --no-fund --no-audit --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@2.0.0'
      );
    }
  });

  it('checks a Homebrew cask and upgrades it without sudo', async () => {
    const items = await scan(
      fakeSystem({
        bins: { claude: path },
        registry: REGISTRY,
        links: { [path]: '/opt/homebrew/Caskroom/claude-code/1.9.0/claude' },
        commands: {
          ...version,
          'brew list --cask --versions claude-code': {
            stdout: 'claude-code 1.9.0',
          },
          'brew info --json=v2 --cask claude-code': {
            stdout: '{"formulae":[],"casks":[{"version":"2.0.0"}]}',
          },
        },
      })
    );
    assert.equal(
      items.get('agent:claude')?.command,
      'brew upgrade --cask claude-code'
    );
  });

  it('only treats the native installer layout as standalone', async () => {
    const native = await scan(
      fakeSystem({
        bins: { claude: path },
        links: { [path]: '/home/v/.local/share/claude/versions/1.9.0' },
        registry: REGISTRY,
        commands: version,
      })
    );
    assert.equal(native.get('agent:claude')?.install, 'native');
    const unknown = await scan(
      fakeSystem({
        bins: { claude: path, pacman: '/usr/bin/pacman' },
        links: { [path]: '/home/v/custom/claude' },
        registry: REGISTRY,
        commands: {
          ...version,
          'pacman -Qoq /usr/bin/claude': { stdout: 'bad;command' },
        },
      })
    );
    const cli = unknown.get('agent:claude');
    assert.equal(cli?.applicable, false);
    assert.equal(cli?.command, null);
    assert.match(String(cli?.docsUrl), /^https:\/\/code.claude.com/);
  });
});

describe('pacman and RPM file ownership', () => {
  const packageRoot = '/home/v/.local/lib/node_modules/vespiary';
  const node = '/usr/bin/node';
  const manifest = `${packageRoot}/package.json`;

  for (const { manager, query, unowned } of [
    {
      manager: 'pacman',
      query: 'pacman -Qoq',
      unowned: (/** @type {string} */ file) => ({
        code: 1,
        stderr: `error: No package owns ${file}\n`,
      }),
    },
    {
      manager: 'dnf',
      query: 'rpm -qf --queryformat %{NAME}',
      unowned: (/** @type {string} */ file) => ({
        code: 1,
        stdout: `file ${file} is not owned by any package\n`,
      }),
    },
  ]) {
    for (const { scenario, result } of [
      { scenario: 'times out', result: { code: null, errorCode: 'ETIMEDOUT' } },
      { scenario: 'exits with code 2', result: { code: 2 } },
      {
        scenario: 'reports a database error',
        result: { code: 1, stderr: 'error: could not open package database' },
      },
      { scenario: 'returns no owner on success', result: { code: 0 } },
      {
        scenario: 'returns ambiguous owners',
        result: { code: 0, stdout: 'vendor-one\nvendor-two\n' },
      },
      { scenario: 'confirms no owner', result: null },
    ]) {
      it(`only offers compatible updates when ${query} ${scenario}`, async () => {
        const items = await scan(
          fakeSystem({
            bins: {
              [manager]: `/usr/bin/${manager}`,
              claude: CLAUDE_BIN,
            },
            links: { [CLAUDE_BIN]: CLAUDE_REAL },
            packageRoot,
            existing: ['/usr/include/node/node_version.h'],
            registry: debianHost().registry,
            commands: {
              [`${node} --version`]: { stdout: 'v24.12.0' },
              [`${CLAUDE_BIN} --version`]: { stdout: '1.9.0' },
              [`${query} ${node}`]: result ?? unowned(node),
              [`${query} ${CLAUDE_BIN}`]: unowned(CLAUDE_BIN),
              [`${query} ${CLAUDE_REAL}`]: result ?? unowned(CLAUDE_REAL),
              [`${query} ${manifest}`]: result ?? unowned(manifest),
            },
          })
        );
        if (result === null) {
          assert.equal(items.get('system:node')?.install, 'tarball');
          assert.equal(items.get('agent:claude')?.applicable, true);
          if (process.platform === 'linux') {
            assert.match(items.get('vespiary')?.command ?? '', /npm install/);
          }
          return;
        }
        for (const id of ['system:node', 'agent:claude', 'vespiary']) {
          const item = items.get(id);
          assert.ok(item, id);
          assert.equal(item.command, null, id);
          assert.equal(item.applicable, false, id);
          assert.equal(item.state, 'unknown', id);
          assert.equal(item.source, manager, id);
          assert.match(item.note ?? '', /Check (pacman -Qoq|rpm -qf)/, id);
        }
      });
    }
  }
});
