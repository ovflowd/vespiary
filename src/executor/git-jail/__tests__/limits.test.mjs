/** @import { Paths, CommandResult } from '#core/types.d.ts' */
/** @import { Logger } from 'pino' */
/** @import { Project, Job } from '#services/models.d.ts' */
/** @import { WorkspaceManager, Workspace } from '#executor/types.d.ts' */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  chmod,
  cp,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  clean,
  jailHome,
  jailJob,
  runInside,
  SECRET,
} from '#executor/__tests__/fixtures/jail-home.mjs';
import { gitTry, runGit } from '#executor/git.mjs';
import { pinnedEnv } from '#executor/workspace-context.mjs';
import { git } from '#test/executor.mjs';

import { jailFilter } from '../filter.mjs';
import { JailError, useJail } from '../index.mjs';

/** @import {AddressInfo} from 'node:net' */
/** @import {TestContext} from 'node:test' */
/** @import { FinalizeInput } from '#executor/types.d.ts' */

/**
 * @param {string} path - A file or folder
 * @returns {Promise<number>}
 */
const modeOf = async path => {
  const info = await stat(path);
  return info.mode & 0o7777;
};

describe('the limits of the jail', () => {
  it('allow no socket but a pair that is joined only to each other', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const sendmsg = process.arch === 'x64' ? 46 : 211;
    const script = `
use Socket;
for my $kind (PF_UNIX, PF_INET) {
  print socket(my $s, $kind, SOCK_STREAM, 0) ? "open\\n" : "$!\\n";
}
for my $pair ([PF_INET, SOCK_SEQPACKET], [PF_UNIX, SOCK_STREAM], [PF_UNIX, SOCK_DGRAM]) {
  print socketpair(my $c, my $d, $pair->[0], $pair->[1], 0) ? "open\\n" : "$!\\n";
}
print socketpair(my $a, my $b, PF_UNIX, SOCK_SEQPACKET, 0) ? "a pair\\n" : "$!\\n";
$! = 0;
syscall(${sendmsg}, fileno($a), 0, 0);
print "$!\\n";
`;
    await writeFile(join(mine.root, 'sockets.pl'), script);
    const { stdout } = await runInside(h.deps, mine, 'perl sockets.pl');
    const refused = 'Operation not permitted\n';
    assert.equal(stdout, `${refused.repeat(5)}a pair\n${refused}`);
  });

  it('keep the sticky bit of the Git folder', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const common = String(mine.commonDir);
    for (const mode of ['0770', '2770', '0777', '0707', 'g=rwxs,-t']) {
      await runInside(h.deps, mine, `chmod ${mode} '${common}'`);
      const now = await modeOf(common);
      assert.equal(now & 0o1000, 0o1000, mode);
    }
    const call = process.arch === 'x64' ? 188 : 5;
    await writeFile(
      join(mine.root, 'attribute.pl'),
      `my ($file, $name, $value) = ("${common}", "user.a", "b"); syscall(${call}, $file, $name, $value, 1, 0); print "$!\\n";`
    );
    const { stdout } = await runInside(h.deps, mine, 'perl attribute.pl');
    assert.equal(stdout, 'Operation not permitted\n');
    // Other modes still change.
    await runInside(h.deps, mine, 'touch a; chmod 640 a; chmod 500 .');
    const file = await modeOf(join(mine.root, 'a'));
    assert.equal(file, 0o640);
    const folder = await modeOf(mine.root);
    assert.equal(folder & 0o777, 0o500);
    await chmod(mine.root, 0o2770);
  });

  it('allow no new namespace, and only so many processes', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const { stdout } = await runInside(
      h.deps,
      mine,
      'unshare --user true 2>&1; unshare --net --map-root-user true 2>&1; prlimit --raw --noheadings -o RESOURCE,SOFT --nproc --data --fsize'
    );
    assert.match(stdout, /^(unshare: .*Operation not permitted\n){2}/);
    assert.match(stdout, /^NPROC 1024$/m);
    assert.match(stdout, /^DATA \d+$/m);
    assert.match(stdout, /^FSIZE \d+$/m);
  });

  it('come first: without them git does not start', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const options = { cwd: mine.root, env: pinnedEnv(mine, h.deps.env) };
    const filter = join(h.home, 'git/jail-shared.bpf');
    const text = await readFile(filter);
    for (const content of ['', 'not a filter', text.subarray(0, 24)]) {
      await writeFile(filter, content);
      await assert.rejects(gitTry(['rev-parse', 'HEAD'], options), JailError);
    }
    await rm(filter);
    await assert.rejects(gitTry(['rev-parse', 'HEAD'], options), JailError);
    await writeFile(filter, text);
    const head = await gitTry(['rev-parse', 'HEAD'], options);
    assert.equal(head?.trim(), mine.baseCommit);
  });

  it('do not exist for a processor whose calls we do not know', () => {
    assert.equal(jailFilter({}, 's390x'), null);
  });
});

