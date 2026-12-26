/** @import { Paths } from '#core/types.d.ts' */
/** @import { Logger } from 'pino' */
/** @import { Project, Job } from '#services/models.d.ts' */
/** @import { WorkspaceManager, Workspace } from '../../workspace-types.d.ts' */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Dir } from 'node:fs';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';

import {
  jailHome,
  knowsOptional,
} from '#executor/__tests__/fixtures/jail-home.mjs';
import { git, runGit } from '#executor/git.mjs';
import { pinnedEnv } from '#executor/workspace-context.mjs';

import { BWRAP } from '../command.mjs';
import { jobsRunAs } from '../fixed.mjs';
import { useJail } from '../index.mjs';
import { networkNeeds } from '../network.mjs';
import { expanded } from '../settings.mjs';

/** @import {Stats} from 'node:fs' */
/** @import { TestContext } from 'node:test' */

/**
 * @param {string} name - Whose it is
 * @returns {string} A made-up certificate
 */
const certificate = name =>
  `-----BEGIN CERTIFICATE-----\n${name}\n-----END CERTIFICATE-----\n`;
/** Made up, in the characters of a real one. */
const PRIVATE_KEY =
  '-----BEGIN PRIVATE KEY-----\nbWFkZS11cA==\n-----END PRIVATE KEY-----\n';
/** One name may lead to more than a certificate. */
const BOTH = `token = made-up\n${certificate('both')}${PRIVATE_KEY}`;

/**
 * @param {string} home - The daemon's home
 * @param {string} text - What is in a file
 * @returns {string} Where the jail finds a copy of it
 */
const copyIn = (home, text) =>
  join(
    home,
    'git',
    `certificates-${createHash('sha256').update(text).digest('hex')}`
  );

const HOST = 'https://git.example.invalid';

/**
 * Lets a folder look changed, so that its copy is not used again.
 *
 * @param {string} dir - The folder
 */
const touchFolder = async dir => {
  const { mode } = await stat(dir);
  await chmod(dir, mode & 0o7777);
};

/** Prints every file of a home and beside it, but for the clone and the
 * checkout: its name, then what it says. */
const LIST = `for file in $(find "$1" "$1-beside" -name repos -prune -o -name worktrees -prune -o ! -type d -print 2>/dev/null | sort); do echo "$file"; cat "$file"; done`;

/**
 * A home whose commands with an HTTP remote look around in the jail instead of
 * starting Git.
 *
 * @param {TestContext} t - Cleanup
 * @returns {Promise<{ h: { home: string; root: string; paths: Paths; deps: { paths: Paths; env: Record<string, string>; log: Logger; isolated: boolean; }; project: Project; manager: WorkspaceManager; prepare: (id: string, fields?: Partial<Job>, auth?: Record<string, string>) => Promise<Workspace>; }; beside: string; honest: string; view: (settings: string, env?: Record<string, string>, script?: string) => Promise<{ stdout: string; stderr: string; given: string[]; names: [] | RegExpMatchArray; texts: string; }>; work: Workspace; } | null>}
 */
const jailWithView = async t => {
  const h = await jailHome(t);
  if (!h) {
    return null;
  }
  const work = await h.prepare('j_work');
  const beside = `${h.home}-beside`;
  await mkdir(beside, { mode: 0o700 });
  t.after(() => rm(beside, { recursive: true, force: true }));
  const honest = join(h.home, 'honest-ca.pem');
  await writeFile(honest, certificate('honest'), { mode: 0o600 });

  /**
   * @param {string} settings - The user's Git settings for `[http]`
   * @param {Record<string, string>} [env] - More of the daemon's environment
   * @param {string} [script] - What to run there, with the home as `$1`
   * @returns {Promise<{ stdout: string; stderr: string; given: string[]; names: [] | RegExpMatchArray; texts: string; }>}
   */
  const view = async (settings, env = {}, script = LIST) => {
    const program = join(h.home, 'look');
    await writeFile(
      program,
      `#!/bin/sh
printf '%s\\n' "$@" >'${h.home}/arguments'
total=$# kept=0
for arg in "$@"; do test "$arg" = -- && break; kept=$((kept + 1)); done
while test "$total" -gt 0; do
  if test "$kept" -gt 0; then set -- "$@" "$1"; kept=$((kept - 1)); fi
  shift; total=$((total - 1))
done
exec ${BWRAP} "$@" -- /bin/sh -c '${script}' sh '${h.home}'
`,
      { mode: 0o700 }
    );
    useJail(h.paths, program);
    await writeFile(join(h.home, '.gitconfig'), `[http]\n${settings}\n`);
    const { code, stdout, stderr } = await runGit(
      ['-c', `remote.origin.url=${HOST}/demo.git`, 'fetch', 'origin'],
      { cwd: work.root, env: { ...pinnedEnv(work, h.deps.env), ...env } }
    );
    assert.equal(code, 0, stderr);
    const given = await readFile(join(h.home, 'arguments'), 'utf8');
    return {
      stdout,
      stderr,
      given: given.split('\n'),
      names: stdout.match(/^\/.+$/gm) ?? [],
      texts: stdout.replaceAll(/^\/.+\n/gm, ''),
    };
  };

  return { h, beside, honest, view, work };
};

