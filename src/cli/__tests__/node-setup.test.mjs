import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdir,
  readdir,
  readFile,
  readlink,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { after, before, describe, it } from 'node:test';

import { createClusterModule } from '#cluster/index.mjs';
import { writeBootstrapConfig } from '#config/bootstrap.mjs';
import { NODE_NAME_MAX } from '#core/node-name.mjs';
import { VERSION } from '#core/version.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { useFixtureUmask } from '#test/host.mjs';
import { readText } from '#test/repo.mjs';
import { fakeSigstore } from '#test/sigstore.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { attestationsUrl } from '#updates/release-provenance.mjs';

import { mergedConfig } from '../init/config-file.mjs';
import { nodeSetupScript } from '../node-setup.mjs';
import { cli, fakeBin } from './fixtures/cli.mjs';

/** @import { AddressInfo } from 'node:net' */
/** @import { TestContext } from 'node:test' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { SpawnSyncReturns } from 'child_process' */
/** @import { CliResult } from './fixtures/cli.mjs' */

/** What AWS takes as user data, the least of the clouds. */
const USER_DATA_MAX = 16_384;
const URL = 'https://vespiary.example.com';
const PLAIN_URL = 'http://192.168.1.5:7700';
const NODE = 'node-v26.99.1-linux-x64';
const RELEASE = `vespiary-${VERSION}.tgz`;

/** `sh`, and `dash` where it is not the same: Ubuntu runs the script in it. */
const SHELLS = ['sh', 'dash'].filter(
  shell => !spawnSync(shell, ['-c', ':'], { stdio: 'ignore' }).error
);

/**
 * The rules of an AppArmor profile: its lines without comments and blanks.
 *
 * @param {string} text - The profile
 * @returns {string[]} The rules
 */
const profileRules = text =>
  text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));

/**
 * A primary that answers as told and keeps what it was asked.
 *
 * @param {TestContext} t - The test, which ends it
 * @param {{ version: string, features: string[], url?: string }} primary - Its
 * info, and the address it gives a join code for
 * @returns {Promise<{ asked: [string | undefined, any][]; add: (args: string[]) => Promise<CliResult>; }>} The requests asked and the command runner.
 */