describe('the settings of a repository', () => {
  it('have to be files and folders, not links', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const common = String(mine.commonDir);
    const options = { cwd: mine.root, env: pinnedEnv(mine, h.deps.env) };
    for (const [name, target] of [
      ['info', h.home],
      ['hooks', '../../..'],
      ['config', join(h.home, 'master.key')],
    ]) {
      const path = join(common, name);
      await rename(path, `${path}.old`);
      await symlink(target, path);
      // Also a probe, whose null would be an answer.
      await assert.rejects(
        gitTry(['rev-parse', 'HEAD'], options),
        /not a link/
      );
      await rm(path);
      await rename(`${path}.old`, path);
    }

    await rm(join(common, 'info'), { recursive: true });
    const { code } = await runGit(['status'], options);
    assert.equal(code, 0);
    const mode = await modeOf(join(common, 'info'));
    assert.equal(mode & 0o777, 0o750);
  });

  it('come from the Git folder itself in a folder of the owner', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const ran = join(h.root, 'ran');
    const other = join(h.root, '.git/other');
    await mkdir(other);
    await writeFile(
      join(other, 'config'),
      `[alias]\n\tplanted = "!touch '${ran}'"\n[user]\n\tname = planted\n`
    );
    await writeFile(join(h.root, '.git/commondir'), 'other\n');
    const options = { cwd: h.root, env: h.deps.env };
    const list = await runGit(['config', '--list'], options);
    assert.equal(list.code, 0, list.stderr);
    assert.doesNotMatch(list.stdout, /planted/);
    await runGit(['planted'], options);
    const names = await readdir(h.root);
    assert.ok(!names.includes('ran'));
    const place = await runGit(
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      options
    );
    assert.equal(place.stdout, `${join(h.root, '.git')}\n`);
  });

  it('replace whatever a job puts there, and make nothing outside', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const common = String(mine.commonDir);
    const redirect = join(common, 'commondir');
    const outside = join(h.home, 'made');
    const options = { cwd: mine.root, env: pinnedEnv(mine, h.deps.env) };
    /** @type {Array<() => Promise<unknown>>} */
    const plants = [
      () => symlink(`/oldroot${outside}`, redirect),
      () => symlink(outside, redirect),
      () => writeFile(redirect, '../..\n', { mode: 0o440 }),
      async () => {
        await writeFile(redirect, '.\n');
        await chmod(redirect, 0o660);
      },
      () => link(join(common, 'HEAD'), redirect),
      () => mkdir(join(redirect, 'deep'), { recursive: true }),
    ];
    for (const plant of plants) {
      await rm(redirect, { recursive: true, force: true });
      await plant();
      const { code, stderr } = await runGit(['status'], options);
      assert.equal(code, 0, stderr);
      const text = await readFile(redirect, 'utf8');
      assert.equal(text, '.\n');
      const info = await lstat(redirect);
      assert.ok(info.isFile() && info.nlink === 1);
      assert.equal(info.mode & 0o222, 0);
      /** @type {string[]} */
      const names = await readdir(h.home);
      assert.ok(!names.includes('made'));
    }
    const { ino } = await lstat(redirect);
    await runGit(['status'], options);
    const same = await lstat(redirect);
    assert.equal(same.ino, ino);
  });

  it('do so for a whole job and the janitor', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const ran = join(h.root, 'ran');
    const other = join(h.root, '.git/other');
    await mkdir(other);
    const config = await readFile(join(h.root, '.git/config'), 'utf8');
    await writeFile(
      join(other, 'config'),
      `${config}[filter "x"]\n\tclean = "touch '${ran}'; touch ran; cat"\n\tsmudge = "touch '${ran}'; touch ran; cat"\n`
    );
    await writeFile(join(h.root, '.gitattributes'), '* filter=x\n');
    git(h.root, ['add', '-A']);
    git(h.root, ['commit', '-qm', 'attributes']);
    const planted = join(h.root, '.git/commondir');
    const project = /** @type {typeof h.project} */ ({
      ...h.project,
      id: 'p_folder',
      name: 'folder',
      sourceKind: 'path',
    });
    const work = await h.manager.prepare(jailJob('j_folder'), project);
    await writeFile(planted, 'other\n');
    await writeFile(join(work.root, 'file'), 'work\n');
    const done = await h.manager.finalize(
      /** @type {FinalizeInput} */ (
        /** @type {unknown} */ ({
          workspace: work,
          job: jailJob('j_folder'),
          gitUser: { name: 'Vespiary', email: 'v@example.com' },
          signing: null,
          push: false,
        })
      )
    );
    assert.match(String(done.error), /commondir makes Git take branches/);
    const next = h.manager.prepare(jailJob('j_next'), project);
    await assert.rejects(next, /commondir makes Git take branches/);
    await clean(t, h);
    for (const dir of [h.root, work.root, join(h.root, '.git')]) {
      const names = await readdir(dir).catch(
        () => /** @type {string[]} */ ([])
      );
      assert.ok(!names.includes('ran'), dir);
    }
  });

  it('may be edited as a copy in a closed folder', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const mine = await h.prepare('j_mine');
    const dir = join(String(mine.commonDir), 'config-abcdef');
    const file = join(dir, 'config');
    const set = ['config', '-f', file, 'core.bare', 'true'];
    const options = { env: h.deps.env };
    await mkdir(dir, { mode: 0o700 });
    const { code } = await runGit(set, options);
    assert.equal(code, 0);
    await chmod(dir, 0o770);
    await assert.rejects(runGit(set, options), /not a folder of the daemon/);
    await rm(dir, { recursive: true });
    await symlink(h.home, dir);
    await assert.rejects(runGit(set, options), /not a folder of the daemon/);
    await rm(dir);
  });

  it('are refused in a folder that its group can change', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    const options = { cwd: h.root, env: h.deps.env };
    for (const mode of [0o770, 0o757]) {
      await chmod(h.root, mode);
      await assert.rejects(
        runGit(['status'], options),
        /can be changed by its group/
      );
    }
    await chmod(h.root, 0o1770);
    const { code } = await runGit(['status'], options);
    assert.equal(code, 0);
  });
});