describe('certificates that a setting or variable names', () => {
  it('are there for a command with a remote, as copies', async t => {
    const s = await jailWithView(t);
    if (!s) {
      return;
    }
    const { h, beside, honest, view } = s;
    // As an administrator keeps them: links on the way, names by hash, and
    // other files in the same folder.
    const store = join(beside, 'store');
    await mkdir(join(store, 'old'), { recursive: true, mode: 0o700 });
    await symlink('old', join(store, 'older'));
    await writeFile(join(store, 'root.crt'), certificate('root'));
    await writeFile(join(store, 'second'), certificate('second'));
    await writeFile(join(store, 'both.crt'), BOTH);
    await writeFile(join(store, 'server.pem'), PRIVATE_KEY);
    await writeFile(join(store, 'README'), 'about\n');
    await writeFile(join(store, 'notes.pem'), 'about\n');
    await symlink('store', join(beside, 'current'));
    await symlink(join(beside, 'current/root.crt'), join(h.home, 'linked.pem'));
    await symlink('second', join(store, '0a1b2c3d.0'));
    await link(join(store, 'root.crt'), join(store, 'again.crt'));

    const files = `sslCAInfo = ~/linked.pem
proxySSLCAInfo = ${store}/both.crt
[http "${HOST}/"]
sslCAInfo = ${honest}`;
    const { names, texts, stderr, given } = await view(files);
    assert.equal(stderr, '');
    const copies = ['root', 'both', 'honest'].map(name => certificate(name));
    const places = copies.map(text => copyIn(h.home, text));
    assert.deepEqual(names, places.toSorted());
    assert.deepEqual(texts.match(/^(?:root|both|honest)$/gm)?.toSorted(), [
      'both',
      'honest',
      'root',
    ]);
    assert.equal(texts.length, copies.join('').length);
    // Nor is the jail given a path of the user, which can lead elsewhere by then.
    const theirs = given.filter(
      arg => arg.startsWith(beside) || arg.startsWith(honest)
    );
    assert.deepEqual(theirs, []);

    const read = await view(
      `${files}\n[http]\nsslCAPath = ${beside}/current`,
      { SSL_CERT_FILE: honest, SSL_CERT_DIR: join(beside, 'current') },
      `cat "$(git config http.sslCAInfo)" "$(git config http.proxySSLCAInfo)" "$(git config http.${HOST}/.sslCAInfo)" "$SSL_CERT_FILE" | grep -v CERTIFICATE; for folder in "$(git config http.sslCAPath)" "$SSL_CERT_DIR"; do cd "$folder" && for file in *; do echo "$file: $(cat "$file" | tr "\\n" " ")"; done; done`
    );
    const folder = Object.entries({
      '0a1b2c3d.0': 'second',
      'again.crt': 'root',
      'both.crt': 'both',
      'root.crt': 'root',
      // Not all programs go by the names.
      second: 'second',
    })
      .map(
        ([name, of]) => `${name}: ${certificate(of).replaceAll('\n', ' ')}\n`
      )
      .join('');
    // Git says nothing about the others in the folder either.
    assert.equal(read.stderr, '');
    assert.equal(read.stdout, `root\nboth\nhonest\nhonest\n${folder}${folder}`);
  });

  it('are missing, with the reason, where others have a hand in them', async t => {
    const s = await jailWithView(t);
    if (!s) {
      return;
    }
    const { h, beside, honest, view } = s;
    const team = join(beside, 'team');
    const file = join(team, 'ca.pem');
    await mkdir(team, { mode: 0o700 });
    await writeFile(file, certificate('team'), { mode: 0o600 });
    await writeFile(join(team, 'other.pem'), certificate('other'), {
      mode: 0o600,
    });
    await writeFile(join(team, 'README'), 'about\n', { mode: 0o600 });
    for (const [setting, place, mode, back, left] of /** @type {const} */ ([
      [`sslCAInfo = ${file}`, team, 0o770, 0o700, []],
      [`sslCAInfo = ${file}`, file, 0o666, 0o600, []],
      [`sslCAPath = ${team}`, team, 0o770, 0o700, []],
      // The sticky bit keeps the names that are there. Others can add some.
      [`sslCAPath = ${team}`, team, 0o1777, 0o700, []],
      [`sslCAInfo = ${file}`, file, 0o1666, 0o600, []],
      // One file does not take the others with it.
      [`sslCAPath = ${team}`, file, 0o666, 0o600, ['other']],
    ])) {
      const settings = `proxySSLCAInfo = ${honest}\n${setting}`;
      await chmod(place, mode);
      await touchFolder(team);
      const exposed = await view(settings);
      const names = exposed.texts.match(/^\w+$/gm)?.toSorted();
      assert.deepEqual(names, ['honest', ...left], `${setting} ${place}`);
      // A folder like /tmp has to stay open, so nothing is to be run there.
      assert.match(
        exposed.stderr,
        mode === 0o1777
          ? /: others can put files into \/.+\/team: name a file instead\n$/
          : /can be changed by its group or by others: run `chmod go-w \/.+, then retry the job\n$/
      );
      await chmod(place, back);
      await touchFolder(team);
      const closed = await view(settings);
      assert.match(closed.texts, /^team$/m);
      assert.equal(closed.stderr, '');
    }
    // Words of the system, such as "permission denied", are no answer of a host.
    if (process.getuid?.() !== 0) {
      await chmod(file, 0);
      const closed = await view(`sslCAInfo = ${file}`);
      assert.equal(
        closed.stderr,
        `warning: not in Git's sandbox, http.sslcainfo: ${file} cannot be read\n`
      );
    }
    // The reason has the name that is in the setting, not where it leads.
    await symlink('master.key', join(h.home, 'my-ca.pem'));
    await symlink('accounts', join(h.home, 'my-certs'));
    const named = await view('sslCAInfo = ~/my-ca.pem\nsslCAPath = ~/my-certs');
    assert.equal(named.texts, '');
    assert.equal(
      named.stderr,
      `warning: not in Git's sandbox, http.sslcainfo: ${h.home}/my-ca.pem has no certificates in PEM form
warning: not in Git's sandbox, http.sslcapath: ${h.home}/my-certs has no certificates in PEM form, left out: 1 without a certificate
`
    );
    // One name given for both.
    const twice = await view(`sslCAInfo = ${honest}\nsslCAPath = ${honest}`);
    assert.equal(twice.texts, certificate('honest'));
    assert.match(twice.stderr, /honest-ca\.pem is not a folder/);

    // In the user's home that access is taken away, as for the ignore file.
    const trust = join(h.home, 'trust');
    const mine = join(trust, 'company.cert');
    await mkdir(trust);
    await writeFile(mine, certificate('mine'));
    for (const setting of [`sslCAInfo = ${mine}`, 'sslCAPath = ~/trust']) {
      await chmod(trust, 0o775);
      await chmod(mine, 0o664);
      const taken = await view(setting);
      assert.equal(taken.texts, certificate('mine'), setting);
      assert.equal(taken.stderr, '');
      for (const place of [trust, mine]) {
        const { mode } = await stat(place);
        assert.equal(mode & 0o022, 0, place);
      }
    }
  });

  it('are named by a clone that misses one, and never taken for an answer of the host', async t => {
    const s = await jailWithView(t);
    if (!s) {
      return;
    }
    const { h, beside, work } = s;
    useJail(h.paths, BWRAP);
    const folder = join(beside, `permission denied${' to all'.repeat(20)}`);
    await mkdir(folder);
    const file = join(folder, 'ca.pem');
    await writeFile(file, certificate('open'));
    await chmod(file, 0o666);
    const none = Array.from({ length: 12 }, (_, i) => `${folder}/none-${i}`);
    await writeFile(
      join(h.home, '.gitconfig'),
      `[http]\n\tsslCAInfo = ${file}\n\tsslCAPath = ${none.join(':')}\n`
    );
    // Nobody listens there.
    const url = 'https://127.0.0.1:1/demo.git';
    Object.assign(h.project, { id: 'p_far', name: 'far', source: url });
    // However much is missing, the reason that Git gives stays in the message.
    await assert.rejects(
      h.prepare('j_far'),
      /fatal: unable to access .+127\.0\.0\.1.+http\.sslcainfo: .+ca\.pem' can be changed by its group or by others/s
    );
    await assert.rejects(
      git(['ls-remote', '--', url], {
        cwd: work.root,
        env: pinnedEnv(work, h.deps.env),
      }),
      /git transport failed: network error$/
    );
  });

  it('are named by a signed commit that misses one', async t => {
    const s = await jailWithView(t);
    if (!s) {
      return;
    }
    const { h, work } = s;
    useJail(h.paths, BWRAP);
    const seen = join(String(work.commonDir), 'objects/seen');
    const program = join(h.home, 'sign');
    await writeFile(
      program,
      `#!/bin/sh
for file; do :; done
cat "$NODE_EXTRA_CA_CERTS" >'${seen}'
printf -- '-----BEGIN SSH SIGNATURE-----\\nmade-up\\n-----END SSH SIGNATURE-----\\n' >"$file.sig"
`,
      { mode: 0o700 }
    );
    const settings = [
      'user.name=v',
      'user.email=v@example.com',
      'gpg.format=ssh',
      `gpg.ssh.program=${program}`,
      'user.signingkey=key::ssh-ed25519 AAAA made-up',
      'commit.gpgsign=true',
    ].flatMap(pair => ['-c', pair]);
    const { code, stderr } = await runGit(
      [...settings, 'commit', '--allow-empty', '-q', '-m', 'work'],
      {
        cwd: work.root,
        env: {
          ...pinnedEnv(work, h.deps.env),
          VESPIARY_URL: HOST,
          VESPIARY_TOKEN: 'made-up',
          NODE_EXTRA_CA_CERTS: join(h.home, 'master.key'),
        },
      }
    );
    assert.equal(code, 0, stderr);
    assert.match(
      stderr,
      /^warning: not in Git's sandbox, NODE_EXTRA_CA_CERTS: .+master\.key has no certificates in PEM form\n/
    );
    const text = await readFile(seen, 'utf8');
    assert.equal(text, '');
  });

  it("leave the system's own as they are", async t => {
    const s = await jailWithView(t);
    if (!s) {
      return;
    }
    const system = '/etc/ssl/certs';
    const { stdout, stderr } = await s.view(
      `sslCAPath = ${system}\nsslCAInfo = ${system}/ca-certificates.crt`,
      { SSL_CERT_DIR: system },
      `ls "$(git config http.sslCAPath)" "$SSL_CERT_DIR" >/dev/null; test -e ${system}/ca-certificates.crt && head -c 1 "$(git config http.sslCAInfo)" >/dev/null && echo bundle; true`
    );
    assert.equal(stderr, '');
    const there = await stat(`${system}/ca-certificates.crt`).catch(() => null);
    assert.equal(stdout, there ? 'bundle\n' : '');
  });
});