const fakePrimary = async (t, { url = URL, ...info }) => {
  /** @type {[string | undefined, any][]} */
  const asked = [];
  const server = createServer(async (request, response) => {
    const { method } = request;
    const reading = method === 'POST' ? json(request) : null;
    const body = await reading;
    asked.push([method, body]);
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify(
        method === 'GET'
          ? info
          : { url, token: { id: 't1', token: 'vsp_code' }, warnings: [] }
      )
    );
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = /** @type {AddressInfo} */ (server.address());

  /**
   * @param {string[]} args - What follows `nodes add --script`
   * @returns {Promise<CliResult>} The command's result.
   */
  const add = args =>
    cli([
      'nodes',
      'add',
      '--script',
      '--url',
      `http://127.0.0.1:${port}`,
      ...args,
    ]);

  return { asked, add };
};

describe('vespiary nodes add --script', () => {
  /** @type {TestDaemon} */
  let primary;

  before(async () => {
    primary = await startTestDaemon({ modules: [createClusterModule()] });
  });

  after(() => primary.stop());

  /**
   * @param {string[]} args - What follows `nodes add`
   * @returns {Promise<CliResult>} The command's result.
   */
  const add = async args => {
    const result = await cli(['nodes', 'add', ...args], {
      env: { VESPIARY_SOCKET: primary.socket },
    });
    assert.equal(result.code, 0, result.stderr);

    return result;
  };

  it('prints one script with the address, the code, the name and the version in it', async () => {
    const { stdout, stderr } = await add([
      'cloud-1',
      '--capabilities',
      'agents,files',
      '--join-url',
      URL,
      '--script',
    ]);
    const [code = ''] = /vsp_[\w-]+/.exec(stdout) ?? [];
    const node = await primary.services.tokens.verify(code);

    assert.match(stdout, /^#!\/bin\/sh\n/, 'cloud-init runs what starts so');
    assert.equal(node?.label, 'cloud-1');
    assert.equal(stdout.split(code).length, 2, 'the code is in it once');
    assert.ok(stdout.includes(`url=${URL}\n`));
    assert.ok(stdout.includes(`version=${VERSION}\n`));
    assert.ok(
      stdout.includes('--node-name cloud-1 --capabilities agents,files')
    );
    assert.doesNotMatch(stdout, /@[A-Z]+@/);
    assert.ok(!stderr.includes(code));
    assert.match(stderr, /as root/);
    assert.match(stderr, /ends in \w+/);
    assert.match(stderr, /gets the Git login of each project/);

    for (const shell of SHELLS) {
      const syntax = spawnSync(shell, ['-n'], {
        input: stdout,
        encoding: 'utf8',
      });
      assert.equal(syntax.status, 0, `${shell}: ${syntax.stderr}`);
    }
  });

  it('fits into user data with the longest name and address', async () => {
    const { stdout } = await add([
      'n'.repeat(NODE_NAME_MAX),
      '--join-url',
      `${URL}/${'p'.repeat(470)}`,
      '--script',
    ]);

    assert.ok(Buffer.byteLength(stdout) < USER_DATA_MAX);
  });

  it('leaves the name to the machine without one, and says how to finish without an address', async () => {
    const { stdout, stderr } = await add([
      '--script',
      '--capabilities',
      'none',
    ]);

    assert.doesNotMatch(stdout, /--node-name/);
    assert.match(stdout, /--capabilities none /);
    assert.match(
      stderr,
      /cannot join at .*then waits\. Finish with: vespiary nodes add <name> --ssh/
    );
  });

  it('gives the shell the address as one word, as `init` writes it down', async () => {
    const { stdout } = await add([
      '--join-url',
      "https://Vespiary.Example.com/it's$(id)",
      '--script',
    ]);
    const [line] = /^url=.*$/m.exec(stdout) ?? [];

    for (const shell of SHELLS) {
      const read = spawnSync(shell, ['-c', `${line}\nprintf %s "$url"`], {
        encoding: 'utf8',
      });
      assert.equal(read.stdout, `${URL}/it's$(id)`, read.stderr);
    }
  });

  it('installs the version of the primary, not of this CLI', async t => {
    const other = await fakePrimary(t, {
      version: '9.9.9',
      features: ['join-codes'],
    });
    const { stdout } = await other.add(['--ttl', '30d']);

    assert.match(stdout, /^version=9\.9\.9$/m);
    assert.equal(other.asked.at(-1)?.[1].ttlSec, 30 * 86_400);
  });

  it('refuses a primary whose tokens do not end with the join', async t => {
    const other = await fakePrimary(t, { version: '0.3.0', features: [] });
    const result = await other.add([]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /update the primary/);
    assert.deepEqual(other.asked, [['GET', null]], 'no token was made');
  });

  it('refuses plain http in --join-url, which `init` on the machine would refuse too', async t => {
    const other = await fakePrimary(t, {
      version: VERSION,
      features: ['join-codes'],
    });
    const result = await other.add(['--join-url', PLAIN_URL]);

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /needs an https:\/\/ address/);
    assert.equal(result.stdout, '');
    assert.equal(other.asked.length, 0, 'no token was made');
  });

  it('waits for the SSH connection when the primary itself has only plain http', async t => {
    const other = await fakePrimary(t, {
      version: VERSION,
      features: ['join-codes'],
      url: PLAIN_URL,
    });
    const { code, stdout, stderr } = await other.add([]);

    assert.equal(code, 0, stderr);
    assert.match(stdout, /^url=http:\/\/127\.0\.0\.1:17700$/m);
    assert.match(
      stderr,
      /cannot join at http:\/\/192\.168\.1\.5:7700, .*nodes add <name> --ssh/
    );
  });

  it('has the script in --json too', async () => {
    const { stdout } = await add(['cloud-2', '--script', '--json']);
    const { script, token, warnings } = JSON.parse(stdout);

    assert.match(script, /^#!\/bin\/sh\n/);
    assert.ok(script.includes(token.token));
    assert.match(warnings.join('\n'), /gets the Git login/);
  });
});

/**
 * The checksum a list of them has for a file.
 *
 * @param {string} text - What the file holds
 * @returns {string} Its SHA-256
 */
const sha256 = text => createHash('sha256').update(text).digest('hex');

/**
 * A machine the script can run on without root: its system folders are in
 * a temporary one, and what changes the system or the network is a fake
 * that records how it was called. `init` keeps what it read on standard
 * input.
 *
 * @param {{ sums?: string, nodeSums?: string,
 * provenance?: (sigstore: ReturnType<typeof fakeSigstore>, digest: string)
 * => unknown }} [options] - Other checksums or provenance than the right ones
 * @returns {Promise<{ bin: string; code: string; root: string; run: (shell?: string, env?: Record<string, string>) => SpawnSyncReturns<string>; calls: () => Promise<string[]>; stdin: () => Promise<string[]>; path: string; [Symbol.asyncDispose]: () => Promise<void>; }>} The machine's folders and script runner.
 */
const machine = async (options = {}) => {
  const temp = await tempDirectory('vsp-setup-');
  const root = join(temp.path, 'root');
  const calls = join(temp.path, 'calls.log');
  const assets = join(temp.path, 'assets');

  const sigstore = fakeSigstore();
  const digest = sha256('vespiary');
  const files = {
    [attestationsUrl(digest).slice('https://'.length)]: JSON.stringify(
      options.provenance
        ? options.provenance(sigstore, digest)
        : sigstore.attest(digest, VERSION)
    ),
    'nodejs.org/dist/latest-v26.x/SHASUMS256.txt':
      options.nodeSums ??
      [
        `${sha256('other')}  node-v26.99.1-linux-x64-musl.tar.xz`,
        `${sha256('node')}  ${NODE}.tar.xz`,
        '',
      ].join('\n'),
    [`nodejs.org/dist/latest-v26.x/${NODE}.tar.xz`]: 'node',
    [`github.com/ovflowd/vespiary/releases/download/v${VERSION}/SHA256SUMS`]:
      options.sums ?? `${sha256('vespiary')}  ${RELEASE}\n`,
    [`github.com/ovflowd/vespiary/releases/download/v${VERSION}/${RELEASE}`]:
      'vespiary',
  };

  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(assets, path, '..'), { recursive: true });
    await writeFile(join(assets, path), text);
  }
  for (const dir of [
    'etc/apparmor.d',
    'etc/profile.d',
    'etc/systemd/system',
    'opt',
    'usr/local/bin',
    'usr/local/sbin',
    'var/lib',
  ]) {
    await mkdir(join(root, dir), { recursive: true });
  }

  // What the real `init` writes: the script looks for its primary in there.
  const satellite = join(temp.path, 'satellite.yaml');
  const config = await mergedConfig(
    null,
    {
      join: { url: URL, token: 'vsp_own' },
      projects: [],
      people: [],
      accounts: [],
      channels: [],
    },
    temp.path
  );
  await writeBootstrapConfig(satellite, config);

  const bin = await fakeBin(temp.path, {
    ...Object.fromEntries(
      ['apparmor_parser', 'install', 'systemctl', 'tar'].map(name => [
        name,
        `echo "${name} $*" >>"${calls}"`,
      ])
    ),
    'apt-get': `echo "apt-get $*" >>"${calls}"
[ "$1" != update ] || [ "$(grep -c '^apt-get update' "${calls}")" -gt "\${FAKE_BUSY:-0}" ] || {
  echo 'E: Could not get lock /var/lib/apt/lists/lock' >&2; exit 100
}`,
    sleep: ':',
    node: `exec "${process.execPath}" "$@"`,
    curl: `while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    --retry) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
echo "curl $url" >>"${calls}"
cp "${assets}/\${url#https://}" "$out" 2>/dev/null || exit 22`,
    dpkg: 'echo amd64',
    id: `case "$1" in
  -u) echo "\${FAKE_UID:-0}" ;;
  -un) echo "$FAKE_USER" ;;
  *) grep -q "^useradd .* $1$" "${calls}" ;;
esac`,
    npm: `echo "npm $*" >>"${calls}"
cat >"${root}/usr/local/bin/vespiary" <<'EOF'
#!/bin/sh
echo "vespiary $*" >>"${calls}"
case "$1 $2" in
  'nodes add') [ -n "$FAKE_OLD_RELEASE" ] || echo '  --script  print a script' ;;
  'install service') : >"${root}/etc/systemd/system/vespiary.service" ;;
  'init '*)
    cat >>"${temp.path}/stdin.log"
    [ -z "$FAKE_REFUSED" ] || { echo 'the primary does not answer' >&2; exit 1; }
    [ "$HOME" = "$VESPIARY_HOME" ] || { echo 'not at home' >&2; exit 1; }
    mkdir -p "$VESPIARY_HOME"
    cp "${satellite}" "$VESPIARY_HOME/config.yaml"
    [ -z "$FAKE_NO_SERVICE" ] || exit 1
    ;;
esac
EOF
chmod +x "${root}/usr/local/bin/vespiary"`,
    runuser: `echo "runuser $2" >>"${calls}"; shift 3; exec "$@"`,
    useradd: `echo "useradd $*" >>"${calls}"`,
  });
  const code = 'vsp_code-of-this-test';
  const text = await nodeSetupScript({
    url: URL,
    code,
    version: VERSION,
    options: ['--node-name', 'cloud-1', '--capabilities', 'agents'],
  });
  // Rewrite shell paths before inserting PEM, where Base64 can look like a path.
  const script = sigstore.pin(
    text.replaceAll(
      /(?<![\w.])\/(usr\/local|opt|etc|var\/lib)\b/g,
      `${root}/$1`
    )
  );

  /**
   * Runs the script, as cloud-init does: with nothing on standard input
   * and no HOME.
   *
   * @param {string} [shell] - The shell
   * @param {Record<string, string>} [env] - How the fakes behave
   * @returns {SpawnSyncReturns<string>} The finished process.
   */
  const run = (shell = 'sh', env = {}) =>
    spawnSync(shell, ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: `${root}/usr/local/sbin:${root}/usr/local/bin:${bin}:${SYSTEM_PATH}`,
        TMPDIR: temp.path,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
    });

  /**
   * @param {string} name - A log of the fakes, empty when none wrote it
   * @returns {Promise<string[]>} The logged lines.
   */
  const log = async name => {
    try {
      const lines = await readFile(join(temp.path, name), 'utf8');

      return lines
        .replaceAll(root, '')
        .replaceAll(/\S*\/tmp\.\w+/g, '<work>')
        .trim()
        .split('\n');
    } catch {
      return [];
    }
  };

  return {
    bin,
    code,
    root,
    run,
    calls: () => log('calls.log'),
    stdin: () => log('stdin.log'),
    path: temp.path,
    [Symbol.asyncDispose]: () => temp[Symbol.asyncDispose](),
  };
};