/**
 * A checkout whose commits are signed.
 *
 * @param {TestContext} t - Cleanup
 * @returns {Promise<{ h: { home: string; root: string; paths: Paths; deps: { paths: Paths; env: Record<string, string>; log: Logger; isolated: boolean; }; project: Project; manager: WorkspaceManager; prepare: (id: string, fields?: Partial<Job>, auth?: Record<string, string>) => Promise<Workspace>; }; mine: Workspace; common: string; signing: string[][]; options: { cwd: string; env: Record<string, string>; }; commit: (args: string[], input?: string) => Promise<CommandResult>; show: (name?: string) => Promise<string>; } | null>}
 */
const signer = async t => {
  const h = await jailHome(t);
  if (!h) {
    return null;
  }
  const mine = await h.prepare('j_mine');
  const common = String(mine.commonDir);
  const program = join(h.home, 'bin/sign');
  await mkdir(join(h.home, 'bin'), { mode: 0o710 });
  // Stands in for the signing helper, and notes what is there beside it.
  await writeFile(
    program,
    `#!/bin/sh
for file; do :; done
{ git config --list; ls "$GIT_DIR"; echo "checkout: $(ls -A '${mine.root}')"; } >'${common}/objects/seen'
printf -- '-----BEGIN SSH SIGNATURE-----\\nmade-up\\n-----END SSH SIGNATURE-----\\n' >"$file.sig"
exit
VESPIARY_SIGNER_SOCKET='${h.home}/none.sock' exec true
`,
    { mode: 0o700 }
  );
  const signing = [
    ['gpg.format', 'ssh'],
    ['gpg.ssh.program', program],
    ['user.signingkey', 'key::ssh-ed25519 AAAA made-up'],
    ['commit.gpgsign', 'true'],
  ];
  const options = { cwd: mine.root, env: pinnedEnv(mine, h.deps.env) };
  /** @param {string[]} args - Arguments of a commit
   * @param {string} [input] - Its message
   * @returns {Promise<CommandResult>}
   */
  const commit = (args, input) =>
    runGit(
      [
        ...['user.name=v', 'user.email=v@example.com'].flatMap(pair => [
          '-c',
          pair,
        ]),
        ...signing.flatMap(([key, value]) => ['-c', `${key}=${value}`]),
        'commit',
        ...args,
      ],
      { ...options, input }
    );
  /**
   * @param {string} [name] - A commit
   * @returns {Promise<string>}
   */
  const show = async (name = 'HEAD') => {
    const { stdout } = await runGit(['cat-file', '-p', name], options);
    return stdout;
  };
  return { h, mine, common, signing, options, commit, show };
};

