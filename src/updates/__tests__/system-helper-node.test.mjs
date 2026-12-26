import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import { useFixtureUmask } from '#test/host.mjs';

import {
  checkNodeTarget,
  checkRootChain,
  findNodeInstall,
  linkSteps,
  updateNode,
  writeLinks,
} from '../system-helper-node.mjs';
import {
  dearmor,
  downloadFile,
  listedChecksum,
  NODE_DIST,
  runLogged,
} from '../system-helper-release.mjs';

/** @import { Server } from 'node:http' */
/** @import { AddressInfo } from 'node:net' */
/** @import { HelperDeps } from '../system-helper.mjs' */

const UID = process.getuid?.() ?? 1000;
const ARCH = 'x64';
const OLD = '26.14.0';
const KEYS = join(import.meta.dirname, '../node-release-keys.asc');
const FIXTURES = join(import.meta.dirname, 'fixtures');
const GPGV = '/usr/bin/gpgv';
let HAS_GPGV = false;
try {
  await access(GPGV, constants.X_OK);
  HAS_GPGV = true;
} catch {
  // The helper tests require an executable gpgv.
}

/**
 * @param {string} version
 * @returns {string}
 */
const folder = version => `node-v${version}-linux-${ARCH}`;

/**
 * @param {string} version
 * @returns {string}
 */
const tarballOf = version => `${folder(version)}.tar.xz`;

/**
 * @param {string} text
 * @returns {string}
 */
const sha = text => createHash('sha256').update(text).digest('hex');

/**
 * Creates a release folder as nodejs.org's tarball unpacks it.
 *
 * @param {string} parent - Where
 * @param {string} version - Its version
 * @returns {Promise<string>} The folder
 */