/**
 * What a name can lead to besides certificates. Each is made beside the home and
 * returns the name.
 *
 * @type {Record<string, (place: { home: string, beside: string }) => Promise<string>>}
 */
const OTHERS = {
  'a secret of the daemon': async ({ home }) => join(home, 'master.key'),
  'a key of its user': async ({ home }) => join(home, '.ssh/id_ed25519'),
  'a link to a secret, with the name of a certificate': async ({
    home,
    beside,
  }) => {
    const place = join(beside, 'linked-ca.pem');
    await symlink(join(home, 'master.key'), place);
    return place;
  },
  'a second name of a secret': async ({ home, beside }) => {
    const place = join(beside, 'second-ca.pem');
    await link(join(home, 'master.key'), place);
    return place;
  },
  'a private key with the name of a certificate': async ({ beside }) => {
    const place = join(beside, 'server.pem');
    await writeFile(place, PRIVATE_KEY);
    return place;
  },
  'the lines around a certificate, and none between': async ({ beside }) => {
    const place = join(beside, 'empty.pem');
    await writeFile(place, certificate(''));
    return place;
  },
  'a certificate in another form, which Git cannot read': async ({
    beside,
  }) => {
    const place = join(beside, 'ca.crt');
    await writeFile(place, Buffer.from([0x30, 0x82, 1, 1, 0x30, 0x81, 0xa8]));
    return place;
  },
  'a certificate with a byte that none has': async ({ beside }) => {
    const place = join(beside, 'odd-ca.pem');
    await writeFile(place, certificate('ma\u00a0de'), 'latin1');
    return place;
  },
  'a file that is too large to look through': async ({ beside }) => {
    const place = join(beside, 'large-ca.pem');
    await writeFile(place, certificate('large'));
    await truncate(place, 5 * 1024 * 1024);
    return place;
  },
  'a folder with logins': async ({ home }) => join(home, 'accounts'),
};

