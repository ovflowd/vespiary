import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { serveGit } from '#executor/__tests__/fixtures/git-login-host.mjs';
import { jailHome, SECRET } from '#executor/__tests__/fixtures/jail-home.mjs';
import { runGit } from '#executor/git.mjs';
import { prepareTransport } from '#git/transport.mjs';
import { git } from '#test/executor.mjs';

import { sshTarget } from '../remote.mjs';

/** @import { Workspace } from '#executor/types.d.ts' */

/**
 * Pushes from a repository of its own that borrows the clone's objects, as the
 * daemon does.
 *
 * @param {NonNullable<Awaited<ReturnType<typeof jailHome>>>} h - Workspaces
 * @param {Workspace} work - A checkout of the clone
 * @param {Record<string, string>} auth - The login
 */
const push = async (h, work, auth) => {
  const cwd = await mkdtemp(join(h.home, 'publish-'));
  const env = { ...h.deps.env, ...auth };
  await runGit(['init', '--bare', '--quiet', '--template='], { cwd, env });
  await writeFile(
    join(cwd, 'objects/info/alternates'),
    join(String(work.commonDir), 'objects')
  );
  const refs = `${work.baseCommit}:refs/heads/pushed`;
  const pushed = await runGit(['push', '--', h.project.source, refs], {
    cwd,
    env,
  });
  assert.equal(pushed.code, 0, pushed.stderr);
  assert.equal(git(h.root, ['rev-parse', 'pushed']), work.baseCommit);
};

describe('a remote in the jail', () => {
  it("takes the login of the node's own credential helper", async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    h.project.source = await serveGit(t, h.root);
    await assert.rejects(
      h.prepare('j_none'),
      /could not read Username|Authentication failed/
    );

    const helper = join(h.home, 'helper');
    await writeFile(
      helper,
      '#!/bin/sh\ntest "$1" = get && printf "username=demo\\npassword=secret\\n"\n',
      { mode: 0o700 }
    );
    await writeFile(
      join(h.home, '.gitconfig'),
      `[credential]\n\thelper = ${helper}\n`
    );
    const work = await h.prepare('j_work');
    await h.prepare('j_next');
    git(h.root, ['config', 'http.receivepack', 'true']);
    await push(h, work, {});
  });

  it('gets no SSH key', async t => {
    const umask = process.umask(0o007);
    t.after(() => process.umask(umask));
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    // Stands in for ssh: notes how it is called and runs the command here.
    const seen = join(h.home, 'seen');
    const bin = join(h.home, 'bin');
    await mkdir(bin);
    await writeFile(
      join(bin, 'ssh'),
      `#!/bin/sh
echo "$(umask) $@" >>'${seen}'
while [ "$1" != git@host.test ]; do
  if [ "$1" = -i ]; then grep -q 'made-up' "$2" || exit 3; fi
  shift
done
exec sh -c "$2"
`,
      { mode: 0o700 }
    );
    h.deps.env.PATH = `${bin}:${h.deps.env.PATH}`;
    h.project.source = `git@host.test:${h.root}`;
    const transport = await prepareTransport(
      h.home,
      /** @type {any} */ ({
        kind: 'ssh',
        host: 'host.test',
        privateKey: SECRET,
      })
    );
    t.after(() => transport.dispose());

    const work = await h.prepare('j_work', {}, transport.env);
    await h.prepare('j_next', {}, transport.env);
    await push(h, work, transport.env);
    const calls = await readFile(seen, 'utf8');
    assert.match(calls, /-i \S+\/key .*git@host\.test git-upload-pack '/);
    assert.match(calls, /git@host\.test git-receive-pack '/);
    // What `ssh` makes itself is not for the group to change, a clone is.
    const umasks = calls
      .trimEnd()
      .split('\n')
      .map(line => line.split(' ')[0]);
    assert.deepEqual([...new Set(umasks)], ['0027']);
    const { mode } = await stat(join(String(work.commonDir), 'objects'));
    assert.equal(mode & 0o070, 0o070);

    const [key] = /\S+\/key-\w+\/key/.exec(calls) ?? [];
    const alternates = join(String(work.commonDir), 'objects/info/alternates');
    await symlink(String(key), alternates);
    let failed = '';
    try {
      await h.prepare('j_link', {}, transport.env);
    } catch (error) {
      failed = String(/** @type {Error} */ (error).message);
    }
    assert.doesNotMatch(failed, /made-up/);
    await rm(alternates);
    // No pipe of a connection stays behind.
    const left = await readdir(join(h.home, 'git'));
    assert.deepEqual(
      left.filter(name => name.startsWith('ssh-')),
      []
    );
  });

  it('says what ssh said when it does not connect', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    h.project.source = `git@host.test:${h.root}`;
    await assert.rejects(
      h.prepare(
        'j_work',
        {},
        {
          GIT_SSH_COMMAND:
            'f() { echo "git@host.test: Permission denied (publickey)." >&2; exit 255; }; f',
        }
      ),
      /Permission denied \(publickey\)/
    );
  });

  it('refuses a folder with files of the daemon', async t => {
    const h = await jailHome(t);
    if (!h) {
      return;
    }
    for (const source of [h.home, join(h.home, 'accounts'), '/']) {
      h.project.source = source;
      await assert.rejects(h.prepare('j_work'), /Vespiary's own folder/);
    }
  });
});

it('splits SSH addresses as Git does', () => {
  for (const [url, host, port, path] of [
    ['git@host.test:org/repo.git', 'git@host.test', undefined, 'org/repo.git'],
    ['host:/srv/repo', 'host', undefined, '/srv/repo'],
    ['git@[host.test:2222]:org/repo', 'git@host.test', '2222', 'org/repo'],
    ['ssh://git@host.test/org/repo', 'git@host.test', undefined, '/org/repo'],
    ['ssh://git@host.test:2222/~me/repo', 'git@host.test', '2222', '~me/repo'],
    ['ssh://git@[::1]:22/repo', 'git@::1', '22', '/repo'],
    ['ssh://host.test/with%20space', 'host.test', undefined, '/with space'],
  ]) {
    assert.deepEqual(sshTarget(String(url)), { host, port, path }, url);
  }
  for (const url of ['ssh://-oProxyCommand=x/repo', '-oProxyCommand=x:repo']) {
    assert.throws(() => sshTarget(url), /unsupported SSH address/);
  }
});