describe('the setup script', { skip: process.platform !== 'linux' }, () => {
  useFixtureUmask();

  for (const shell of SHELLS) {
    it(`installs, joins as vespiary and starts the service (${shell})`, async () => {
      await using box = await machine();
      const { status, stdout, stderr } = box.run(shell);
      const calls = await box.calls();
      const stdin = await box.stdin();

      assert.equal(status, 0, stderr);
      // Only a kernel that restricts user namespaces needs the profile.
      const steps = calls.filter(line => !line.startsWith('apparmor_parser'));
      assert.deepEqual(
        steps.map(line => line.replace(/^(apt-get \S+) .*/, '$1')),
        [
          'apt-get update',
          'apt-get install',
          'curl https://nodejs.org/dist/latest-v26.x/SHASUMS256.txt',
          `curl https://nodejs.org/dist/latest-v26.x/${NODE}.tar.xz`,
          `tar -xJf <work>/${NODE}.tar.xz -C /opt --no-same-owner`,
          `curl https://github.com/ovflowd/vespiary/releases/download/v${VERSION}/SHA256SUMS`,
          `curl https://github.com/ovflowd/vespiary/releases/download/v${VERSION}/${RELEASE}`,
          `curl ${attestationsUrl(sha256('vespiary'))}`,
          `npm install --global --prefix /usr/local --ignore-scripts --no-fund --no-audit <work>/${RELEASE}`,
          'vespiary nodes add --help',
          'useradd --system --home-dir /var/lib/vespiary --create-home --shell /bin/bash vespiary',
          'useradd --system --no-create-home --home-dir /nonexistent --gid vespiary --shell /usr/sbin/nologin vespiary-agent',
          'install -d -o vespiary -g vespiary -m 0700 /var/lib/vespiary/.npm',
          'vespiary install system-updates',
          'systemctl daemon-reload',
          'systemctl enable --now vespiary-metadata',
          'runuser vespiary',
          `vespiary init --non-interactive --join ${URL} --token - --node-name cloud-1 --capabilities agents`,
          'vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary --no-start',
          'systemctl restart vespiary',
        ]
      );
      assert.deepEqual(stdin, [box.code]);
      assert.ok(!`${stdout}${stderr}${calls.join('\n')}`.includes(box.code));

      const left = await readdir(box.path);
      assert.ok(!left.some(name => name.startsWith('tmp.')), left.join(' '));
    });
  }

  it('leaves the code in no file it writes, and vespiary-join for root to run', async () => {
    await using box = await machine();
    box.run();
    const entries = await readdir(box.root, {
      recursive: true,
      withFileTypes: true,
    });
    const files = entries.filter(entry => entry.isFile());

    assert.ok(files.some(file => file.name === 'vespiary-join'));
    for (const file of files) {
      const text = await readFile(join(file.parentPath, file.name), 'utf8');
      assert.ok(!text.includes(box.code), file.name);
    }
    const { mode } = await stat(join(box.root, 'usr/local/sbin/vespiary-join'));
    assert.equal(mode & 0o777, 0o755);
  });

  it('links node, npm and npx to the release folder, which Vespiary can update', async () => {
    await using box = await machine();
    box.run();

    for (const tool of ['node', 'npm', 'npx']) {
      const target = await readlink(join(box.root, 'usr/local/bin', tool));
      assert.equal(target, `${box.root}/opt/${NODE}/bin/${tool}`);
    }
  });

  for (const [what, options, installed] of /** @type {const} */ ([
    [
      'Node.js',
      { nodeSums: `${'0'.repeat(64)}  ${NODE}.tar.xz\n` },
      /^(tar|npm) /,
    ],
    ['Vespiary', { sums: `${'0'.repeat(64)}  ${RELEASE}\n` }, /^npm /],
    ['Vespiary without a checksum', { sums: '' }, /^npm /],
    [
      'Vespiary that release.yml did not build',
      {
        provenance: (
          /** @type {ReturnType<typeof fakeSigstore>} */ sigstore,
          /** @type {string} */ digest
        ) => sigstore.attest(digest, VERSION, { ref: 'refs/heads/main' }),
      },
      /^npm /,
    ],
  ])) {
    it(`stops before it installs a download that does not match: ${what}`, async () => {
      await using box = await machine(options);
      const { status } = box.run();
      const calls = await box.calls();

      assert.notEqual(status, 0);
      assert.ok(calls.some(line => line.startsWith('curl ')));
      assert.ok(!calls.some(line => installed.test(line)));
      assert.ok(!calls.some(line => line.startsWith('vespiary init')));
    });
  }

  it('waits for another apt-get, but not for ever', async () => {
    await using box = await machine();
    const waited = box.run('sh', { FAKE_BUSY: '2' });
    const calls = await box.calls();
    assert.equal(waited.status, 0, waited.stderr);
    assert.deepEqual(calls.slice(0, 3), Array(3).fill('apt-get update'));
    assert.match(calls[3], /^apt-get install .*DPkg::Lock::Timeout=\d+/);

    await using busy = await machine();
    const stopped = busy.run('sh', { FAKE_BUSY: '1000' });
    const tried = await busy.calls();
    assert.equal(stopped.status, 1);
    assert.match(stopped.stderr, /apt-get update/);
    assert.ok(tried.every(line => line === 'apt-get update'));
  });

  it('gives its code to no release that would keep it', async () => {
    await using box = await machine();
    const { status, stderr } = box.run('sh', { FAKE_OLD_RELEASE: '1' });
    const calls = await box.calls();

    assert.equal(status, 1);
    assert.match(stderr, /Update the primary/);
    assert.ok(calls.some(line => line.startsWith('npm install')));
    assert.ok(!calls.some(line => line.startsWith('vespiary init')));
  });

  it('gives `sudo -iu vespiary` the data folder, and nobody else', async () => {
    await using box = await machine();
    box.run();
    const profile = join(box.root, 'etc/profile.d/vespiary.sh');

    for (const [user, home] of [
      ['vespiary', join(box.root, 'var/lib/vespiary')],
      ['ubuntu', ''],
    ]) {
      const { status, stdout } = spawnSync(
        'sh',
        ['-ec', '. "$1"; printf %s "$VESPIARY_HOME"', 'sh', profile],
        {
          encoding: 'utf8',
          env: { PATH: `${box.bin}:${SYSTEM_PATH}`, FAKE_USER: user },
        }
      );
      assert.equal(status, 0);
      assert.equal(stdout, home);
    }
  });

  for (const [what, how] of /** @type {const} */ ([
    ['it cannot join', { FAKE_REFUSED: '1' }],
    ['the join stops half-way', { FAKE_NO_SERVICE: '1' }],
  ])) {
    it(`stops before the service when ${what}, says so, and can run again`, async () => {
      await using box = await machine();
      const failed = box.run('sh', how);
      const stopped = await box.calls();

      assert.equal(failed.status, 1);
      assert.match(failed.stderr, /did not join.*run this script again/);
      // The metadata rule is no part of the service, and is there before it.
      assert.ok(
        !stopped.some(line => /install service|systemctl restart/.test(line))
      );

      const again = box.run();
      const calls = await box.calls();
      assert.equal(again.status, 0, again.stderr);
      assert.equal(calls.at(-1), 'systemctl restart vespiary');
      assert.equal(
        calls.filter(line => line.startsWith('useradd')).length,
        2,
        'the users are there already'
      );
    });
  }

  it('changes nothing on a machine that is a node already', async () => {
    await using box = await machine();
    const first = box.run();
    const joined = await box.calls();
    const again = box.run();
    const calls = await box.calls();

    assert.equal(first.status, 0, first.stderr);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /runs Vespiary already.*nothing was changed/);
    assert.deepEqual(calls, joined);
  });

  it('refuses anyone but root', async () => {
    await using box = await machine();
    const { status, stderr } = box.run('sh', { FAKE_UID: '1000' });

    assert.equal(status, 1);
    assert.match(stderr, /as root/);
  });

  for (const [what, file, content] of [
    [
      'a Vespiary of its own',
      'var/lib/vespiary/config.yaml',
      'cluster:\n  mode: standalone\n',
    ],
    [
      'a node of another primary',
      'var/lib/vespiary/config.yaml',
      `cluster:\n  mode: satellite\n  primaryUrl: ${URL}.other.example\n`,
    ],
    [
      'a service with its data elsewhere',
      'etc/systemd/system/vespiary.service',
      '[Service]\nEnvironment="VESPIARY_HOME=/home/alex/.vespiary"\n',
    ],
  ]) {
    it(`changes nothing on a machine that has ${what}`, async () => {
      await using box = await machine();
      const path = join(box.root, file);
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, content);

      const { status, stderr } = box.run();
      const calls = await box.calls();
      const left = await readFile(path, 'utf8');

      assert.equal(status, 1);
      assert.match(stderr, /nothing was changed/);
      assert.deepEqual(calls, []);
      assert.equal(left, content);
    });
  }

  it('installs what the other installs do: the packages, the bwrap profile and the line of Node.js', async () => {
    const script = await readText('src/cli/node-setup.sh');
    const coder = await readText(
      'deploy/coder/vm-azure/cloud-init/cloud-config.yaml.tftpl'
    );
    const profile = await readText('deploy/apparmor/bwrap');
    const dockerfile = await readText('Dockerfile');
    const [, packages = ''] =
      /apt-get install -y --no-install-recommends (bubblewrap .*)/.exec(
        coder
      ) ?? [];
    const [, major] = /^FROM node:(\d+)\./m.exec(dockerfile) ?? [];
    const [installs = ''] = /apt-get install [^\n]*\\\n.*\n/.exec(script) ?? [];
    const [, written = ''] =
      /<<'PROFILE'\n([\s\S]*?)\nPROFILE\n/.exec(script) ?? [];

    // The script downloads with curl, and polkitd starts the update helper.
    for (const name of [...packages.split(' '), 'curl', 'polkitd']) {
      assert.match(installs, new RegExp(`[ \\n]${name}[ \\n]`), name);
    }
    assert.deepEqual(profileRules(written), profileRules(profile));
    assert.ok(
      script.includes(`nodejs.org/dist/latest-v${major}.x`),
      'move the script to the line of Node.js in the Dockerfile'
    );
  });
});