describe('a name of a certificate shows nothing else', () => {
  for (const [what, make] of Object.entries(OTHERS)) {
    it(`for ${what}`, async t => {
      const s = await jailWithView(t);
      if (!s) {
        return;
      }
      const place = await make({ home: s.h.home, beside: s.beside });
      // The honest one shows that nothing else kept the other out.
      const control = `proxySSLCAInfo = ${s.honest}`;
      for (const [
        settings,
        env,
      ] of /** @type {[string, Record<string, string>][]} */ ([
        [`sslCAInfo = ${place}\n${control}`, {}],
        [`${control}\n[http "${HOST}/"]\nsslCAInfo = ${place}`, {}],
        [`sslCAPath = ${place}\n${control}`, {}],
        [control, { SSL_CERT_FILE: place }],
        [control, { NODE_EXTRA_CA_CERTS: place }],
        [control, { SSL_CERT_DIR: place }],
      ])) {
        const { texts, stderr } = await s.view(settings, env);
        const names = `${settings} ${JSON.stringify(env)}`;
        assert.equal(texts, certificate('honest'), names);
        assert.match(stderr, /^warning: not in Git's sandbox, .+: \/.+\n$/);
      }
    });
  }

  for (const [what, below] of Object.entries({
    'the whole home': '',
    'the root folder': null,
  })) {
    it(`for ${what}`, async t => {
      const s = await jailWithView(t);
      if (!s) {
        return;
      }
      const place = below === null ? '/' : join(s.h.home, below);
      const notes = join(s.h.home, 'notes');
      await writeFile(notes, 'made-up\n');
      await chmod(notes, 0o664);
      const control = `proxySSLCAInfo = ${s.honest}`;
      for (const [
        settings,
        env,
      ] of /** @type {[string, Record<string, string>][]} */ ([
        [`sslCAPath = ${place}\n${control}`, {}],
        [control, { SSL_CERT_DIR: place }],
      ])) {
        const { texts, names } = await s.view(settings, env);
        // The certificate in the home is in the folder too.
        assert.equal(
          texts,
          certificate('honest').repeat(below === null ? 1 : 2),
          `${settings} ${JSON.stringify(env)}`
        );
        const copies = join(s.h.home, 'git/certificates-');
        assert.ok(names.every(name => name.startsWith(copies)));
      }
      // Nor does it change a file that has nothing to do with it.
      const { mode } = await stat(notes);
      assert.equal(mode & 0o777, 0o664);
    });
  }
});

it('gives Git and Node.js the place of a copy, and nowhere for the rest', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const me = Number(process.getuid?.());
  // As if it was known who jobs run as.
  jobsRunAs(me + 1);
  const file = join(dir, 'root.crt');
  await writeFile(file, certificate('root'), { mode: 0o600 });
  await symlink('root.crt', join(dir, 'ca.pem'));
  for (const place of ['store/one.pem', 'same/two.pem']) {
    await mkdir(dirname(join(dir, place)), { mode: 0o700 });
    await writeFile(join(dir, place), BOTH, { mode: 0o600 });
  }
  // Nothing is said about a folder like this beside others: it has none.
  await mkdir(join(dir, 'about'), { mode: 0o700 });
  await writeFile(join(dir, 'about/README'), 'about\n');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: dir,
    NODE_EXTRA_CA_CERTS: join(dir, 'ca.pem'),
    SSL_CERT_FILE: join(dir, 'none.pem'),
    SSL_CERT_DIR: `:${dir}/none:${dir}/store::${dir}/same:${dir}/about:${file}`,
    HTTPS_PROXY: 'http://proxy.example.com',
  };
  const copies = join(dir, 'git');
  /** @type {[string, string][]} */
  const settings = [
    ['http.sslcainfo', '~/ca.pem'],
    ['http.proxysslcainfo', relative(process.cwd(), file)],
    ['http.https://git.example.com/.sslcainfo', ''],
    ['http.sslverify', 'true'],
  ];
  const needs = await networkNeeds(env, copies, settings);
  const copy = copyIn(dir, certificate('root'));
  const [store, same] = needs.read.filter(place => place !== copy);
  assert.deepEqual(needs.env, {
    NODE_EXTRA_CA_CERTS: copy,
    SSL_CERT_FILE: `/nonexistent${dir}/none.pem`,
    SSL_CERT_DIR: `/nonexistent${dir}/none:${store}:${same}:/nonexistent${dir}/about:/nonexistent${file}`,
    HTTPS_PROXY: 'http://proxy.example.com',
  });
  // It would be looked for in the checkout.
  const [, [, elsewhere]] = needs.pairs;
  assert.match(elsewhere, /^\/nonexistent\/.*root\.crt$/);
  assert.deepEqual(needs.pairs, [
    ['http.sslcainfo', copy],
    ['http.proxysslcainfo', elsewhere],
    ...settings.slice(2),
  ]);
  assert.equal(needs.read.length, 3);
  assert.match(
    needs.missing,
    /^warning: .+SSL_CERT_FILE: .+none\.pem is not there\nwarning: .+SSL_CERT_DIR: \/.+root\.crt is not a folder\nwarning: .+proxysslcainfo: \.\..+ needs a full path\n$/
  );
  for (const [path, mode, text] of /** @type {const} */ ([
    [copies, 0o700, null],
    [copy, 0o600, certificate('root')],
    [store, 0o700, null],
    [join(store, 'one.pem'), 0o600, certificate('both')],
    // Its name counts, too.
    [join(same, 'two.pem'), 0o600, certificate('both')],
  ])) {
    const info = await stat(path);
    assert.equal(info.mode & 0o777, mode, path);
    if (text !== null) {
      // What somebody changed or put there does not stay.
      await writeFile(path, 'changed');
      const planted = join(dirname(path), 'planted.pem');
      if (path !== copy) {
        await writeFile(planted, certificate('planted'));
      }
      t.mock.timers.tick(5000);
      await networkNeeds(env, copies, settings);
      const again = await readFile(path, 'utf8');
      assert.equal(again, text);
      const gone = await stat(planted).catch(() => null);
      assert.equal(gone, null);
    }
  }

  // As if everything belonged to the user that jobs run as.
  const { getuid } = process;
  t.after(() => {
    process.getuid = getuid;
  });
  process.getuid = () => me + 2;
  jobsRunAs(me);
  const theirs = await networkNeeds(env, copies);
  assert.deepEqual(theirs.read, []);
  assert.equal(theirs.env.NODE_EXTRA_CA_CERTS, `/nonexistent${dir}/ca.pem`);
  assert.match(theirs.missing, /belongs to another user/);
});