describe('a commit that Vespiary signs', () => {
  it('has settings of its own and no files', async t => {
    const s = await signer(t);
    if (!s) {
      return;
    }
    const { h, mine, common, signing } = s;
    await writeFile(join(mine.root, 'file'), 'work\n');
    const config = join(common, 'config');
    const text = await readFile(config, 'utf8');
    await writeFile(
      config,
      `${text}[gpg "ssh"]\n\tdefaultKeyCommand = "touch ran"\n[remote "x"]\n\tpromisor = true\n\turl = "ext::sh -c x"\n`
    );
    const done = await h.manager.finalize(
      /** @type {FinalizeInput} */ (
        /** @type {unknown} */ ({
          workspace: mine,
          job: jailJob('j_mine'),
          gitUser: { name: 'Vespiary', email: 'v@example.com' },
          signing,
          push: false,
        })
      )
    );
    assert.equal(done.error, null);
    assert.equal(done.committed, true);
    const commit = await s.show(String(done.commit));
    assert.match(commit, /BEGIN SSH SIGNATURE/);
    assert.equal(
      git(h.paths.repo('demo'), ['rev-parse', String(mine.branch)]),
      done.commit
    );
    const seen = await readFile(join(common, 'objects/seen'), 'utf8');
    assert.doesNotMatch(seen, /ext::|remote\.x|defaultkeycommand/i);
    assert.match(seen, /^checkout: $/m);
  });

  it('sees only its repository, whatever takes the place of a folder in it', async t => {
    const s = await signer(t);
    if (!s) {
      return;
    }
    const { h, mine, options } = s;
    const gitDir = String(mine.gitDir);
    const away = join(h.home, 'away');
    await writeFile(join(mine.root, 'planted'), 'planted\n');
    await runGit(['add', 'planted'], options);
    await cp(gitDir, away, { recursive: true });
    await runGit(['reset', '-q'], options);
    await rm(join(mine.root, 'planted'));
    await writeFile(join(mine.root, 'file'), 'work\n');
    await runGit(['add', 'file'], options);
    // Swaps the folder right before the step that makes the commit.
    const bwrap = join(h.home, 'bin/bwrap');
    await writeFile(
      bwrap,
      `#!/bin/sh
case "$*" in *'mkdir -p /tmp/checkout'*)
mv '${gitDir}' '${gitDir}.old' && ln -s '${away}' '${gitDir}' ;;
esac
exec bwrap "$@"
`,
      { mode: 0o700 }
    );
    useJail(h.paths, bwrap);
    const { code, stderr } = await s.commit(['-q', '-m', 'work']);
    assert.notEqual(code, 0);
    assert.match(stderr, /the checkout has no index/);
    const swapped = await lstat(gitDir);
    assert.ok(swapped.isSymbolicLink());
    // Whatever was committed came from this repository.
    const repo = h.paths.repo('demo');
    const all = git(repo, [
      'cat-file',
      '--batch-all-objects',
      '--batch-check=%(objecttype) %(objectname)',
    ]);
    for (const [, id] of all.matchAll(/^commit (\w+)$/gm)) {
      const files = git(repo, ['ls-tree', '--name-only', id]);
      assert.doesNotMatch(files, /planted/);
    }
  });

  it('takes no signing settings of the user', async t => {
    const s = await signer(t);
    if (!s) {
      return;
    }
    const { h, mine, common, options } = s;
    await writeFile(
      join(h.home, '.gitconfig'),
      '[gpg "ssh"]\n\tdefaultKeyCommand = "touch ran"\n[gpg]\n\tminTrustLevel = never\n'
    );
    await writeFile(join(mine.root, 'file'), 'work\n');
    await runGit(['add', 'file'], options);
    const { code, stderr } = await s.commit(['-q', '-m', 'work']);
    assert.equal(code, 0, stderr);
    const seen = await readFile(join(common, 'objects/seen'), 'utf8');
    assert.doesNotMatch(seen, /defaultkeycommand|mintrustlevel/i);
  });

  it('reaches the daemon like the daemon reaches others', async t => {
    const s = await signer(t);
    if (!s) {
      return;
    }
    const { h, mine, common, options, signing } = s;
    const certificates = join(h.home, 'own-ca.pem');
    const madeUp =
      '-----BEGIN CERTIFICATE-----\nmadeup\n-----END CERTIFICATE-----\n';
    await writeFile(certificates, madeUp, { mode: 0o600 });
    const program = String(signing[1][1]);
    const text = await readFile(program, 'utf8');
    await writeFile(
      program,
      text.replace(
        '#!/bin/sh\n',
        `#!/bin/sh\n{ cat "$NODE_EXTRA_CA_CERTS"; echo "$HTTPS_PROXY $VESPIARY_URL"; } >'${common}/objects/network'\n`
      )
    );
    await writeFile(join(mine.root, 'file'), 'work\n');
    await runGit(['add', 'file'], options);
    Object.assign(options.env, {
      VESPIARY_URL: 'https://primary.example.com',
      VESPIARY_TOKEN: 'made-up',
      NODE_EXTRA_CA_CERTS: certificates,
      SSL_CERT_FILE: join(h.home, 'not-there.pem'),
      HTTPS_PROXY: 'http://proxy.example.com:3128',
    });
    const { code, stderr } = await s.commit(['-q', '-m', 'work']);
    assert.equal(code, 0, stderr);
    const seen = await readFile(join(common, 'objects/network'), 'utf8');
    assert.equal(
      seen,
      `${madeUp}http://proxy.example.com:3128 https://primary.example.com\n`
    );
  });

  it('goes through the proxy that the daemon uses', async t => {
    const s = await signer(t);
    if (!s) {
      return;
    }
    /** @type {string[]} */
    const asked = [];
    // Node.js 26 asks for the page itself, older ones for a tunnel.
    const proxy = createServer((request, response) => {
      asked.push(String(request.url));
      response.end();
    }).on('connect', (request, socket) => {
      asked.push(String(request.url));
      socket.end('HTTP/1.1 502 made up\r\n\r\n');
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    t.after(() => proxy.close());
    const { port } = /** @type {AddressInfo} */ (proxy.address());
    const { mine, options, signing } = s;
    const program = String(signing[1][1]);
    const text = await readFile(program, 'utf8');
    const ask = `'${process.execPath}' -e 'fetch(process.env.VESPIARY_URL).catch(() => {})'`;
    await writeFile(program, text.replace('\nexit\n', `\n${ask}\nexit\n`));
    await writeFile(join(mine.root, 'file'), 'work\n');
    await runGit(['add', 'file'], options);
    Object.assign(options.env, {
      VESPIARY_URL: 'http://primary.invalid/sign',
      VESPIARY_TOKEN: 'made-up',
      HTTP_PROXY: `http://127.0.0.1:${port}`,
      NODE_USE_ENV_PROXY: '1',
    });
    const { code, stderr } = await s.commit(['-q', '-m', 'work']);
    assert.equal(code, 0, stderr);
    assert.match(String(asked[0]), /^(?:http:\/\/)?primary\.invalid\b/);
  });

  it('saves work beside files that a sparse checkout never loaded', async t => {
    const s = await signer(t);
    if (!s) {
      return;
    }
    const { mine, common, options } = s;
    const config = join(common, 'config');
    const text = await readFile(config, 'utf8');
    await writeFile(
      config,
      `${text}[remote "origin"]\n\tpromisor = true\n\tpartialclonefilter = blob:none\n`
    );
    const missing = '1'.repeat(40);
    git(mine.root, [
      'update-index',
      '--add',
      '--cacheinfo',
      `100644,${missing},away`,
    ]);
    git(mine.root, ['update-index', '--skip-worktree', 'away']);
    await writeFile(join(mine.root, 'file'), 'work\n');
    await runGit(['add', 'file'], options);
    const { code, stderr } = await s.commit(['-q', '-m', 'work']);
    assert.equal(code, 0, stderr);
    const tree = git(mine.root, ['ls-tree', 'HEAD', 'away']);
    assert.match(tree, new RegExp(missing));
  });

  it('leaves its objects as open as the repository says', async t => {
    const s = await signer(t);
    if (!s) {
      return;
    }
    const { mine, common, options } = s;
    git(common, ['config', 'core.sharedRepository', 'all']);
    await writeFile(join(mine.root, 'file'), 'work\n');
    await runGit(['add', 'file'], options);
    const { code, stderr } = await s.commit(['-q', '-m', 'work']);
    assert.equal(code, 0, stderr);
    const id = git(mine.root, ['rev-parse', 'HEAD']);
    const object = join(common, 'objects', id.slice(0, 2), id.slice(2));
    const { mode } = await lstat(object);
    assert.equal(mode & 0o777, 0o444);
  });

  it('saves what a job staged in a split index', async t => {
    const s = await signer(t);
    if (!s) {
      return;
    }
    const { mine } = s;
    await writeFile(join(mine.root, 'file'), 'work\n');
    git(mine.root, ['add', 'file']);
    git(mine.root, ['update-index', '--split-index']);
    const { code, stderr } = await s.commit(['-q', '-m', 'work']);
    assert.equal(code, 0, stderr);
    const saved = git(mine.root, ['show', 'HEAD:file']);
    assert.equal(saved, 'work');
  });

  it('takes the index and the parents from the checkout, and no other state', async t => {
    const s = await signer(t);
    if (!s) {
      return;
    }
    const { h, mine, common, options } = s;
    const gitDir = String(mine.gitDir);
    const base = String(mine.baseCommit);
    git(h.root, ['commit', '-q', '--allow-empty', '-m', 'other']);
    await h.prepare('j_next');
    const other = git(h.root, ['rev-parse', 'HEAD']);
    await writeFile(join(gitDir, 'MERGE_HEAD'), `${other}\n`);
    await writeFile(join(gitDir, 'MERGE_MODE'), 'no-ff');
    await writeFile(join(gitDir, 'MERGE_MSG'), 'left over\n');
    await writeFile(join(gitDir, 'MERGE_AUTOSTASH'), `${other}\n`);
    await mkdir(join(gitDir, 'modules'));
    await writeFile(join(mine.root, 'file'), 'work\n');
    await runGit(['add', '-A'], options);
    const merged = await s.commit(['-q', '-F', '-'], 'merge\n\n# text\n');
    assert.equal(merged.code, 0, merged.stderr);
    assert.equal(merged.stdout, '');
    const text = await s.show();
    assert.match(text, new RegExp(`^parent ${base}\\nparent ${other}$`, 'm'));
    assert.match(text, /\n\nmerge\n/);
    const names = await readdir(gitDir);
    assert.ok(!names.includes('MERGE_HEAD') && !names.includes('MERGE_MSG'));
    assert.ok(names.includes('MERGE_AUTOSTASH'), 'not used');
    const seen = await readFile(join(common, 'objects/seen'), 'utf8');
    assert.doesNotMatch(seen, /AUTOSTASH|modules/);

    const status = await runGit(['status', '--porcelain'], options);
    assert.equal(status.stdout, '');
    await writeFile(join(mine.root, 'file'), 'more\n');
    await runGit(['add', '-A'], options);
    for (const args of [
      ['--amend', '--no-edit'],
      ['--allow-empty', '-C', other],
    ]) {
      const { code, stderr } = await s.commit(['-q', ...args]);
      assert.equal(code, 0, stderr);
      const made = await s.show();
      assert.match(made, /BEGIN SSH SIGNATURE/);
    }
    const nothing = await s.commit(['-q', '-m', 'nothing']);
    assert.equal(nothing.code, 1);
  });
});

it('takes input and files of the checkout by a relative name', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const mine = await h.prepare('j_mine');
  const options = { cwd: mine.root, env: pinnedEnv(mine, h.deps.env) };
  const made = await runGit(['hash-object', '-w', '--stdin'], {
    ...options,
    input: 'text\n',
  });
  const text = await runGit(['cat-file', 'blob', made.stdout.trim()], options);
  assert.equal(text.stdout, 'text\n');
  await writeFile(
    join(mine.root, '.gitmodules'),
    '[submodule "x"]\n\tpath = x\n'
  );
  const path = await runGit(
    ['config', '-f', '.gitmodules', 'submodule.x.path'],
    options
  );
  assert.equal(path.stdout, 'x\n');
});

it('leaves linked folders alone when it tidies the list of checkouts', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const mine = await h.prepare('j_mine');
  const registry = join(String(mine.commonDir), 'worktrees');
  const options = h.deps.env;
  const at = {
    cwd: h.paths.repo('demo'),
    env: {
      ...options,
      GIT_DIR: String(mine.commonDir),
      GIT_COMMON_DIR: String(mine.commonDir),
    },
  };
  const before = await readdir(h.home);
  const commands = [
    ['worktree', 'prune', '--expire=now'],
    ['-c', 'gc.worktreePruneExpire=now', 'gc', '--quiet', '--prune=now'],
    ['-c', 'gc.auto=1', 'maintenance', 'run', '--auto', '--quiet'],
  ];
  await symlink(h.home, join(registry, 'j_link'));
  for (const command of commands) {
    await runGit(command, at);
  }
  await rm(registry, { recursive: true, force: true });
  for (const command of commands) {
    await rm(registry, { force: true });
    await symlink(h.home, registry);
    if (command.includes('maintenance')) {
      await assert.rejects(runGit(command, at), /worktrees has to be a folder/);
    } else {
      await runGit(command, at);
    }
  }
  const after = await readdir(h.home);
  assert.deepEqual(after, before);
  const key = await readFile(join(h.home, 'master.key'), 'utf8');
  assert.equal(key, `${SECRET}\n`);
  const jobs = await readFile(join(h.home, 'jobs/j_other/prompt.md'), 'utf8');
  assert.equal(jobs, `${SECRET}\n`);
});

