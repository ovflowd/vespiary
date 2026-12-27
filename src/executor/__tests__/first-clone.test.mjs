/** @import { Paths } from '#core/types.d.ts' */
/** @import { ChildProcessByStdio } from 'child_process' */
/** @import { Readable } from 'stream' */

import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { pathExists } from '#core/file-entry.mjs';
import { readFileOrNull } from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';
import { modeOf, createSourceRepo, git } from '#test/executor.mjs';
import { sandboxProblem } from '#test/git-jail.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

import { gitConfigEnv } from '../git.mjs';
import { backend } from './fixtures/git-backend.mjs';

/** @import {AddressInfo, Server} from 'node:net' */
/** @import { TestContext } from 'node:test' */
/**
 * @import { Workspace } from '../types.d.ts'
 * @returns {string}
 */

const fixture = (/** @type {string} */ name) =>
  join(import.meta.dirname, 'fixtures', name);

/**
 * @param {TestContext} t - Cleanup scope
 * @param {Server} server - Local test server
 * @returns {Promise<string>} Its address
 */
const listen = async (t, server) => {
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const { port } = /** @type {AddressInfo} */ (server.address());
  return `http://127.0.0.1:${port}`;
};

/**
 * A node whose agents are another user, with a job that writes wherever the
 * daemon's group can, from before the first clone on.
 *
 * @param {TestContext} t - Cleanup scope
 * @param {{ settings?: string, attributes?: string }} [plants] - What the job
 * adds to the settings and the attributes of a clone
 * @returns {Promise<{ source: string; user: string; paths: Paths; ran: string; planted: string; seen(): Promise<string[]>; got(): Promise<string>; letJobTry(): Promise<void>; prepare(jobs: { source?: string; name?: string; id?: string; branch?: string; auth?: Record<string, string>; }[]): { child: ChildProcessByStdio<null, Readable, null>; done: Promise<{ workspace?: Workspace; error?: string; }[]>; }; }>}
 */
const setup = async (t, { settings, attributes = '* filter=job\n' } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'vespiary-first-'));
  const source = await createSourceRepo();
  /** @type {(() => void)[]} */
  const stops = [];
  t.after(async () => {
    // First what still writes there, or the files stay and it runs on.
    for (const stop of stops) {
      stop();
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    await rm(source, { recursive: true, force: true });
  });
  const [home, user] = [join(root, 'home'), join(root, 'user')];
  const paths = createPaths(home);
  await mkdir(join(user, 'bin'), { recursive: true });
  await mkdir(paths.reposDir, { recursive: true });
  // Lists who gets into the folder of `demo` at that moment, and keeps the
  // daemon from going on after a clone until the job has tried again.
  await writeFile(
    join(user, 'bin/bwrap'),
    `#!/bin/sh
export PATH="\${PATH#*:}"
case " $* " in
  *" clone "* | *" core.sharedRepository group "*)
    ls -ld '${paths.repo('demo')}' '${paths.repo('demo')}/.git' 2>/dev/null |
      cut -c1-10 >> "${user}/seen" ;;
esac
bwrap "$@"
code=$?
case " $* " in
  *" clone "*)
    if [ -e "${user}/cut" ]; then
      for dir; do :; done
      touch "${user}/cloned"
      while [ -e "$dir/.git/HEAD" ]; do sleep 0.001; done
      touch "$dir/late"
      while [ -e "$dir" ]; do sleep 0.001; done
      mkdir "$dir"
      sleep 600
    fi
    touch "${user}/ask"
    while [ -e "${user}/ask" ]; do sleep 0.02; done ;;
esac
exit $code
`,
    { mode: 0o700 }
  );

  const [ran, log] = [join(user, 'ran'), join(user, 'got')];
  const planted =
    settings ??
    `[filter "job"]\n\tsmudge = "echo ran >> '${ran}'; cat"\n[core]\n\tfsmonitor = "echo ran >> '${ran}'"\n`;
  const job = fork(fixture('group-writer.mjs'), [
    home,
    planted,
    attributes,
    log,
  ]);
  stops.push(() => job.kill('SIGKILL'));
  await once(job, 'message');

  return {
    source,
    user,
    paths,
    ran,
    planted,
    /**
     * The modes of the clone's folder while Git made or changed it.
     * @returns {Promise<string[]>}
     */
    async seen() {
      const list = await readFile(join(user, 'seen'), 'utf8');
      return list.trim().split('\n');
    },
    /**
     * Where the job got in.
     * @returns {Promise<string>}
     */
    async got() {
      const list = await readFileOrNull(log);
      return list ?? '';
    },
    /** Gives the job time to try everything once more. */
    async letJobTry() {
      const ask = join(user, 'ask');
      await writeFile(ask, '');
      await waitUntil(async () => {
        const waits = await pathExists(ask);
        return !waits;
      });
    },
    /**
     * Prepares a job of each project at once, as the daemon does.
     *
     * @param {{ source?: string, name?: string, id?: string, branch?: string, auth?: Record<string, string> }[]} jobs - What differs
     * @returns {{ child: ChildProcessByStdio<null, Readable, null>; done: Promise<{ workspace?: Workspace; error?: string; }[]>; }}
     */
    prepare(jobs) {
      const input = jobs.map(({ source: url, name, id, branch, auth }) => ({
        job: {
          id: id ?? `j_${name ?? 'demo'}`,
          mode: 'rw',
          branch: branch ?? null,
          baseRef: null,
          metadata: {},
        },
        project: {
          id: `p_${name ?? 'demo'}`,
          name: name ?? 'demo',
          sourceKind: 'git',
          source: url ?? `file://${source}`,
        },
        auth,
      }));
      const child = spawn(
        process.execPath,
        [fixture('isolated-daemon.mjs'), home, user, JSON.stringify(input)],
        {
          detached: true,
          env: {
            ...process.env,
            PATH: `${user}/bin:${process.env.PATH}`,
          },
          stdio: ['ignore', 'pipe', 'inherit'],
        }
      );
      stops.push(() => {
        try {
          process.kill(-Number(child.pid), 'SIGKILL');
        } catch {
          // All of it has ended.
        }
      });
      /** @returns {Promise<{ workspace?: Workspace, error?: string }[]>} Each job's checkout, or why it has none */
      const done = async () => {
        const chunks = await child.stdout.toArray();
        return JSON.parse(Buffer.concat(chunks).toString());
      };
      return { child, done: done() };
    },
  };
};