const makeRelease = async (parent, version) => {
  const dir = join(parent, folder(version));

  await mkdir(join(dir, 'bin'), { recursive: true });
  await mkdir(join(dir, 'lib', 'node_modules', 'npm', 'bin'), {
    recursive: true,
  });
  await writeFile(join(dir, 'bin', 'node'), `node ${version}\n`);
  await writeFile(
    join(dir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ''
  );
  await symlink(
    '../lib/node_modules/npm/bin/npm-cli.js',
    join(dir, 'bin', 'npm')
  );

  return dir;
};

/**
 * @typedef {object} FakeNet
 * @property {Map<string, string>} files - URL to body
 * @property {string[]} fetched - The URLs downloaded
 * @property {{ code: number, output: string }} gpgv - What gpgv answers
 * @property {string | null} answers - What node answers once switched,
 * null for its folder's version
 */

/**
 * A release on the fake nodejs.org: its tarball and its checksums.
 *
 * @param {FakeNet} net - The fake network
 * @param {string} version - The release
 * @param {{ body?: string, listed?: string }} [over] - Another tarball, or
 * another checksum listed
 * @returns {void}
 */
const publish = (net, version, over = {}) => {
  const body = over.body ?? `tarball ${version}`;
  const base = `${NODE_DIST}/v${version}`;

  net.files.set(`${base}/${tarballOf(version)}`, body);
  net.files.set(
    `${base}/SHASUMS256.txt`,
    `${sha('other')}  node-v${version}-darwin-arm64.tar.gz\n${over.listed ?? sha(`tarball ${version}`)}  ${tarballOf(version)}\n`
  );
  net.files.set(`${base}/SHASUMS256.txt.sig`, 'signature');
};

/**
 * The helper's system: downloads from the fake network, gpgv as told, tar
 * unpacking a release folder, and node answering its folder's version.
 *
 * @param {FakeNet} net - The fake network
 * @param {{ top: string, owner?: number }} where - Where ownership checks
 * stop, and who must own what root trusts
 * @returns {HelperDeps & { ran: string[][] }} The system
 */
const helperDeps = (net, where) => {
  /** @type {string[][]} */
  const ran = [];

  return {
    ran,
    now: () => 1,
    owner: where.owner ?? UID,
    top: where.top,
    download: async (url, path) => {
      net.fetched.push(url);
      const body = net.files.get(url);

      if (body === undefined) {
        throw new Error(`${url} answered 404`);
      }

      await writeFile(path, body, { flag: 'wx', mode: 0o600 });
    },
    run: async argv => {
      ran.push(argv);
      const [command = '', ...args] = argv;

      if (command === '/usr/bin/gpgv') {
        return net.gpgv;
      }

      if (command === '/bin/tar') {
        const tarball = args[1] ?? '';
        const version = /node-v([\d.]+)-linux/.exec(basename(tarball))?.[1];

        await makeRelease(args[3] ?? '', version ?? '0.0.0');

        return { code: 0, output: '' };
      }

      if (args[0] === '--version') {
        const { realpath } = await import('node:fs/promises');
        const real = await realpath(command);
        const version = /node-v([\d.]+)-linux/.exec(real)?.[1];

        const switched = !command.includes('.vespiary-node-staging');

        return {
          code: 0,
          output: `v${net.answers && switched ? net.answers : version}\n`,
        };
      }

      return { code: 127, output: `${command}: not faked` };
    },
  };
};

/**
 * @param {string} path
 * @returns {Promise<boolean>}
 */
const exists = async path => {
  try {
    await access(path, constants.F_OK);

    return true;
  } catch {
    return false;
  }
};

/**
 * Asserts where a link points.
 *
 * @param {string} path - The link
 * @param {string} target - Its target
 * @param {string} [message] - Why
 * @returns {Promise<void>}
 */
const assertLink = async (path, target, message) => {
  const found = await readlink(path);

  assert.equal(found, target, message);
};

/**
 * Asserts what a folder holds, in any order.
 *
 * @param {string} dir - The folder
 * @param {string[]} expected - Its entries
 * @param {string} [message] - Why
 * @returns {Promise<void>}
 */
const assertEntries = async (dir, expected, message) => {
  const found = await readdir(dir);

  assert.deepEqual(found.toSorted(), expected.toSorted(), message);
};

/**
 * Asserts whether a path exists.
 *
 * @param {string} path - The path
 * @param {boolean} expected - Whether it should
 * @param {string} [message] - Why
 * @returns {Promise<void>}
 */
const assertExists = async (path, expected, message) => {
  const found = await exists(path);

  assert.equal(found, expected, message);
};

describe('Node.js updates through the root helper', () => {
  useFixtureUmask();
  /** @type {string} */
  let root;
  /** @type {string} */
  let opt;
  /** @type {string} */
  let bin;
  /** @type {string} */
  let keyring;
  /** @type {FakeNet} */
  let net;

  /** @returns {{ node: string, keyring: string }} The config's Node.js part */
  const config = () => ({ node: join(bin, 'node'), keyring });

  /**
   * @param {Partial<{ owner: number }>} [over]
   * @returns {HelperDeps & { ran: string[][]; }}
   */
  const deps = (over = {}) =>
    helperDeps(net, {
      top: root,
      ...(over.owner === undefined ? {} : { owner: over.owner }),
    });

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'vespiary-node-'));
    await chmod(root, 0o755);
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    const entries = await readdir(root);

    for (const entry of entries) {
      await rm(join(root, entry), { recursive: true, force: true });
    }

    opt = join(root, 'opt');
    bin = join(root, 'usr', 'local', 'bin');
    keyring = join(root, 'keys.asc');
    await mkdir(opt, { recursive: true });
    await mkdir(bin, { recursive: true });
    await makeRelease(opt, OLD);
    await symlink(join(opt, folder(OLD), 'bin', 'node'), join(bin, 'node'));
    await symlink(join(opt, folder(OLD), 'bin', 'npm'), join(bin, 'npm'));
    await symlink(
      '../lib/node_modules/vespiary/bin/vespiary.mjs',
      join(bin, 'vespiary')
    );
    const keys = await readFile(KEYS, 'utf8');
    await writeFile(keyring, keys, { mode: 0o644 });
    net = {
      files: new Map(),
      fetched: [],
      gpgv: { code: 0, output: '[GNUPG:] GOODSIG X\n[GNUPG:] VALIDSIG ABC\n' },
      answers: null,
    };
    publish(net, '26.15.1');
  });

  it('unpacks a checked release beside the installed one and switches every link into it', async () => {
    const system = deps();
    const result = await updateNode(
      { id: 'r1', node: '26.15.1' },
      config(),
      system
    );

    assert.deepEqual(result, {
      id: 'r1',
      skipped: [],
      ok: true,
      packages: [{ name: 'node', from: OLD, to: '26.15.1' }],
    });
    const next = join(opt, folder('26.15.1'));
    await assertLink(join(bin, 'node'), join(next, 'bin', 'node'));
    await assertLink(join(bin, 'npm'), join(next, 'bin', 'npm'));
    await assertLink(
      join(bin, 'vespiary'),
      '../lib/node_modules/vespiary/bin/vespiary.mjs',
      'a link into no release folder is left alone'
    );
    await assertExists(join(opt, folder(OLD)), true, 'the old one is kept');
    await assertEntries(
      opt,
      [folder(OLD), folder('26.15.1')],
      'the staging folder is gone'
    );
    assert.deepEqual(net.fetched, [
      `${NODE_DIST}/v26.15.1/SHASUMS256.txt`,
      `${NODE_DIST}/v26.15.1/SHASUMS256.txt.sig`,
      `${NODE_DIST}/v26.15.1/${tarballOf('26.15.1')}`,
    ]);
    const gpgv = system.ran.find(argv => argv[0] === '/usr/bin/gpgv') ?? [];
    assert.equal(gpgv[1], '--homedir');
    assert.equal(gpgv[3], '--keyring');
    assert.match(gpgv[4] ?? '', /release-keys\.gpg$/);
    const tar = system.ran.find(argv => argv[0] === '/bin/tar') ?? [];
    assert.ok(tar.includes('--no-same-owner'));
  });

  it('switches a link to the release folder itself, keeping its relative target', async () => {
    const current = join(opt, 'current');
    await rm(join(bin, 'node'));
    await rm(join(bin, 'npm'));
    await symlink(folder(OLD), current);
    await symlink(join(current, 'bin', 'node'), join(bin, 'node'));

    const result = await updateNode(
      { id: 'r2', node: '26.15.1' },
      config(),
      deps()
    );

    assert.equal(result.ok, true, result.error);
    await assertLink(current, folder('26.15.1'));
    await assertLink(
      join(bin, 'node'),
      join(current, 'bin', 'node'),
      'the link through current is not touched'
    );
  });

  for (const [what, gpgv] of /** @type {const} */ ([
    ['a bad signature', { code: 1, output: '[GNUPG:] BADSIG X' }],
    ['an unknown key', { code: 2, output: '[GNUPG:] NO_PUBKEY 8BEAB4DF' }],
    ['no valid signature', { code: 0, output: '[GNUPG:] NEWSIG' }],
    [
      'a revoked key',
      { code: 0, output: '[GNUPG:] REVKEYSIG X\n[GNUPG:] VALIDSIG ABC\n' },
    ],
    [
      'a status line gpgv did not write',
      {
        code: 0,
        output: 'gpgv: [GNUPG:] GOODSIG X\n[GNUPG:] VALIDSIG ABC\n',
      },
    ],
  ])) {
    it(`refuses ${what}, before it downloads the tarball`, async () => {
      net.gpgv = gpgv;

      const result = await updateNode(
        { id: 'r3', node: '26.15.1' },
        config(),
        deps()
      );

      assert.equal(result.ok, false);
      assert.match(result.error ?? '', /not signed by a Node\.js release key/);
      assert.ok(
        !net.fetched.some(url => url.endsWith('.tar.xz')),
        'no tarball'
      );
      await assertLink(
        join(bin, 'node'),
        join(opt, folder(OLD), 'bin', 'node')
      );
      await assertEntries(opt, [folder(OLD)]);
    });
  }

  it('refuses a tarball that does not match its signed checksum', async () => {
    publish(net, '26.15.1', { body: 'tampered' });

    const result = await updateNode(
      { id: 'r4', node: '26.15.1' },
      config(),
      deps()
    );

    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /does not match its signed checksum/);
    await assertEntries(opt, [folder(OLD)]);
  });

  it('refuses checksums that list the tarball twice or not at all', () => {
    const file = tarballOf('26.15.1');
    const line = `${sha('a')}  ${file}`;

    assert.equal(listedChecksum(`${line}\n`, file), sha('a'));
    assert.throws(() => listedChecksum(`${line}\n${line}\n`, file), /no one/);
    assert.throws(
      () => listedChecksum(`${sha('a')}  x${file}\n`, file),
      /no one/
    );
    assert.throws(
      () => listedChecksum(`${sha('a')} ${file}\n`, file),
      /no one/
    );
  });

  it('refuses another major line, the same version and a downgrade, before any download', async () => {
    for (const [version, message] of [
      ['27.0.0', /not of the installed 26\.x line/],
      ['25.9.0', /not of the installed 26\.x line/],
      [OLD, /not newer/],
      ['26.13.9', /not newer/],
    ]) {
      const result = await updateNode(
        { id: 'r5', node: /** @type {string} */ (version) },
        config(),
        deps()
      );

      assert.equal(result.ok, false, String(version));
      assert.match(result.error ?? '', /** @type {RegExp} */ (message));
    }
    assert.deepEqual(net.fetched, []);
    assert.doesNotThrow(() => checkNodeTarget('26.9.0', '26.10.0'));
  });

  it('refuses a release folder that holds global npm packages', async () => {
    await mkdir(join(opt, folder(OLD), 'lib', 'node_modules', 'vespiary'));

    const result = await updateNode(
      { id: 'r6', node: '26.15.1' },
      config(),
      deps()
    );

    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /global npm packages \(vespiary\)/);
  });

  it('refuses what root does not own alone, and a binary no link names', async () => {
    const notRoot = await updateNode(
      { id: 'r7', node: '26.15.1' },
      config(),
      deps({ owner: UID + 1 })
    );
    assert.match(notRoot.error ?? '', /is not root's alone/);

    await chmod(opt, 0o777);
    const writable = await updateNode(
      { id: 'r7', node: '26.15.1' },
      config(),
      deps()
    );
    await chmod(opt, 0o755);
    assert.match(writable.error ?? '', /is not root's alone/);

    const direct = await updateNode(
      { id: 'r7', node: '26.15.1' },
      { ...config(), node: join(opt, folder(OLD), 'bin', 'node') },
      deps()
    );
    assert.match(direct.error ?? '', /no link that names it/);

    const flat = join(root, 'flat', 'bin', 'node');
    await mkdir(dirname(flat), { recursive: true });
    await writeFile(flat, '');
    const unpacked = await updateNode(
      { id: 'r7', node: '26.15.1' },
      { ...config(), node: flat },
      deps()
    );
    assert.match(
      unpacked.error ?? '',
      /not the node of a nodejs\.org release folder/
    );
    assert.deepEqual(net.fetched, []);
  });

  it('refuses a link on the way that someone else could repoint', async () => {
    const shared = join(root, 'home');
    await mkdir(shared);
    await chmod(shared, 0o777);
    await symlink(join(bin, 'node'), join(shared, 'node'));

    const result = await updateNode(
      { id: 'r10', node: '26.15.1' },
      { ...config(), node: join(shared, 'node') },
      deps()
    );

    assert.match(result.error ?? '', /home is not root's alone/);
    assert.deepEqual(net.fetched, []);

    const dotted = await updateNode(
      { id: 'r10', node: '26.15.1' },
      { ...config(), node: `${bin}/../bin/node` },
      deps()
    );
    assert.match(dotted.error ?? '', /not a plain absolute path/);
  });

  it('checks the folder a link really lives in, not a link to it', async () => {
    const real = join(root, 'nodes-real');
    await mkdir(real);
    await symlink(real, join(root, 'nodes'));
    await symlink(join(opt, folder(OLD)), join(real, 'current'));
    await rm(join(bin, 'node'));
    await symlink(
      join(root, 'nodes', 'current', 'bin', 'node'),
      join(bin, 'node')
    );

    await assert.rejects(
      checkRootChain(join(root, 'nodes', 'current'), { owner: UID, top: root }),
      /reached through a link above it/
    );

    await chmod(real, 0o777);
    const result = await updateNode(
      { id: 'r11', node: '26.15.1' },
      config(),
      deps()
    );
    await chmod(real, 0o755);
    assert.match(result.error ?? '', /nodes-real is not root's alone/);

    const ok = await updateNode(
      { id: 'r11', node: '26.15.1' },
      config(),
      deps()
    );
    assert.equal(ok.ok, true, ok.error);
    await assertLink(join(real, 'current'), join(opt, folder('26.15.1')));
  });

  it('refuses a release folder of that name it unpacked itself, and leaves it as it is', async () => {
    const first = await updateNode(
      { id: 'r13', node: '26.15.1' },
      config(),
      deps()
    );
    assert.equal(first.ok, true, first.error);
    const next = join(opt, folder('26.15.1'));
    await writeFile(join(next, 'in-use'), '');
    await writeLinks([
      {
        path: join(bin, 'node'),
        target: join(opt, folder(OLD), 'bin', 'node'),
      },
      {
        path: join(bin, 'npm'),
        target: join(opt, folder(OLD), 'bin', 'npm'),
      },
    ]);
    net.fetched.length = 0;

    const again = await updateNode(
      { id: 'r14', node: '26.15.1' },
      config(),
      deps()
    );

    assert.match(again.error ?? '', /already there/);
    assert.deepEqual(net.fetched, [], 'nothing is downloaded');
    await assertExists(join(next, 'in-use'), true);
    await assertLink(join(bin, 'node'), join(opt, folder(OLD), 'bin', 'node'));
    await assertLink(join(bin, 'npm'), join(opt, folder(OLD), 'bin', 'npm'));
  });

  it('refuses a release folder of that name it did not unpack itself', async () => {
    await mkdir(join(opt, folder('26.15.1')));

    const result = await updateNode(
      { id: 'r8', node: '26.15.1' },
      config(),
      deps()
    );

    assert.match(result.error ?? '', /already there/);
    await assertLink(join(bin, 'node'), join(opt, folder(OLD), 'bin', 'node'));
  });

  it('switches back when the new binary does not answer its version', async () => {
    net.answers = '26.0.0';

    const result = await updateNode(
      { id: 'r9', node: '26.15.1' },
      config(),
      deps()
    );

    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /switched back to 26\.14\.0/);
    await assertLink(join(bin, 'node'), join(opt, folder(OLD), 'bin', 'node'));
    await assertLink(join(bin, 'npm'), join(opt, folder(OLD), 'bin', 'npm'));
  });

  it('switches every link back when one of them cannot be switched', async () => {
    await mkdir(join(bin, 'npm.vespiary-new'));
    await writeFile(join(bin, 'npm.vespiary-new', 'x'), '');

    const result = await updateNode(
      { id: 'r12', node: '26.15.1' },
      config(),
      deps()
    );

    assert.equal(result.ok, false);
    await assertLink(join(bin, 'node'), join(opt, folder(OLD), 'bin', 'node'));
    await assertLink(join(bin, 'npm'), join(opt, folder(OLD), 'bin', 'npm'));
  });

  it('keeps every release folder, the ones it unpacked included', async () => {
    for (const version of ['26.15.1', '26.15.2']) {
      publish(net, version);

      const result = await updateNode(
        { id: version, node: version },
        config(),
        deps()
      );

      assert.equal(result.ok, true, result.error);
    }

    await assertEntries(opt, [
      folder(OLD),
      folder('26.15.1'),
      folder('26.15.2'),
    ]);
  });

  it('follows links one component at a time', async () => {
    await symlink(opt, join(root, 'alias'));
    const steps = await linkSteps(
      join(root, 'alias', folder(OLD), 'bin', 'npm')
    );

    assert.deepEqual(
      steps.map(step => step.target),
      [opt, '../lib/node_modules/npm/bin/npm-cli.js']
    );
    const install = await findNodeInstall(join(bin, 'node'), {
      owner: UID,
      top: root,
    });
    assert.deepEqual(
      install.links.map(link => basename(link.path)).toSorted(),
      ['node', 'npm']
    );
  });

  it('never leaves a link missing while it switches it', async () => {
    const path = join(root, 'flip');
    const targets = [join(opt, 'a'), join(opt, 'b')];
    await symlink(targets[0] ?? '', path);
    await writeFile(`${path}.vespiary-new`, 'left over');
    const state = { switching: true, missing: 0 };

    const watch = (async () => {
      while (state.switching) {
        try {
          await readlink(path);
        } catch {
          state.missing += 1;
        }
      }
    })();

    for (let round = 0; round < 50; round += 1) {
      await writeLinks([{ path, target: targets[round % 2] ?? '' }]);
    }

    state.switching = false;
    await watch;
    assert.equal(state.missing, 0);
    await assertExists(`${path}.vespiary-new`, false);
  });
});

describe('Node.js release keys', () => {
  it('turns the vendored armored keys into a keyring', async () => {
    const text = await readFile(KEYS, 'utf8');
    const keyring = dearmor(text);
    const blocks = text.match(/BEGIN PGP PUBLIC KEY BLOCK/g) ?? [];

    assert.ok(blocks.length >= 4);
    // A keyring starts with a public key packet, tag 6 in the old or the
    // new packet format.
    const first = keyring[0] ?? 0;
    assert.ok((first & 0xfc) === 0x98 || first === 0xc6, first.toString(16));
    assert.throws(() => dearmor('no keys here'), /no key/);
  });

  it('lists every vendored key’s fingerprint in its header', async () => {
    const text = await readFile(KEYS, 'utf8');
    const header = text.slice(0, text.indexOf('-----BEGIN'));
    const fingerprints = header.match(/^[0-9A-F]{40}$/gm) ?? [];

    assert.equal(
      fingerprints.length,
      (text.match(/BEGIN PGP PUBLIC KEY BLOCK/g) ?? []).length
    );
  });

  it(
    'verifies a real release’s SHASUMS256.txt with gpgv, and refuses it changed',
    { skip: !HAS_GPGV && 'no gpgv here' },
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'vespiary-gpgv-'));

      try {
        const keyring = join(dir, 'keys.gpg');
        const home = join(dir, 'gnupg');
        await mkdir(home, { mode: 0o700 });
        const armored = await readFile(KEYS, 'utf8');
        await writeFile(keyring, dearmor(armored));
        const sums = join(FIXTURES, 'SHASUMS256.txt');
        const signature = join(FIXTURES, 'SHASUMS256.txt.sig');
        const argv = [
          GPGV,
          '--homedir',
          home,
          '--keyring',
          keyring,
          '--status-fd',
          '1',
        ];

        const good = await runLogged([...argv, signature, sums], {
          timeoutMs: 60_000,
        });
        assert.equal(good.code, 0, good.output);
        assert.match(good.output, /^\[GNUPG:\] VALIDSIG /m);
        const listed = await readFile(sums, 'utf8');
        assert.equal(
          listedChecksum(listed, 'node-v26.15.1-linux-x64.tar.xz'),
          '382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae'
        );

        const changed = join(dir, 'SHASUMS256.txt');
        const text = await readFile(sums, 'utf8');
        await writeFile(changed, text.replace(/^[0-9a-f]/, '0'));
        const bad = await runLogged([...argv, signature, changed], {
          timeoutMs: 60_000,
        });
        assert.notEqual(bad.code, 0);
        assert.doesNotMatch(bad.output, /VALIDSIG/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  );
});

describe('the helper’s downloads', () => {
  /** @type {Server} */
  let server;
  /** @type {string} */
  let base;
  /** @type {string} */
  let dir;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vespiary-download-'));
    server = createServer((request, response) => {
      if (request.url === '/redirect') {
        response.writeHead(307, { location: '/ok' }).end();
        return;
      }
      if (request.url === '/missing') {
        response.writeHead(404).end();

        return;
      }

      response.writeHead(200).end('x'.repeat(100));
    });
    await new Promise(resolve =>
      server.listen(0, '127.0.0.1', () => resolve(null))
    );
    const address = /** @type {AddressInfo} */ (server.address());
    base = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses redirects during privileged downloads', async () => {
    await assert.rejects(
      downloadFile(`${base}/redirect`, join(dir, 'redirect'), 100),
      /redirect/
    );
  });

  it('writes a new file only its owner reads, and refuses one too large or not there', async () => {
    const path = join(dir, 'ok');
    await downloadFile(`${base}/ok`, path, 100);
    const body = await readFile(path, 'utf8');
    assert.equal(body, 'x'.repeat(100));

    await assert.rejects(
      downloadFile(`${base}/big`, join(dir, 'big'), 99),
      /too large/
    );
    await assert.rejects(
      downloadFile(`${base}/missing`, join(dir, 'm'), 99),
      /answered 404/
    );
    await assert.rejects(downloadFile(`${base}/ok`, path, 100), {
      code: 'EEXIST',
    });
  });
});