it('says why in a few lines, whoever named the files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  jobsRunAs(Number(process.getuid?.()) + 1);
  const store = join(dir, 'store');
  await mkdir(join(store, 'folder'), { recursive: true, mode: 0o700 });
  const names = Array.from({ length: 11 }, (_, i) => `${i + 10}.pem`);
  for (const name of ['0\nfatal: a line of its own.pem', ...names]) {
    await writeFile(join(store, name), certificate('open'));
    await chmod(join(store, name), 0o666);
  }
  await writeFile(join(store, 'README'), 'about\n');
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: join(dir, 'home'),
    SSL_CERT_DIR: names.map(name => join(dir, 'none', name)).join(':'),
  };
  const { missing } = await networkNeeds(env, join(dir, 'git'), [
    ['http.sslcapath', store],
  ]);
  const start = "warning: not in Git's sandbox,";
  const lines = names
    .slice(0, 10)
    .map(name => `${start} SSL_CERT_DIR: ${dir}/none/${name} is not there`);
  const said = missing.split('\n');
  assert.deepEqual(said.slice(0, 11), [
    ...lines,
    `${start} SSL_CERT_DIR: and 1 more`,
  ]);
  assert.match(
    said[11],
    /store has no certificates in PEM form, left out: 12 refused, such as 0\\nfatal: a line of its own\.pem: .+ can be changed by its group or by others.+; 1 without a certificate; 1 not a plain file$/
  );
  assert.deepEqual(said.slice(12), ['']);
});