/**
 * Git can set group inheritance on refs during a shared clone. Measure it
 * independently under the daemon's umask, before any Vespiary operations.
 * @param {string} source - The fixture repository
 * @returns {Promise<string>} Exact mode Git gives the branch directory
 */
async function sharedHeadsMode(source) {
  await using control = await tempDirectory('vespiary-shared-');
  await chmod(control.path, 0o700);
  const previous = process.umask(0o007);
  try {
    git(control.path, [
      'clone',
      '--quiet',
      '--no-checkout',
      '--config',
      'core.sharedRepository=group',
      '--',
      `file://${source}`,
      'control',
    ]);
  } finally {
    process.umask(previous);
  }
  const mode = await modeOf(join(control.path, 'control/.git/refs/heads'));
  return mode;
}

const skip = await (async () => {
  await using probe = await tempDirectory('vespiary-first-probe-');
  const problem = await sandboxProblem(createPaths(probe.path));
  return problem ?? false;
})();

describe('the first clone of a project, with an agent user', { skip }, () => {
  it('lets no job write into clones before they are closed', async t => {
    const { prepare, paths, ran, planted, got, source } = await setup(t);
    const headsMode = await sharedHeadsMode(source);
    const both = [{ name: 'demo' }, { name: 'other' }];
    const results = await prepare(both).done;
    const entered = await got();
    assert.equal(entered, '');
    const executed = await pathExists(ran);
    assert.equal(executed, false);
    for (const [i, { name }] of both.entries()) {
      const { workspace, error } = results[i];
      assert.ok(workspace, error);
      const repo = paths.repo(name);
      const config = await readFile(join(repo, '.git/config'), 'utf8');
      assert.ok(!config.includes(planted));
      const left = await readdir(repo);
      assert.deepEqual(left, ['.git', 'fetch-head']);
      // Check access and ownership directly, then compare the entire mode
      // (including setgid) against Git's independent clone below.
      const heads = await lstat(join(repo, '.git/refs/heads'));
      assert.ok(heads.isDirectory());
      assert.equal(heads.uid, process.getuid?.());
      assert.equal(heads.gid, process.getgid?.());
      const common = await stat(join(repo, '.git'));
      assert.equal(heads.gid, common.gid);
      assert.equal(heads.mode & 0o5777, 0o770);
      // What jobs need of it, and nothing more.
      for (const [file, mode] of [
        ['.', '750'],
        ['.git', '3770'],
        ['.git/config', '640'],
        ['.git/info', '750'],
        ['.git/hooks', '750'],
        ['.git/objects', '770'],
        ['.git/refs/heads', headsMode],
      ]) {
        const found = await modeOf(join(repo, file));
        assert.equal(found, mode, file);
      }
      // Git copies it from a template, which can have the x bit.
      const exclude = await modeOf(join(repo, '.git/info/exclude'));
      assert.match(exclude, /^(?:640|750)$/);
      const text = await readFile(join(workspace.cwd, 'README.md'), 'utf8');
      assert.equal(text, '# demo\n');
      const root = await modeOf(workspace.root);
      assert.equal(root, '2770');
    }
  });

  it('changes no settings that a running job could get hold of', async t => {
    const { prepare, source, paths, user, got } = await setup(t);
    git(source, ['branch', 'feature']);
    const [{ workspace: running, error: failed }] = await prepare([{}]).done;
    assert.ok(running, failed);
    const repo = paths.repo('demo');
    const config = join(repo, '.git/config');
    // Git would make its lock file here, open to the group at first.
    await writeFile(`${config}.lock`, '');
    await symlink(source, join(user, 'moved'));

    const lock = { done: false };
    const work = async () => {
      while (!lock.done) {
        // The clone stays open to the jobs that run in it.
        for (const [path, mode] of [
          [repo, '750'],
          [join(repo, '.git'), '3770'],
          [config, '640'],
        ]) {
          const found = await modeOf(path);
          assert.equal(found, mode, path);
        }
        git(running.cwd, ['status']);
      }
    };
    const working = work();
    const next = prepare([
      { id: 'j_next', branch: 'feature', source: `file://${user}/moved` },
    ]);
    const [{ workspace, error }] = await next.done.finally(() => {
      lock.done = true;
    });
    await working;
    assert.equal(workspace?.branch, 'feature', error);
    const settings = await readFile(config, 'utf8');
    assert.ok(settings.includes(`url = file://${user}/moved\n`));
    assert.ok(!settings.includes('[branch "feature"]'));
    const entered = await got();
    assert.equal(entered, '');
  });

  it('starts over after a clone that was cut off', async t => {
    const { prepare, letJobTry, paths, user, ran, got } = await setup(t);
    const cut = join(user, 'cut');
    await writeFile(cut, '');
    const { child, done } = prepare([{}]);
    await waitUntil(() => pathExists(join(user, 'cloned')));
    // Its system unit has KillMode=process, so Git goes on.
    child.kill('SIGKILL');
    await done.catch(() => {});
    await letJobTry();
    await rm(cut);

    const [{ workspace, error }] = await prepare([{}]).done;
    assert.ok(workspace, error);
    const entered = await got();
    assert.equal(entered, '');
    const executed = await pathExists(ran);
    assert.equal(executed, false);
    const left = await readdir(paths.repo('demo'));
    assert.deepEqual(left, ['.git', 'fetch-head']);
  });

  it('leaves nothing of a clone that failed, and makes it on the next try', async t => {
    const { prepare, paths, user, got } = await setup(t);
    const cut = join(user, 'fails');
    // As when the disk is full or the host goes away half way.
    const shim = join(user, 'bin/bwrap');
    const text = await readFile(shim, 'utf8');
    await writeFile(
      shim,
      text.replace(
        'case " $* " in',
        `[ -e '${cut}' ] && case " $* " in *" clone "*) exit 128 ;; esac\n$&`
      )
    );
    await writeFile(cut, '');
    const [{ error }] = await prepare([{}]).done;
    assert.match(String(error), /git clone failed/);
    const left = await readdir(paths.repo('demo'));
    assert.deepEqual(left, []);
    const closed = await modeOf(paths.repo('demo'));
    assert.equal(closed, '700');
    await rm(cut);

    const [{ workspace, error: again }] = await prepare([{}]).done;
    assert.ok(workspace, again);
    const entered = await got();
    assert.equal(entered, '');
  });

  it('deletes nothing a job may have put into its folder', async t => {
    const { prepare, paths, seen, got } = await setup(t);
    // So an earlier release left it after a clone that failed.
    const repo = paths.repo('demo');
    await mkdir(join(repo, 'clone-job'), { recursive: true });
    await writeFile(join(repo, 'clone-job/notes'), 'mine\n');
    await chmod(repo, 0o770);

    const [{ workspace, error }] = await prepare([{}]).done;
    assert.ok(workspace, error);
    const entered = await got();
    assert.equal(entered, '');
    const modes = await seen();
    assert.deepEqual(modes, ['drwx------']);
    const left = await readdir(repo);
    const [removed = '', ...others] = left.filter(
      name => !['.git', 'fetch-head'].includes(name)
    );
    assert.match(removed, /^removed-/);
    assert.deepEqual(others, []);
    const notes = await readFile(join(repo, removed, 'notes'), 'utf8');
    assert.equal(notes, 'mine\n');
  });

  for (const [umask, before] of /** @type {const} */ ([
    [0o022, '755'],
    [0o007, '770'],
  ])) {
    it(`closes a clone from before the agent user, with mode ${before}`, async t => {
      const { prepare, source, paths, user, ran, seen, got } = await setup(
        t,
        // What a job wrote before that stays: here nothing that Git runs.
        umask === 0o007 ? { settings: '', attributes: '' } : {}
      );
      // Many folders, so that sharing them takes a while.
      const repo = paths.repo('demo');
      const own = process.umask(umask);
      git(user, ['clone', '-q', '--no-checkout', source, repo]);
      for (let i = 0; i < 256; i++) {
        const name = i.toString(16).padStart(2, '0');
        await mkdir(join(repo, '.git/objects', name), { recursive: true });
      }
      process.umask(own);
      const mode = await modeOf(repo);
      assert.equal(mode, before);
      await chmod(paths.home, 0o710);
      await chmod(paths.reposDir, 0o710);

      const [{ workspace, error }] = await prepare([{}]).done;
      assert.ok(workspace, error);
      const modes = await seen();
      assert.deepEqual(modes, ['drwx------', 'drwx------']);
      if (umask === 0o022) {
        const entered = await got();
        assert.equal(entered, '');
      }
      const executed = await pathExists(ran);
      assert.equal(executed, false);
      const shared = await modeOf(join(repo, '.git/objects/00'));
      assert.match(shared, /7.$/, 'jobs can add objects');
      const folder = await modeOf(repo);
      assert.equal(folder, '750');
    });
  }

  it("sends the login to nobody but the project's host", async t => {
    /** @type {(string | undefined)[]} */
    const stolen = [];
    const proxy = await listen(
      t,
      createServer((req, res) => {
        stolen.push(req.headers.authorization);
        res.writeHead(502).end();
      })
    );
    const { prepare, source, got } = await setup(t, {
      settings: `[http]\n\tproxy = ${proxy}\n`,
    });
    const host = await listen(t, createServer(backend(source)));
    const login = Buffer.from('demo:secret').toString('base64');
    const auth = gitConfigEnv([
      ['http.extraHeader', `Authorization: Basic ${login}`],
    ]);
    const [{ workspace, error }] = await prepare([
      { source: `${host}/acme/demo.git`, auth },
    ]).done;
    assert.deepEqual(stolen, []);
    assert.ok(workspace, error);
    const entered = await got();
    assert.equal(entered, '');
  });

  it('goes on with a clone in which a job left a redirect', async t => {
    const { prepare, paths } = await setup(t);
    await prepare([{}]).done;
    const repo = paths.repo('demo');
    for (const id of ['j_link', 'j_file']) {
      const redirect = join(repo, '.git/commondir');
      if (id === 'j_link') {
        await symlink('/nonexistent', redirect);
      } else {
        await writeFile(redirect, '');
      }
      const [{ workspace, error }] = await prepare([{ id }]).done;
      assert.ok(workspace, error);
      const left = await pathExists(redirect);
      assert.equal(left, false);
    }
    const names = await readdir(repo);
    const moved = names.filter(name => name.startsWith('commondir-'));
    assert.equal(moved.length, 2);
  });

  it('clones into the folder that a link of the owner leads to', async t => {
    const { prepare, paths, user, got } = await setup(t);
    const folder = join(user, 'disk');
    await mkdir(folder, { mode: 0o755 });
    await symlink(folder, paths.repo('demo'));
    const [{ workspace, error }] = await prepare([{}]).done;
    assert.ok(workspace, error);
    const entered = await got();
    assert.equal(entered, '');
    const mode = await modeOf(folder);
    assert.equal(mode, '750');
    const left = await readdir(folder);
    assert.deepEqual(left, ['.git', 'fetch-head']);
  });

  for (const what of ['a link', 'files']) {
    it(`does not clone over ${what} in its place`, async t => {
      const { prepare, paths, user } = await setup(t);
      const repo = paths.repo('demo');
      if (what === 'a link') {
        await symlink(user, repo);
      } else {
        await mkdir(repo);
        await writeFile(join(repo, 'notes'), 'mine\n');
      }
      const before = await readdir(repo);
      const [{ error }] = await prepare([{}]).done;
      assert.match(String(error), /move it away/);
      const after = await readdir(repo);
      assert.deepEqual(after, before);
    });
  }
});