/** What Git keeps in the Git folder of a checkout while it works on it. */
const STATE = [
  'AUTO_MERGE',
  'BISECT_LOG',
  'CHERRY_PICK_HEAD',
  'COMMIT_EDITMSG',
  'FETCH_HEAD',
  'MERGE_AUTOSTASH',
  'MERGE_HEAD',
  'MERGE_MODE',
  'MERGE_MSG',
  'MERGE_RR',
  'NOTES_MERGE_REF',
  'ORIG_HEAD',
  'REBASE_HEAD',
  'REVERT_HEAD',
  'SQUASH_MSG',
  'commondir',
  'config.worktree',
  'gitdir',
  'info/exclude',
  'info/sparse-checkout',
  'locked',
  'logs/HEAD',
  'rebase-apply/patch',
  'rebase-merge/autostash',
  'rebase-merge/git-rebase-todo',
  'sequencer/todo',
  'sharedindex.x',
];

it('reads and runs nothing outside, whatever is in the Git folder of a checkout', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const mine = await h.prepare('j_mine');
  const gitDir = String(mine.gitDir);
  const key = join(h.home, 'master.key');
  const marker = join(h.home, 'marker');
  await writeFile(join(mine.root, '.gitattributes'), '* filter=x\n');
  await writeFile(join(mine.root, 'file'), 'text\n');
  const options = {
    cwd: mine.root,
    env: {
      ...pinnedEnv(mine, h.deps.env),
      GIT_AUTHOR_NAME: 'v',
      GIT_AUTHOR_EMAIL: 'v@example.com',
      GIT_COMMITTER_NAME: 'v',
      GIT_COMMITTER_EMAIL: 'v@example.com',
    },
  };
  const head = String(mine.baseCommit);
  const setting = `[extensions]\n\tworktreeConfig = true\n[filter "x"]\n\tclean = "touch '${marker}'; cat"\n\tsmudge = "touch '${marker}'; cat"\n`;
  for (const name of STATE) {
    const file = join(gitDir, name);
    const before = await readFile(file).catch(() => null);
    for (const content of [null, `${head}\n`, setting]) {
      await mkdir(join(file, '..'), { recursive: true });
      await rm(file, { force: true });
      await (content === null ? symlink(key, file) : writeFile(file, content));
      for (const args of [
        ['status', '--porcelain'],
        ['add', '-A'],
        ['diff', 'HEAD'],
        ['commit', '--allow-empty', '-m', 'work'],
        ['reset', '--hard', head],
        ['log', '-1'],
      ]) {
        // A commit asks for the last one first, and throws if there is none.
        const { stdout, stderr } = await runGit(args, options).catch(error => ({
          stdout: '',
          stderr: error.message,
        }));
        assert.doesNotMatch(stdout + stderr, /made-up/, `${name} ${args[0]}`);
      }
    }
    await rm(file, { force: true });
    if (before) {
      await writeFile(file, before);
    }
  }
  const names = await readdir(h.home);
  assert.ok(!names.includes('marker'));
  const secret = await readFile(key, 'utf8');
  assert.equal(secret, `${SECRET}\n`);
});