it('reads and refuses only so many files of a folder', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  jobsRunAs(Number(process.getuid?.()) + 1);
  const shared = join(dir, 'shared');
  await writeFile(shared, '');
  await chmod(shared, 0o666);
  /**
   * @param {string} name - A folder to make
   * @param {[end: string, count: number, target: string][]} links - What is
   * in there besides a certificate, which comes last of those with such a name
   * @returns {Promise<string>}
   */
  const fill = async (name, links) => {
    const folder = join(dir, name);
    await mkdir(folder, { mode: 0o700 });
    for (const [end, count, target] of links) {
      for (let i = 0; i < count; i += 1) {
        await symlink(target, join(folder, `${i}${end}`));
      }
    }
    await writeFile(join(folder, 'z.pem'), certificate('last'));
    return folder;
  };
  // Neither refused files nor empty ones take the place of one that comes later.
  const crowd = await fill('crowd', [
    ['.pem', 1000, shared],
    ['', 1000, 'none'],
  ]);
  const closed = await fill('closed', [['.pem', 1001, shared]]);
  const folders = await fill('folders', [['.pem', 1001, dir]]);
  const env = { PATH: process.env.PATH ?? '', HOME: join(dir, 'home') };
  const { missing, read } = await networkNeeds(env, join(dir, 'git'), [
    ['http.sslcapath', crowd],
    ['http.https://a.example.com/.sslcapath', closed],
    ['http.https://b.example.com/.sslcapath', folders],
  ]);
  const why = `such as 0.pem: ${shared} can be changed by its group or by others: run \`chmod go-w ${shared}\`, then retry the job`;
  assert.equal(
    missing,
    `warning: not in Git's sandbox, http.sslcapath: ${crowd} is not complete, left out: 1000 refused, ${why}; 1 after the first 2000 files
warning: not in Git's sandbox, http.https://a.example.com/.sslcapath: ${closed} has no certificates in PEM form, left out: 1001 refused, ${why}; 1 after the first 1001 files
warning: not in Git's sandbox, http.https://b.example.com/.sslcapath: ${folders} has no certificates in PEM form, left out: 1 after the first 1001 files; 1001 not a plain file
`
  );
  const text = await readFile(join(read[0], 'z.pem'), 'utf8');
  assert.equal(text, certificate('last'));
});

