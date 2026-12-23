import assert from 'node:assert/strict';
import {
  chmod,
  realpath,
  stat,
  link,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { SYSTEM_TOOLS } from '../constants.mjs';
import {
  ALLOWED_PACKAGES,
  aptCommands,
  aptEnv,
  checkRequestStat,
  HELPER_PROTOCOL,
  HelperError,
  loadConfig,
  parseRequest,
  readRequest,
  runHelper,
  upgrade,
  writeResult,
} from '../system-helper.mjs';

/** @import { HelperDeps } from '../system-helper.mjs' */

const UID = process.getuid?.() ?? 1000;

/** The Node.js paths of a config, which apt runs never read. */
const NODE_CONFIG = {
  node: '/usr/local/bin/node',
  keyring: '/usr/local/libexec/vespiary/node-release-keys.asc',
};

/**
 * The helper's system for apt runs: nothing is downloaded.
 *
 * @param {HelperDeps['run']} run - Runs a command
 * @param {() => number} now - The clock
 * @returns {HelperDeps} The system
 */
const helperDeps = (run, now) => ({
  run,
  now,
  download: async url => {
    throw new Error(`no download in an apt run: ${url}`);
  },
  owner: UID,
  top: '/',
});

/**
 * A stat of a file with the fields the helper checks.
 *
 * @param {{ file?: boolean, uid?: number, mode?: number, nlink?: number, size?: number }}
 * [over] - Fields to change
 * @returns {any} The stat
 */
const fakeStat = (over = {}) => ({
  isFile: () => over.file ?? true,
  uid: over.uid ?? 998,
  mode: over.mode ?? 0o100600,
  nlink: over.nlink ?? 1,
  size: over.size ?? 60,
});

/**
 * A request's text.
 *
 * @param {Record<string, unknown>} [over] - Fields to change or add
 * @returns {string} The JSON
 */
const requestText = (over = {}) =>
  JSON.stringify({
    version: HELPER_PROTOCOL,
    id: 'req-1',
    packages: ['git'],
    ...over,
  });

/**
 * A stand-in for apt and dpkg: dpkg lists what `installed` holds, and an
 * upgrade moves each package it names to `upgraded`.
 *
 * @param {{ installed: Record<string, string>, upgraded?: Record<string, string>, fail?: string }}
 * system - What is installed, what an upgrade brings, and the step to fail
 * @returns {{ run: any, calls: string[][] }} The runner and what it ran
 */
const fakeApt = system => {
  /** @type {string[][]} */
  const calls = [];
  const state = { ...system.installed };

  return {
    calls,
    run: async (/** @type {string[]} */ argv) => {
      calls.push(argv);

      if (argv[0] === '/usr/bin/dpkg-query') {
        const names = argv.slice(4);
        const output = names
          .filter(name => name in state)
          .map(name => `${name}\tii \t${state[name]}`)
          .join('\n');

        return { code: names.every(name => name in state) ? 0 : 1, output };
      }

      if (system.fail && argv.includes(system.fail)) {
        return { code: 100, output: 'E: Could not get lock' };
      }

      if (argv.includes('install')) {
        for (const name of argv.slice(
          argv.indexOf('--no-install-recommends') + 1
        )) {
          state[name] = system.upgraded?.[name] ?? state[name] ?? '';
        }
      }

      return { code: 0, output: '' };
    },
  };
};

describe('system update helper', () => {
  it('allows Vespiary’s own system tools and Node.js, and never Docker or Ollama', () => {
    for (const tool of SYSTEM_TOOLS) {
      const allowed = (tool.packages.apt ?? []).filter(name =>
        ALLOWED_PACKAGES.includes(name)
      );

      if (['docker', 'ollama'].includes(tool.id)) {
        assert.deepEqual(allowed, [], tool.id);
      } else {
        assert.equal(allowed.length, 1, tool.id);
      }
    }
  });

  it('allows the apt packages the bare-metal guide installs, but Docker’s and those for other package sources', async () => {
    const guide = await readFile(
      join(import.meta.dirname, '../../../docs/deployment/bare-metal.md'),
      'utf8'
    );
    const names = [...guide.matchAll(/^apt-get install -y ([^#\n]+)/gm)]
      .flatMap(match => (match[1] ?? '').trim().split(/\s+/))
      .filter(
        name =>
          !/docker|dbus-user-session|software-properties-common/.test(name)
      );

    assert.ok(names.length >= 4);
    for (const name of names) {
      assert.ok(ALLOWED_PACKAGES.includes(name), name);
    }
  });

  it('parses a request and refuses anything else', () => {
    assert.deepEqual(parseRequest(requestText({ packages: ['git', 'tmux'] })), {
      id: 'req-1',
      packages: ['git', 'tmux'],
    });
    assert.deepEqual(
      parseRequest(requestText({ packages: undefined, node: '26.15.1' })),
      { id: 'req-1', node: '26.15.1' }
    );

    const refused = [
      ['not json', 'not JSON'],
      ['[]', 'exactly'],
      [requestText({ extra: true }), 'exactly'],
      [JSON.stringify({ version: HELPER_PROTOCOL, id: 'x' }), 'exactly'],
      [
        requestText({ version: HELPER_PROTOCOL - 1 }),
        `not version ${HELPER_PROTOCOL}`,
      ],
      [requestText({ packages: undefined, node: '26' }), 'no exact Node.js'],
      [requestText({ packages: undefined, node: 26 }), 'no exact Node.js'],
      [requestText({ node: '26.1.0' }), 'exactly'],
      [requestText({ id: 'a b' }), 'id is malformed'],
      [requestText({ packages: [] }), 'no packages'],
      [requestText({ packages: 'git' }), 'no packages'],
      [requestText({ packages: ['ollama'] }), 'ollama is not a package'],
      [requestText({ packages: ['git', 'docker.io'] }), 'docker.io is not'],
      [requestText({ packages: ['-o'] }), 'malformed package'],
      [requestText({ packages: ['git;rm'] }), 'malformed package'],
      [requestText({ packages: ['git', 'git'] }), 'twice'],
      [requestText({ packages: [...ALLOWED_PACKAGES, 'git'] }), 'too many'],
    ];

    for (const [text, message] of refused) {
      assert.throws(
        () => parseRequest(/** @type {string} */ (text)),
        error =>
          error instanceof HelperError &&
          error.message.includes(/** @type {string} */ (message)),
        text
      );
    }
  });

  it('checks the request file’s owner, mode, links and size', () => {
    assert.doesNotThrow(() => checkRequestStat(fakeStat(), 998));
    assert.doesNotThrow(() =>
      checkRequestStat(fakeStat({ mode: 0o100644 }), 998)
    );

    const refused = [
      [fakeStat({ file: false }), 'not a regular file'],
      [fakeStat({ uid: 0 }), 'owned by uid 0, not 998'],
      [fakeStat({ uid: 1001 }), 'owned by uid 1001'],
      [fakeStat({ mode: 0o100620 }), 'writable by group'],
      [fakeStat({ mode: 0o100602 }), 'writable by group or others'],
      [fakeStat({ nlink: 2 }), 'hard links'],
      [fakeStat({ size: 5000 }), 'too large'],
    ];

    for (const [info, message] of refused) {
      assert.throws(
        () => checkRequestStat(info, 998),
        new RegExp(/** @type {string} */ (message))
      );
    }
  });

  describe('on disk', () => {
    /** @type {string} */
    let dir;

    before(async () => {
      const made = await mkdtemp(join(tmpdir(), 'vespiary-helper-'));

      // macOS's temporary folder is behind a link, which the helper refuses.
      dir = await realpath(made);
    });

    after(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('reads a request the daemon’s user owns', async () => {
      const request = join(dir, 'request.json');
      await writeFile(request, requestText(), { mode: 0o600 });

      const read = await readRequest({ request, uid: UID });
      assert.deepEqual(read, { id: 'req-1', packages: ['git'] });

      await assert.rejects(
        readRequest({ request, uid: UID + 1 }),
        /owned by uid/
      );
      await chmod(request, 0o666);
      await assert.rejects(readRequest({ request, uid: UID }), /writable/);
    });

    it('refuses a request behind a link, in the file or its folder, or a hard link', async () => {
      const real = join(dir, 'real.json');
      await writeFile(real, requestText(), { mode: 0o600 });

      const linked = join(dir, 'linked.json');
      await symlink(real, linked);
      await assert.rejects(readRequest({ request: linked, uid: UID }), /link/);

      const folder = join(dir, 'folder');
      await symlink(dir, folder);
      await assert.rejects(
        readRequest({ request: join(folder, 'real.json'), uid: UID }),
        /link/
      );

      const hard = join(dir, 'hard.json');
      await link(real, hard);
      await assert.rejects(
        readRequest({ request: hard, uid: UID }),
        /hard links/
      );

      await assert.rejects(
        readRequest({ request: join(dir, 'missing.json'), uid: UID }),
        /there is no request/
      );

      const refused = await runHelper(
        {
          version: HELPER_PROTOCOL,
          user: 'v',
          uid: UID,
          request: linked,
          result: real,
          ...NODE_CONFIG,
        },
        helperDeps(fakeApt({ installed: {} }).run, () => 1)
      );
      assert.equal(refused.id, null, 'a link becomes a refusal, not a crash');
      assert.match(refused.error ?? '', /link/);
    });

    it('runs a request and writes nothing past a refusal', async () => {
      const request = join(dir, 'run.json');
      await writeFile(
        request,
        requestText({ id: 'run-1', packages: ['git', 'polkitd'] }),
        {
          mode: 0o600,
        }
      );
      const apt = fakeApt({
        installed: { git: '1:2.39.2-1' },
        upgraded: { git: '1:2.39.5-0' },
      });
      const result = await runHelper(
        {
          version: HELPER_PROTOCOL,
          user: 'v',
          uid: UID,
          request,
          result: join(dir, 'r'),
          ...NODE_CONFIG,
        },
        helperDeps(apt.run, () => 42)
      );
      assert.deepEqual(result, {
        version: HELPER_PROTOCOL,
        startedAt: 42,
        finishedAt: 42,
        id: 'run-1',
        ok: true,
        packages: [{ name: 'git', from: '1:2.39.2-1', to: '1:2.39.5-0' }],
        skipped: ['polkitd'],
      });

      const resultFile = join(dir, 'result.json');
      await writeResult(resultFile, result);
      const written = await stat(resultFile);
      assert.equal(written.mode & 0o777, 0o644);
      const text = await readFile(resultFile, 'utf8');
      assert.deepEqual(JSON.parse(text), result);

      await writeFile(request, requestText({ packages: ['docker.io'] }), {
        mode: 0o600,
      });
      apt.calls.length = 0;
      const refused = await runHelper(
        {
          version: HELPER_PROTOCOL,
          user: 'v',
          uid: UID,
          request,
          result: join(dir, 'r'),
          ...NODE_CONFIG,
        },
        helperDeps(apt.run, () => 43)
      );
      assert.equal(refused.ok, false);
      assert.equal(refused.id, null);
      assert.match(refused.error ?? '', /docker.io is not a package/);
      assert.deepEqual(apt.calls, [], 'apt never runs for a refused request');
    });

    it('loads only a config its owner alone may write', async () => {
      const path = join(dir, 'config.json');
      const config = {
        version: HELPER_PROTOCOL,
        user: 'vespiary',
        uid: 998,
        request: '/var/lib/vespiary/system-update/request.json',
        result: '/var/lib/vespiary-system-update/result.json',
        node: '/usr/local/bin/node',
        keyring: '/usr/local/libexec/vespiary/node-release-keys.asc',
      };
      await writeFile(path, JSON.stringify(config), { mode: 0o644 });
      const loaded = await loadConfig(path, UID);
      assert.deepEqual(loaded, config);
      await assert.rejects(loadConfig(path, UID + 1), /owned by root/);
      await chmod(path, 0o666);
      await assert.rejects(loadConfig(path, UID), /owned by root/);
      await writeFile(
        path,
        JSON.stringify({ ...config, request: 'relative' }),
        {
          mode: 0o644,
        }
      );
      await chmod(path, 0o644);
      await assert.rejects(
        loadConfig(path, UID),
        new RegExp(`not a version ${HELPER_PROTOCOL} config`)
      );
      const { node: _node, ...older } = config;
      await writeFile(path, JSON.stringify(older), { mode: 0o644 });
      await chmod(path, 0o644);
      await assert.rejects(loadConfig(path, UID), /not a version/);
    });

    it('refuses a config that is a link or not a file', async () => {
      const real = join(dir, 'real-config.json');
      const linked = join(dir, 'linked-config.json');
      await writeFile(
        real,
        JSON.stringify({
          version: HELPER_PROTOCOL,
          user: 'vespiary',
          uid: 998,
          request: '/var/lib/vespiary/system-update/request.json',
          result: '/var/lib/vespiary-system-update/result.json',
          node: '/usr/local/bin/node',
          keyring: '/usr/local/libexec/vespiary/node-release-keys.asc',
        }),
        { mode: 0o644 }
      );
      await chmod(real, 0o644);
      await symlink(real, linked);
      await assert.rejects(loadConfig(linked, UID), /is a link/);
      await assert.rejects(loadConfig(dir, UID), /owned by root/);
      await assert.rejects(loadConfig(join(dir, 'missing.json'), UID), {
        code: 'ENOENT',
      });
      const loaded = await loadConfig(real, UID);
      assert.equal(loaded.uid, 998);
    });
  });

  it('refreshes the lists, then upgrades only the installed packages, without prompts', async () => {
    const apt = fakeApt({
      installed: { git: '1', tmux: '3.3a-3' },
      upgraded: { git: '2' },
    });
    const outcome = await upgrade(
      { id: 'r', packages: ['git', 'gh', 'tmux'] },
      helperDeps(apt.run, () => 0)
    );

    assert.deepEqual(
      apt.calls.map(argv => argv.join(' ')),
      [
        '/usr/bin/dpkg-query -W -f ${Package}\\t${db:Status-Abbrev}\\t${Version}\\n git gh tmux',
        '/usr/bin/apt-get -q -o DPkg::Lock::Timeout=300 update',
        '/usr/bin/apt-get -q -y -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold install --only-upgrade --no-remove --no-install-recommends git tmux',
        '/usr/bin/dpkg-query -W -f ${Package}\\t${db:Status-Abbrev}\\t${Version}\\n git tmux',
      ]
    );
    assert.deepEqual(outcome, {
      id: 'r',
      skipped: ['gh'],
      ok: true,
      packages: [
        { name: 'git', from: '1', to: '2' },
        { name: 'tmux', from: '3.3a-3', to: '3.3a-3' },
      ],
    });
    assert.deepEqual(aptEnv(), {
      PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
      DEBIAN_FRONTEND: 'noninteractive',
      APT_LISTCHANGES_FRONTEND: 'none',
      NEEDRESTART_MODE: 'l',
      LC_ALL: 'C',
    });
    assert.deepEqual(
      aptCommands(['git']).map(command => command.timeoutMs),
      [600_000, 1_200_000]
    );
  });

  it('stops at the first apt command that fails, and runs none for nothing installed', async () => {
    const failing = fakeApt({ installed: { git: '1' }, fail: 'update' });
    const failed = await upgrade(
      { id: 'r', packages: ['git'] },
      helperDeps(failing.run, () => 0)
    );
    assert.equal(failed.ok, false);
    assert.match(
      failed.error ?? '',
      /^apt-get update exited 100: E: Could not get lock/
    );
    assert.equal(
      failing.calls.filter(argv => argv.includes('install')).length,
      0
    );

    const none = fakeApt({ installed: {} });
    const nothing = await upgrade(
      { id: 'r', packages: ['glab'] },
      helperDeps(none.run, () => 0)
    );
    assert.deepEqual(nothing, {
      id: 'r',
      skipped: ['glab'],
      ok: true,
      packages: [],
    });
    assert.equal(none.calls.length, 1, 'only dpkg-query ran');
  });
});