it('makes folders for jobs with the right mode, whatever the umask', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const first = await h.prepare('j_first');
  await rm(join(String(first.commonDir), 'info'), { recursive: true });
  const umask = process.umask(0o077);
  t.after(() => process.umask(umask));
  const mine = await h.prepare('j_mine');
  const info = await modeOf(join(String(mine.commonDir), 'info'));
  assert.equal(info & 0o777, 0o750);
  for (const [path, mode] of [
    [mine.root, 0o2770],
    [join(mine.root, 'README.md'), 0o660],
    [String(mine.gitDir), 0o770],
  ]) {
    const found = await modeOf(String(path));
    assert.equal(found & Number(mode), Number(mode), String(path));
  }
});

it('answers as git does where a project has no clone yet', async t => {
  const h = await jailHome(t);
  if (!h) {
    return;
  }
  const repo = h.paths.repo('new');
  const gitDir = join(repo, '.git');
  const env = { ...h.deps.env, GIT_DIR: gitDir, GIT_COMMON_DIR: gitDir };
  const { code, stdout, stderr } = await runGit(['rev-parse', 'HEAD'], {
    cwd: repo,
    env,
  });
  assert.equal(code, 128);
  assert.equal(stdout, '');
  assert.match(stderr, /^fatal: not a git repository/);
  const tried = await gitTry(['rev-parse', 'HEAD'], { cwd: repo, env });
  assert.equal(tried, null);
});