it('stops listing a folder that has no end', async t => {
  const list = Dir.prototype[Symbol.asyncIterator];
  t.after(() => {
    Dir.prototype[Symbol.asyncIterator] = list;
  });
  const dir = await mkdtemp(join(tmpdir(), 'vsp-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  jobsRunAs(Number(process.getuid?.()) + 1);
  const [value] = await readdir(tmpdir(), { withFileTypes: true });
  value.isFile = () => false;
  value.isSymbolicLink = () => false;
  Dir.prototype[Symbol.asyncIterator] = async function* listForever() {
    try {
      for (;;) {
        yield value;
      }
    } finally {
      await this.close();
    }
  };
  const env = { PATH: process.env.PATH ?? '', HOME: join(dir, 'home') };
  const { missing } = await networkNeeds(env, join(dir, 'git'), [
    ['http.sslcapath', dir],
  ]);
  assert.match(
    missing,
    / has no certificates in PEM form, left out: everything after the first 50000 entries; 50000 not a plain file\n$/
  );
});

it('takes nothing that is another file by the time it is opened', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  jobsRunAs(Number(process.getuid?.()) + 1);
  const file = join(dir, 'ca.pem');
  await writeFile(file, certificate('root'), { mode: 0o600 });
  const env = { PATH: process.env.PATH ?? '', HOME: dir, SSL_CERT_FILE: file };
  const handle = await open(file);
  await handle.close();
  const files = Object.getPrototypeOf(handle);
  const { stat: look } = files;
  /**
   * @this {typeof handle}
   * @returns {Promise<Stats>} As if it was the next file
   */
  async function lookElsewhere() {
    const info = await look.call(this);
    info.ino += 1;
    return info;
  }
  t.mock.method(files, 'stat', lookElsewhere);
  const { read, missing } = await networkNeeds(env, join(dir, 'git'));
  assert.deepEqual(read, []);
  assert.match(missing, /ca\.pem changed while it was read: try again/);
});

it('uses the copy of a folder again for five seconds, not longer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  jobsRunAs(Number(process.getuid?.()) + 1);
  const store = join(dir, 'store');
  const file = join(store, 'ca.pem');
  await mkdir(store, { mode: 0o700 });
  await writeFile(file, certificate('first'), { mode: 0o600 });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const env = { PATH: process.env.PATH ?? '', HOME: dir, SSL_CERT_DIR: store };
  /** @returns {Promise<string>} What the certificate in the copy says */
  const look = async () => {
    const { read } = await networkNeeds(env, join(dir, 'git'));
    const text = await readFile(join(read[0], 'ca.pem'), 'utf8');
    return text.split('\n')[1];
  };
  // However long the copy takes.
  const handle = await open(file);
  await handle.close();
  const files = Object.getPrototypeOf(handle);
  const { stat: lookAt } = files;
  /**
   * @this {typeof handle}
   * @returns {ReturnType<typeof handle.stat>} After a while
   */
  function lookSlowly() {
    t.mock.timers.tick(60_000);
    return lookAt.call(this);
  }
  const slow = t.mock.method(files, 'stat', lookSlowly);
  const first = await look();
  assert.equal(first, 'first');
  slow.mock.restore();
  await writeFile(file, certificate('second'));
  t.mock.timers.tick(4999);
  const again = await look();
  assert.equal(again, 'first');
  t.mock.timers.tick(1);
  const later = await look();
  assert.equal(later, 'second');
  // Another daemon in this process has its own.
  const other = await networkNeeds(env, join(dir, 'other'));
  assert.ok(other.read[0].startsWith(join(dir, 'other')));
  // A change of the folder itself counts at once.
  await writeFile(file, certificate('third'));
  await writeFile(join(store, 'other.pem'), certificate('other'));
  const now = await look();
  assert.equal(now, 'third');
});

it('copies one folder after the other, as each clears its copy', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  jobsRunAs(Number(process.getuid?.()) + 1);
  const folders = ['a', 'b', 'c'];
  for (const folder of folders) {
    await mkdir(join(dir, folder), { mode: 0o700 });
    for (const name of ['1.pem', '2.pem', '3.pem', '4.pem']) {
      await writeFile(join(dir, folder, name), certificate(folder));
    }
  }
  const handle = await open(join(dir, 'a/1.pem'));
  await handle.close();
  const files = Object.getPrototypeOf(handle);
  const { read } = files;
  /** @type {string[]} Whose certificates are read, one after the other */
  const order = [];
  /**
   * @this {typeof handle}
   * @param {Buffer} buffer - Where it goes
   * @param {number} offset - From where on
   * @param {number} length - How much
   * @param {number} position - From where in the file
   * @returns {ReturnType<typeof handle.read>} As without the test
   */
  async function readAndTell(buffer, offset, length, position) {
    const done = await read.call(this, buffer, offset, length, position);
    order.push(String(buffer).split('\n')[1]);
    return done;
  }
  t.mock.method(files, 'read', readAndTell);
  const env = { PATH: process.env.PATH ?? '', HOME: dir };
  const all = await Promise.all(
    folders.map(folder =>
      networkNeeds(
        { ...env, SSL_CERT_DIR: join(dir, folder) },
        join(dir, 'git')
      )
    )
  );
  assert.equal(all.map(({ missing }) => missing).join(''), '');
  const turns = order.filter((name, i) => name !== order[i - 1]);
  assert.deepEqual(turns.toSorted(), folders, order.join(' '));
});

it('reads the name in a setting as Git does', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  jobsRunAs(Number(process.getuid?.()) + 1);
  await mkdir(join(dir, 'store'), { mode: 0o700 });
  await writeFile(join(dir, 'store/ca.pem'), certificate('root'));
  // What the user ignores is no certificate, whatever is missing.
  await writeFile(
    join(dir, '.gitconfig'),
    '[core]\n\texcludesFile = ~/ignore\n[vespiary]\n\tpath = ~/ignore\n'
  );
  const env = { PATH: process.env.PATH ?? '', HOME: dir };
  const copies = join(dir, 'git');
  const prefix = await expanded('%(prefix)/none', env);
  const file = copyIn(dir, certificate('root'));
  for (const [key, name] of [
    ['http.sslcainfo', 'store/ca.pem'],
    ['http.https://git.example.com/.sslcainfo', 'store/ca.pem'],
    ['http.proxysslcainfo', 'store/ca.pem'],
    ['http.sslcapath', 'store'],
  ]) {
    const there = await networkNeeds(env, copies, [[key, `~/${name}`]]);
    const [[, place]] = there.pairs;
    assert.ok(place.startsWith(file) || name === 'store', key);
    assert.deepEqual(there.read, [place]);
    const below = await networkNeeds(env, copies, [[key, '%(prefix)/none']]);
    assert.deepEqual(below.pairs, [[key, `/nonexistent${prefix}`]]);
    // Git would take it from the checkout, where it is a file of a job.
    const inside = await networkNeeds(env, copies, [
      [key, `:(optional)${name}`],
    ]);
    assert.deepEqual(inside.pairs, [[key, `/nonexistent/${name}`]]);
    assert.match(inside.missing, / store.* needs a full path\n$/);
    if (knowsOptional()) {
      const same = await networkNeeds(env, copies, [
        [key, `:(optional)~/${name}`],
      ]);
      assert.deepEqual(same.pairs, there.pairs);
      // Without it, Git takes the setting as not set: other hosts go on working.
      const without = await networkNeeds(env, copies, [
        [key, ':(optional)~/none'],
      ]);
      assert.deepEqual(without.pairs, [[key, ':(optional)/nonexistent']]);
      assert.deepEqual(without.read, []);
      assert.equal(without.missing, '');
    }
  }
  // Such as from a template with an empty variable.
  for (const [key, value] of [
    ['http.sslcainfo', ':(optional)'],
    ['http.sslcapath', ':(optional)'],
    ['http.sslcapath', ':(optional):'],
  ]) {
    const nothing = await networkNeeds(env, copies, [[key, value]]);
    assert.deepEqual(nothing.pairs, [[key, ':(optional)/nonexistent']]);
    assert.equal(nothing.missing, '');
  }
  // Git cannot read this one. It stops nothing else.
  const stranger = '~no-such-user-here/ca.pem';
  const needs = await networkNeeds(env, copies, [
    ['http.sslcainfo', stranger],
    ['http.sslverify', 'true'],
  ]);
  assert.equal(needs.pairs.length, 2);
  assert.match(needs.missing, /here\/ca\.pem needs a full path\n$/);
  // No program reads a variable that way.
  const name = '~/store/ca.pem';
  const both = await networkNeeds({ ...env, SSL_CERT_FILE: name }, copies, [
    ['http.sslcainfo', name],
  ]);
  assert.equal(both.env.SSL_CERT_FILE, '/nonexistent/~/store/ca.pem');
  assert.deepEqual(both.pairs, [['http.sslcainfo', file]]);
});

it("follows the links of the system's certificates to their end", async t => {
  const bundles = [
    '/etc/ssl/certs/ca-certificates.crt',
    '/etc/pki/tls/certs/ca-bundle.crt',
  ];
  const real = await Promise.all(
    bundles.map(path => realpath(path).catch(() => null))
  );
  const at = real.findIndex(path => path !== null);
  if (at < 0) {
    t.skip('no certificates of the system');
    return;
  }
  // As their owner: a sandbox can show root's files as those of another user.
  const { uid } = await stat('/');
  const { getuid } = process;
  t.after(() => {
    process.getuid = getuid;
  });
  process.getuid = () => uid;
  const needs = await networkNeeds(
    { SSL_CERT_DIR: '/etc/ssl/certs', NODE_EXTRA_CA_CERTS: bundles[at] },
    '/nonexistent/git',
    [['http.sslcainfo', bundles[at]]]
  );
  assert.deepEqual(needs.env, {
    SSL_CERT_DIR: '/etc/ssl/certs',
    NODE_EXTRA_CA_CERTS: real[at],
  });
  assert.deepEqual(needs.pairs, [['http.sslcainfo', real[at]]]);
  // The jail shows them anyway.
  assert.deepEqual(needs.read, []);
  assert.equal(needs.missing, '');
});
