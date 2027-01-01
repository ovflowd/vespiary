import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it, mock } from 'node:test';

import { VespiaryError } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import * as keyModule from '#git/keys.mjs';
import { serveSigner } from '#security/signer.mjs';
import { LEASE_TTL_MS } from '#services/constants.mjs';
import { ISOLATED_GIT_ENV } from '#test/constants.mjs';
import { socketPath, socketRoot } from '#test/socket.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { ExecutorRuntime, FinalizeInput, SealPlan } from '../types.d.ts' */
/** @import { TestContext } from 'node:test' */
/** @import { Executor, TrackedJob } from '../types.d.ts' */
/** @import { FinalizeResult, WorkspaceContext } from '../workspace-types.d.ts' */
/** @import { Job } from '../../services/models.d.ts' */
/** @import { ExecutorHarness } from '../../__tests__/fixtures/types.d.ts' */

// The executor and the restarted daemon each create their own GPG home.
// Give all three callers the same short parent while keeping real signing.
const tools = keyModule.keyTools({ tmpDir: socketRoot });
mock.module('#git/keys.mjs', {
  namedExports: {
    ...keyModule,
    keyTools: (/** @type {Parameters<typeof keyModule.keyTools>[0]} */ deps) =>
      keyModule.keyTools({ ...deps, tmpDir: socketRoot }),
  },
});
const { signForJob } = await import('#git/signing.mjs');
const { createRuntime } = await import('../runtime.mjs');
const { createExecutorHarness, createSourceRepo, git, waitForState } =
  await import('#test/executor.mjs');

const { finalizeWorkspace } = await import('../finalize.mjs');
const { finish } = await import('../finish.mjs');
const { UNSIGNED } = await import('../git-access/signing.mjs');
const { newTrackedJob } = await import('../job-files.mjs');
const { loadState, stateFile } = await import('../state.mjs');
const { createWorkspaceContext } = await import('../workspace-context.mjs');

const PROFILE = 'Release Bot <bot@example.com>';

/** The agent's own commits, under a name nobody asked for. */
const AGENT = `export GIT_AUTHOR_NAME=Agent GIT_AUTHOR_EMAIL=agent@example.com
export GIT_COMMITTER_NAME=Agent GIT_COMMITTER_EMAIL=agent@example.com
`;

/** From here on it commits under the profile's name, as an agent does. */
const AS_PROFILE =
  'export GIT_COMMITTER_NAME="Release Bot" GIT_COMMITTER_EMAIL=bot@example.com\n';

/**
 * Commits a file as the agent.
 * @param {string} name - New file, also the subject
 * @returns {string} The commit's hash.
 */
const commit = name =>
  `echo ${name} > ${name}.txt; git add ${name}.txt; git commit -qm "agent: ${name}" -m "Body of ${name}"\n`;

/**
 * A project whose profile signs, and jobs whose agent runs a script.
 *
 * @param {TestContext} t - Cleanup scope
 * @param {{kind?:'ssh'|'gpg'|'signer',profile?:string|null,push?:boolean,path?:boolean,script?:string|((source:string)=>string)}} [options]
 * - How the profile signs and its name, whether branches are pushed, whether
 * the project is a folder and what the agent does
 * @returns {Promise<{ h: ExecutorHarness; source: string; host: string; repo: string; executor: Executor; closing: (() => Promise<void>)[]; signed: (repo: string, sha: string) => boolean; enqueue: (extra?: Record<string, unknown>) => Promise<Job>; settled: (id: string) => Promise<Job>; }>} The harness, the folders and the helpers of the test.
 */
const project = async (
  t,
  {
    kind = 'ssh',
    profile = 'Release Bot',
    push = true,
    path = false,
    script = commit('one'),
  } = {}
) => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor({ retryMs: 20 });
  /** @type {(() => Promise<void>)[]} */
  const closing = [() => executor.stop()];
  t.after(async () => {
    for (const close of closing) {
      await close();
    }
    await h.cleanup();
  });
  const { home } = h.paths;
  /** @type {string[]} */
  let config = [];
  /** @type {Record<string,string>} */
  const env = {};
  /** @type {Record<string, unknown>} */
  let secret;
  if (kind === 'gpg') {
    const uid = { name: 'Release Bot', email: 'bot@example.com' };
    const key = await keyModule.generateGpgKey(tools, uid);
    const gnupg = socketPath(home, 'gpg');
    await mkdir(gnupg, { mode: 0o700, recursive: true });
    env.GNUPGHOME = gnupg;
    execFileSync('gpg', ['--batch', '--quiet', '--import'], {
      env: { ...process.env, ...env },
      input: key.publicKey,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    secret = { secret: key.privateKey, publicKey: key.publicKey };
    secret.keyId = key.keyId;
  } else {
    const key = await keyModule.generateSshKey(tools, 'bot@example.com');
    const allowed = join(home, 'allowed');
    await writeFile(allowed, `bot@example.com ${key.publicKey}\n`);
    config = ['-c', `gpg.ssh.allowedSignersFile=${allowed}`];
    secret = { secret: key.privateKey, publicKey: key.publicKey };
    if (kind === 'signer') {
      const keyFile = join(home, 'key');
      await writeFile(keyFile, key.privateKey, { mode: 0o600 });
      await writeFile(`${keyFile}.pub`, key.publicKey);
      const socket = socketPath(home, 'sign.sock');
      const signer = await serveSigner({ socket, keyFile });
      closing.push(() => signer.close());
      secret = { signerSocket: socket, publicKey: key.publicKey };
    }
  }
  if (profile) {
    await h.services.git.createProfile(
      /** @type {any} */ ({
        name: 'bot',
        userName: profile,
        userEmail: 'bot@example.com',
        signing: kind,
        isDefault: true,
        ...secret,
      })
    );
  }
  const file = join(home, 'agent.sh');
  const lines = typeof script === 'function' ? script(source) : script;
  await writeFile(file, `set -e\n${AGENT}${lines}`);
  let host = source;
  if (path) {
    // Nobody fetches in a folder, so only Vespiary knows what it pushed.
    host = `${source}-host`;
    h.track(host);
    git(source, ['clone', '-q', '--bare', source, host]);
    git(source, ['remote', 'add', 'origin', `file://${host}`]);
  }
  const origin = path
    ? { sourceKind: /** @type {const} */ ('path'), source }
    : { sourceKind: /** @type {const} */ ('git'), source: `file://${source}` };
  await h.services.projects.create({
    name: 'demo',
    ...origin,
    pushBranches: push,
    setupCommand: `sh ${file}`,
    providerOverrides: { review: { enabled: false } },
  });
  /**
   * @param {string} repo - Repository with the commit
   * @param {string} sha - Commit
   * @returns {boolean} Whether the profile's key signed it
   */
  const signed = (repo, sha) => {
    try {
      execFileSync('git', [...config, 'verify-commit', sha], {
        cwd: repo,
        env: { ...process.env, ...env },
        stdio: 'ignore',
      });
      return true;
    } catch {
      return false;
    }
  };
  /**
   * @param {Record<string, unknown>} [extra] - More of the job
   * @returns {Promise<Job>} The queued job.
   */
  const enqueue = extra =>
    h.services.queue.enqueue(
      /** @type {any} */ ({
        project: 'demo',
        title: 'Leftovers',
        prompt: 'Go.',
        provider: 'claude',
        maxAttempts: 1,
        ...extra,
      }),
      { by: 'test' }
    );
  /**
   * @param {string} id - Job
   * @returns {Promise<Job>} The job once it ended.
   */
  const settled = async id => {
    const done = await waitForState(h.services, id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    return done;
  };
  const repo = h.paths.repo('demo');
  return {
    h,
    source,
    host,
    repo,
    executor,
    closing,
    signed,
    enqueue,
    settled,
  };
};

/**
 * @param {string} repo - Repository
 * @param {string} range - Commits
 * @param {string} [format] - One line per commit, oldest first
 * @returns {string[]} The formatted log lines.
 */
const log = (repo, range, format = '%H') =>
  git(repo, ['log', '--topo-order', '--reverse', `--format=${format}`, range])
    .split('\n')
    .filter(Boolean);

describe('final commits', () => {
  /** What the agent leaves, and the commits that its branch ends with. */
  const histories = /** @type {const} */ ({
    'one commit': [commit('one'), ['agent: one']],
    'several commits and uncommitted work': [
      `${commit('one')}${commit('two')}echo rest > rest.txt`,
      ['agent: one', 'agent: two', 'Leftovers'],
    ],
    'nothing to commit': ['true', []],
  });
  for (const [name, [script, subjects]] of Object.entries(histories)) {
    it(`signs all of a job's commits and keeps files, message and author: ${name}`, async t => {
      const { h, source, repo, executor, signed, enqueue, settled } =
        await project(t, { script });
      const { id } = await enqueue();
      await executor.start();
      const { metadata } = await settled(id);
      const branch = `vespiary/${id}`;
      assert.equal(metadata.gitError, null);
      assert.equal(metadata.commits, subjects.length);
      assert.equal(git(repo, ['rev-parse', branch]), metadata.commit);
      if (!subjects.length) {
        assert.equal(metadata.commit, git(source, ['rev-parse', 'main']));
        return;
      }
      assert.equal(git(source, ['rev-parse', branch]), metadata.commit);
      const range = `main..${branch}`;
      assert.deepEqual(log(source, range, '%s'), subjects);
      for (const sha of log(source, range)) {
        assert.ok(signed(source, sha), sha);
      }
      assert.deepEqual(
        new Set(log(source, range, '%cn <%ce>')),
        new Set([PROFILE])
      );
      assert.equal(
        git(source, [
          'log',
          '-1',
          '--format=%an|%b',
          `${branch}~${subjects.length - 1}`,
        ]),
        'Agent|Body of one'
      );
      const files = git(source, ['ls-tree', '--name-only', branch]).split('\n');
      assert.equal(files.includes('rest.txt'), subjects.length === 3);
      const worktree = h.paths.worktree('demo', id);
      assert.equal(git(worktree, ['status', '--porcelain']), '');
      assert.equal(git(worktree, ['rev-parse', 'HEAD']), metadata.commit);
    });
  }

  it('leaves the commits of a newer main as they are when the agent merged it', async t => {
    const { source, executor, signed, enqueue, settled } = await project(t, {
      script: repo =>
        `${commit('one')}(cd ${repo}; echo new > new.txt; git add new.txt; git commit -qm "from main")
git fetch -q origin; git merge -q --no-edit origin/main; ${commit('two')}`,
    });
    const { id } = await enqueue();
    await executor.start();
    const { metadata } = await settled(id);
    const main = git(source, ['rev-parse', 'main']);
    const own = log(source, `main..${metadata.commit}`);
    assert.equal(own.length, 3);
    for (const sha of own) {
      assert.ok(signed(source, sha), sha);
    }
    const parents = git(source, ['log', '-1', '--format=%P', own[1]]);
    assert.equal(parents, `${own[0]} ${main}`);
  });

  it('leaves what others committed as it is when the agent merged it in a folder', async t => {
    const { source, executor, signed, enqueue, settled } = await project(t, {
      kind: 'gpg',
      path: true,
      script: repo => `test -f ${repo}/.git/again || {
  touch ${repo}/.git/again; ${commit('earlier')}exit 0
}
${AS_PROFILE}${commit('one')}git branch known
(cd ${repo}; echo new > new.txt; git add new.txt; GIT_COMMITTER_NAME=Somebody git commit -qm "from main")
git merge -q --no-edit feature-x; git merge -q --no-edit main
git merge -q --no-edit $(git for-each-ref --format='%(refname)' refs/heads/vespiary | grep -v $VESPIARY_JOB_ID)`,
    });
    git(source, ['checkout', '-q', '-b', 'feature-x']);
    git(source, ['commit', '-q', '--allow-empty', '-m', 'by Alice']);
    const alice = git(source, ['rev-parse', 'HEAD']);
    git(source, ['checkout', '-q', 'main']);
    const earlier = await enqueue();
    await executor.start();
    const { metadata: before } = await settled(earlier.id);
    assert.ok(signed(source, before.commit));
    const { id } = await enqueue();
    const { metadata } = await settled(id);
    const main = git(source, ['rev-parse', 'main']);
    const all = log(source, metadata.commit);
    const others = [alice, before.commit, main];
    assert.deepEqual(
      others.filter(sha => !all.includes(sha)),
      []
    );
    const not = others.map(sha => `^${sha}`);
    const own = git(source, ['rev-list', metadata.commit, ...not]).split('\n');
    assert.equal(own.length, 4);
    for (const sha of own) {
      assert.ok(signed(source, sha), sha);
    }
  });

  for (const path of [false, true]) {
    it(`signs the drafts and the merge after a mid-job update of the base, and leaves the target's commits as they are${path ? ' in a folder' : ''}`, async t => {
      // The target gains commits while the job runs, which the job has not
      // merged when it ends.
      const { source, executor, signed, enqueue, settled } = await project(t, {
        path,
        script: repo => `test -f ${repo}/.git/moved || {
  touch ${repo}/.git/moved; ${commit('one')}(cd ${repo}
    for name in first second; do
      echo $name > $name.txt; git add $name.txt
      GIT_COMMITTER_NAME=Somebody git commit -qm "from main: $name"
    done)
}`,
      });
      const { id } = await enqueue();
      await executor.start();
      const { metadata } = await settled(id);
      const main = git(source, ['rev-parse', 'main']);
      const own = log(source, `main..${metadata.commit}`);
      assert.equal(own.length, 2);
      for (const sha of own) {
        assert.ok(signed(source, sha), sha);
      }
      assert.deepEqual(
        new Set(log(source, `main..${metadata.commit}`, '%cn <%ce>')),
        new Set([PROFILE])
      );
      assert.equal(
        git(source, ['log', '-1', '--format=%P', metadata.commit]),
        `${own[0]} ${main}`
      );
      const upstream = log(source, main, '%s|%cn|%H').slice(-2);
      assert.deepEqual(
        upstream.map(line => line.split('|').slice(0, 2).join('|')),
        ['from main: first|Somebody', 'from main: second|Somebody']
      );
      for (const line of upstream) {
        const sha = line.split('|')[2];
        assert.ok(!signed(source, sha), sha);
      }
    });
  }

  it('signs a commit under a name in the clone when the host is away at the end', async t => {
    const { h, source, repo, executor, signed, enqueue, settled } =
      await project(t, {
        script: origin => `${AS_PROFILE}${commit('one')}
git update-ref refs/remotes/origin/known HEAD
mv ${origin} ${origin}-away`,
      });
    h.track(`${source}-away`);
    const { id } = await enqueue();
    await executor.start();
    const { metadata } = await settled(id);
    assert.equal(metadata.pushed, false);
    assert.ok(signed(repo, metadata.commit));
  });

  it("keeps names and messages in any language, and ignores the user's own signing", async t => {
    const { h, source, executor, signed, enqueue, settled } = await project(t, {
      profile: 'Jörg Müller',
      script: `export GIT_AUTHOR_NAME="Zoë Åström"
echo one > one.txt; git add one.txt; git commit -qm "Grüße 你好"
echo rest > rest.txt`,
    });
    await writeFile(
      join(h.paths.home, '.gitconfig'),
      '[commit]\ngpgsign = true\n[gpg]\nprogram = /bin/false\n'
    );
    const { id } = await enqueue({ title: 'Übrig' });
    await executor.start();
    const { metadata } = await settled(id);
    const range = `main..${metadata.commit}`;
    assert.deepEqual(log(source, range, '%an|%cn|%s'), [
      'Zoë Åström|Jörg Müller|Grüße 你好',
      'Jörg Müller|Jörg Müller|Übrig',
    ]);
    for (const sha of log(source, range)) {
      assert.ok(signed(source, sha), sha);
    }
  });

  it('corrects the co-author line of a commit the agent made, before it signs it', async t => {
    const person = 'Co-Authored-By: Ada <ada@example.org>';
    const own = `echo own > own.txt; git add own.txt
git commit -qm "agent: own" -m "Body" -m "Co-Authored-By: Claude <noreply@anthropic.com>
${person}"
`;
    const { h, source, executor, signed, enqueue, settled } = await project(t, {
      script: `${own}${commit('two')}echo rest > rest.txt`,
    });
    await h.services.projects.update('demo', {
      providerOverrides: {
        review: { enabled: false },
        commitTrailers: { 'Assisted-by': '{provider}' },
      },
    });
    const { id } = await enqueue();
    await executor.start();
    const { metadata } = await settled(id);
    const range = log(source, `main..${metadata.commit}`);
    const messages = range.map(sha =>
      git(source, ['log', '-1', '--format=%B', sha]).trim()
    );
    const line = 'Assisted-by: claude';
    assert.deepEqual(messages, [
      `agent: own\n\nBody\n\n${person}\n${line}`,
      `agent: two\n\nBody of two\n\n${line}`,
      `Leftovers\n\nVespiary-Job: ${id}\n${line}`,
    ]);
    for (const sha of range) {
      assert.ok(signed(source, sha), sha);
    }
  });

  it('leaves the commits of a job without a profile and signing as they are', async t => {
    const { source, executor, enqueue, settled } = await project(t, {
      profile: null,
      script: `${commit('one')}echo rest > rest.txt`,
    });
    const { id } = await enqueue();
    await executor.start();
    const { metadata } = await settled(id);
    const names = log(source, `main..${metadata.commit}`, '%cn');
    assert.deepEqual(names, ['Agent', 'Vespiary Test']);
    assert.equal(
      metadata.finalCommits.commit,
      git(source, ['rev-parse', 'main'])
    );
  });

  for (const path of [false, true]) {
    it(`signs the drafts of failed jobs that another one continues${path ? ' in a folder' : ''}`, async t => {
      const { h, source, executor, signed, enqueue, settled } = await project(
        t,
        {
          path,
          script: repo => `for name in first second; do
  test -f ${repo}/.git/$name || { touch ${repo}/.git/$name; ${commit('$name')}git branch backup-$name; exit 1; }
done
${commit('third')}`,
        }
      );
      const first = await enqueue();
      await executor.start();
      await waitForState(h.services, first.id, ['failed', 'parked']);
      const second = await enqueue({ parentId: first.id });
      await waitForState(h.services, second.id, ['failed', 'parked']);
      const { id } = await enqueue({ parentId: second.id });
      const { metadata } = await settled(id);
      const range = `main..${metadata.commit}`;
      assert.deepEqual(log(source, range, '%s|%cn <%ce>'), [
        `agent: first|${PROFILE}`,
        `agent: second|${PROFILE}`,
        `agent: third|${PROFILE}`,
      ]);
      for (const sha of log(source, range)) {
        assert.ok(signed(source, sha), sha);
      }
    });
  }

  /** What an agent does with branches in somebody's folder. */
  const branches = {
    'a branch of its own': `git checkout -q -b fix/thing
${commit('one')}${commit('two')}`,
    'a branch that keeps an earlier state': `${commit('one')}git branch backup
${commit('two')}`,
    "somebody else's branch": `git checkout -q feature-x
${commit('one')}${commit('two')}`,
  };
  for (const [name, script] of Object.entries(branches)) {
    it(`signs what the agent commits in a folder on ${name}`, async t => {
      const { source, executor, signed, enqueue, settled } = await project(t, {
        path: true,
        script,
      });
      git(source, ['checkout', '-q', '-b', 'feature-x']);
      git(source, ['commit', '-q', '--allow-empty', '-m', 'by Alice']);
      const alice = git(source, ['rev-parse', 'HEAD']);
      git(source, ['checkout', '-q', 'main']);
      const { id } = await enqueue();
      await executor.start();
      const { metadata } = await settled(id);
      const own = log(source, `main..${metadata.commit}`).filter(
        sha => sha !== alice
      );
      assert.equal(own.length, 2);
      for (const sha of own) {
        assert.ok(signed(source, sha), sha);
      }
    });
  }

  it('notes the final commits again when the store fails for a moment', async t => {
    const { h, source, executor, signed, enqueue, settled } = await project(t);
    const { queue } = h.services;
    const { recordFinalCommit } = queue;
    let calls = 0;
    queue.recordFinalCommit = async (...args) => {
      calls += 1;
      // The first call notes where the job starts.
      if (calls === 2 || calls === 3) {
        throw new VespiaryError('E_INTERNAL', 'database is locked');
      }
      await recordFinalCommit(...args);
    };
    const { id } = await enqueue();
    await executor.start();
    const { attempts, metadata } = await settled(id);
    assert.equal(attempts, 0);
    assert.equal(calls, 4);
    assert.equal(metadata.finalCommits.commit, metadata.commit);
    assert.ok(signed(source, metadata.commit));
  });

  it('signs again when the store fails for a moment', async t => {
    const { h, source, executor, signed, enqueue, settled } = await project(t, {
      script: `${commit('one')}${commit('two')}`,
    });
    const { audit, secrets } = h.services;
    const { record } = audit;
    const { resolve } = secrets;
    const locked = new VespiaryError('E_INTERNAL', 'database is locked');
    let [audits, keys] = [0, 0];
    audit.record = async entry => {
      if (entry.action === 'git.sign') {
        audits += 1;
        if (audits === 1) {
          throw locked;
        }
      }
      return record(entry);
    };
    secrets.resolve = async ref => {
      keys += 1;
      // Between the two commits.
      if (keys === 3) {
        throw locked;
      }
      return resolve(ref);
    };
    const { id } = await enqueue();
    await executor.start();
    const { attempts, metadata } = await settled(id);
    assert.equal(attempts, 0);
    assert.deepEqual([audits, keys], [3, 4]);
    for (const sha of log(source, `main..${metadata.commit}`)) {
      assert.ok(signed(source, sha), sha);
    }
  });

  it('runs a job again whose lease was not renewed while it signed', async t => {
    const { h, source, executor, signed, enqueue, settled } = await project(t, {
      script: `test $(git rev-list --count HEAD) -gt 1 || {
  ${commit('one')}${commit('two')}}`,
    });
    const { audit, queue } = h.services;
    const { record } = audit;
    const { heartbeat } = queue;
    let signatures = 0;
    audit.record = async entry => {
      if (entry.action === 'git.sign') {
        signatures += 1;
        if (signatures === 1) {
          queue.heartbeat = async () => {
            throw new VespiaryError('E_INTERNAL', 'database is locked');
          };
          h.clock.advance(LEASE_TTL_MS - 2000);
          await waitUntil(async () => {
            const { jobs } = await executor.status();
            return jobs[0].stopping === 'lost';
          });
          queue.heartbeat = heartbeat;
        }
      }
      return record(entry);
    };
    const { id } = await enqueue({ maxAttempts: 2 });
    await executor.start();
    const { attempts, metadata } = await settled(id);
    assert.equal(attempts, 1);
    assert.equal(signatures, 3);
    for (const sha of log(source, `main..${metadata.commit}`)) {
      assert.ok(signed(source, sha), sha);
    }
  });

  it('makes no more signatures for a job that was cancelled', async t => {
    const { h, executor, enqueue } = await project(t, {
      script: `${commit('one')}${commit('two')}${commit('three')}`,
    });
    const { audit, queue } = h.services;
    const { record } = audit;
    let signatures = 0;
    audit.record = async entry => {
      const kept = await record(entry);
      if (entry.action === 'git.sign') {
        signatures += 1;
        await queue.cancel(String(entry.actor).slice('job:'.length), {
          by: 'test',
        });
      }
      return kept;
    };
    const { id } = await enqueue();
    await executor.start();
    await waitUntil(async () => {
      const left = await pathExists(stateFile(h.paths, id));
      return signatures > 0 && !left;
    });
    assert.equal(signatures, 1);
  });

  for (const kind of /** @type {const} */ (['gpg', 'signer'])) {
    it(`signs with a ${kind} profile`, async t => {
      const { source, executor, signed, enqueue, settled } = await project(t, {
        kind,
        script: `${commit('one')}echo rest > rest.txt`,
      });
      const { id } = await enqueue();
      await executor.start();
      const { metadata } = await settled(id);
      const commits = log(source, `main..${metadata.commit}`);
      assert.equal(commits.length, 2);
      for (const sha of commits) {
        assert.ok(signed(source, sha), sha);
      }
    });
  }

  it('keeps the final commits on the local branch of a project without a push', async t => {
    const { source, repo, executor, signed, enqueue, settled } = await project(
      t,
      { push: false }
    );
    const { id } = await enqueue();
    await executor.start();
    const { metadata } = await settled(id);
    assert.equal(metadata.pushed, false);
    assert.equal(git(repo, ['rev-parse', `vespiary/${id}`]), metadata.commit);
    assert.ok(signed(repo, metadata.commit));
    assert.equal(git(source, ['branch', '--list', 'vespiary/*']), '');
  });

  it('gives the agent neither a signing program nor a signature', async t => {
    const { h, executor, enqueue, settled } = await project(t);
    const pause = join(h.paths.home, 'pause');
    const pid = join(h.paths.home, 'pid');
    await writeFile(pause, '');
    // The agent commits by itself, and no API answers it here.
    await h.agentEnv({
      FAKE_AGENT_PAUSE_FILE: pause,
      FAKE_AGENT_PIDFILE: pid,
      FAKE_AGENT_COMMIT: 'own',
    });
    const { id } = await enqueue();
    await executor.start();
    const worktree = h.paths.worktree('demo', id);
    await waitUntil(async () => {
      const job = await h.services.jobs.get(id);
      return (
        job.state === 'failed' ||
        (job.state === 'running' && log(worktree, '-2', '%s').includes('own'))
      );
    });
    assert.doesNotMatch(
      git(worktree, ['cat-file', 'commit', 'HEAD']),
      /^gpgsig/m
    );
    await assert.rejects(
      signForJob(
        { services: h.services },
        { jobId: id, format: 'ssh', data: Buffer.from('tree 0\n') }
      ),
      { code: 'E_FORBIDDEN' }
    );
    await rm(pause);
    await settled(id);
  });

  it('ignores names that the agent gave its own commits beforehand', async t => {
    const { source, executor, signed, enqueue, settled } = await project(t, {
      script: `${commit('one')}
own=$(git rev-parse HEAD)
git update-ref refs/remotes/origin/known $own
git symbolic-ref refs/remotes/origin/HEAD refs/heads/vespiary/$VESPIARY_JOB_ID
git symbolic-ref refs/remotes/origin/alias refs/heads/vespiary/$VESPIARY_JOB_ID
git update-ref refs/heads/main $own
git update-ref refs/vespiary/unpushed/$VESPIARY_JOB_ID/$own $own
${commit('two')}
git replace HEAD $(git commit-tree HEAD^{tree} -p origin/main -m hidden)`,
    });
    const { id } = await enqueue({ baseRef: 'main' });
    await executor.start();
    const { metadata } = await settled(id);
    const commits = log(source, `main..${metadata.commit}`);
    assert.equal(commits.length, 2);
    for (const sha of commits) {
      assert.ok(signed(source, sha), sha);
    }
  });

  it("leaves a person's own commits alone on a retry in their branch", async t => {
    const { source, executor, signed, enqueue, settled } = await project(t, {
      push: false,
      path: true,
      script: home => `test -f ${home}/.git/again && exit 0
${commit('one')}touch ${home}/.git/again; exit 1`,
    });
    git(source, ['checkout', '-q', '-b', 'feature']);
    git(source, ['commit', '-q', '--allow-empty', '-m', 'by hand']);
    const hand = git(source, ['rev-parse', 'HEAD']);
    git(source, ['checkout', '-q', 'main']);
    const { id } = await enqueue({ branch: 'feature', maxAttempts: 2 });
    await executor.start();
    const { attempts, metadata } = await settled(id);
    assert.equal(attempts, 1);
    const commits = log(source, `${hand}..feature`);
    assert.deepEqual(commits, [metadata.commit]);
    assert.ok(signed(source, metadata.commit));
  });

  it('adds a fix on top of the reviewed commit without changing that one', async t => {
    const { source, executor, signed, enqueue, settled } = await project(t, {
      script: 'date +%N > work.txt; git add .; git commit -qm work',
    });
    const first = await enqueue();
    await executor.start();
    const { metadata } = await settled(first.id);
    const fix = await enqueue({
      parentId: first.id,
      metadata: {
        fixOf: first.id,
        fixBranch: `vespiary/${first.id}`,
        fixCommit: metadata.commit,
      },
    });
    const done = await settled(fix.id);
    const commits = log(source, `main..${done.metadata.commit}`);
    assert.equal(commits.length, 2);
    assert.equal(commits[0], metadata.commit);
    assert.ok(signed(source, commits[1]));
  });

  for (const mergeMethod of ['squash', 'rebase', 'keep']) {
    it(`signs what the merge queue integrates by ${mergeMethod}`, async t => {
      const { h, source, executor, signed, enqueue, settled } =
        await project(t);
      const base = git(source, ['rev-parse', 'main']);
      const work = await enqueue();
      await executor.start();
      const { metadata } = await settled(work.id);
      await writeFile(join(source, 'target.txt'), 'target\n');
      git(source, ['add', '.']);
      git(source, ['commit', '-qm', 'target']);
      const target = git(source, ['rev-parse', 'main']);
      // The queue knows the reviewed commit, also once its branch is gone.
      git(source, ['branch', '-q', '-D', `vespiary/${work.id}`]);
      // Under another name, the reviewed commit would be another one.
      const [profile] = await h.services.git.listProfiles();
      await h.services.git.updateProfile(profile.id, { userName: 'Landing' });
      const { id } = await h.services.queue.enqueue(
        /** @type {any} */ ({
          project: 'demo',
          parentId: work.id,
          title: 'Integrate',
          prompt: 'x',
          provider: 'claude',
          maxAttempts: 1,
          baseRef: target,
          metadata: {
            deterministic: true,
            replayChange: true,
            targetBranch: 'main',
            regenerate: [],
            mergeMethod,
            mergeHead: metadata.commit,
            reviewedBase: base,
            mergeMessage: 'work',
          },
        }),
        { by: 'merge-queue' }
      );
      const done = await settled(id);
      assert.equal(done.resultSummary, 'INTEGRATED', done.pushError ?? '');
      const { commit: head } = done.metadata;
      assert.ok(signed(source, head));
      assert.equal(git(source, ['log', '-1', '--format=%cn', head]), 'Landing');
      assert.equal(git(source, ['rev-parse', `vespiary/${id}`]), head);
      const parents = git(source, ['log', '-1', '--format=%P', head]);
      assert.equal(
        parents,
        mergeMethod === 'keep' ? `${target} ${metadata.commit}` : target
      );
    });
  }
});

/**
 * A checkout with a merge of main that is still to be committed.
 *
 * @param {TestContext} t - Cleanup scope
 * @param {boolean} [conflict] - Whether the agent had to resolve one
 * @returns {Promise<{ root: string; branch: string; draft: string; baseCommit: string; context: WorkspaceContext; finalize: (plan: Partial<SealPlan>) => Promise<FinalizeResult>; }>} The checkout, its branch, draft and base commit.
 */
const merging = async (t, conflict = false) => {
  const root = await createSourceRepo();
  t.after(() => rm(root, { recursive: true, force: true }));
  const branch = 'vespiary/j_x';
  git(root, ['checkout', '-q', '-b', branch]);
  await writeFile(join(root, conflict ? 'new.txt' : 'own.txt'), 'agent\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-q', '-m', 'agent']);
  const draft = git(root, ['rev-parse', 'HEAD']);
  git(root, ['checkout', '-q', 'main']);
  await writeFile(join(root, 'new.txt'), 'new\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-q', '-m', 'from main']);
  const baseCommit = git(root, ['rev-parse', 'HEAD']);
  git(root, ['checkout', '-q', branch]);
  const merge = () =>
    git(root, ['merge', '-q', '--no-commit', '--no-ff', 'main']);
  if (conflict) {
    assert.throws(merge);
    await writeFile(join(root, 'new.txt'), 'both\n');
    git(root, ['add', 'new.txt']);
  } else {
    merge();
  }
  const context = createWorkspaceContext(
    /** @type {any} */ ({
      env: { ...process.env, ...ISOLATED_GIT_ENV, HOME: root },
    })
  );
  /**
   * @param {Partial<SealPlan>} plan - What fails
   * @returns {Promise<FinalizeResult>} The result of finalizing.
   */
  const finalize = plan =>
    finalizeWorkspace(
      context,
      /** @type {any} */ ({
        workspace: {
          root,
          repoDir: root,
          gitDir: join(root, '.git'),
          isGit: true,
          remote: true,
          branch,
          baseCommit,
        },
        job: { id: 'j_x', title: 'Work', metadata: {} },
        push: false,
        pin: true,
        gitUser: { name: 'Bot', email: null },
        signing: UNSIGNED,
        seal: {
          sign: async () => 'signature',
          fetched: true,
          check() {},
          record: async () => {},
          ...plan,
        },
      })
    );
  return { root, branch, draft, baseCommit, context, finalize };
};

/**
 * Fails like a signer or a store that does not answer.
 *
 * @returns {Promise<never>} A promise that always rejects.
 */
const away = () => Promise.reject(new Error('away'));

describe('final commits of a checkout', () => {
  for (const [name, plan, conflict] of /** @type {const} */ ([
    ['the signature', { sign: away }, false],
    ['the signature', { sign: away }, true],
    ['noting them', { record: away }, false],
  ])) {
    it(`takes back the commit of leftover work when ${name} fails, with its merge${conflict ? ' and the conflict that the agent resolved' : ''}`, async t => {
      const { root, branch, draft, baseCommit, finalize } = await merging(
        t,
        conflict
      );
      const failed = await finalize(plan);
      assert.equal(failed.commit, null);
      assert.match(failed.error ?? '', /away/);
      assert.equal(git(root, ['rev-parse', branch]), draft);
      assert.equal(git(root, ['rev-parse', 'MERGE_HEAD']), baseCommit);
      assert.equal(
        git(root, ['log', '-1', '--format=%P', String(failed.kept)]),
        `${draft} ${baseCommit}`
      );
      const { commit: head } = await finalize({});
      const [first, second] = git(root, [
        'log',
        '-1',
        '--format=%P',
        String(head),
      ]).split(' ');
      assert.equal(second, baseCommit);
      assert.equal(git(root, ['log', '-1', '--format=%s', first]), 'agent');
      assert.notEqual(first, draft);
    });
  }

  it('takes the word of the host for its branches, not a name in the clone that a job can write', async t => {
    const { root, draft, baseCommit, context, finalize } = await merging(t);
    // Another job of the project names the draft as a branch of the host.
    git(root, ['update-ref', 'refs/remotes/origin/reviewed', draft]);
    context.tips.set(
      root,
      new Map([
        ['refs/remotes/origin/main', baseCommit],
        ['refs/remotes/origin/gone', 'f'.repeat(40)],
        ['refs/remotes/origin/HEAD', ''],
      ])
    );
    const { commit: head, error } = await finalize({});
    assert.equal(error, null);
    const [first, second] = git(root, [
      'log',
      '-1',
      '--format=%P',
      String(head),
    ]).split(' ');
    assert.equal(second, baseCommit, 'the commit of the host stays');
    assert.notEqual(first, draft, 'the draft got its final commit');
    assert.equal(git(root, ['log', '-1', '--format=%cn', first]), 'Bot');
    assert.equal(git(root, ['log', '-1', '--format=%s', first]), 'agent');
  });

  it('returns the commit it noted, also when the branch moves meanwhile', async t => {
    const { root, branch, draft, finalize } = await merging(t);
    let noted;
    const { commit: head } = await finalize({
      record: async final => {
        noted = final;
        git(root, ['update-ref', `refs/heads/${branch}`, draft]);
      },
    });
    assert.equal(head, noted);
    assert.equal(
      git(root, ['log', '-1', '--format=%ce', String(head)]),
      'vespiary@localhost'
    );
  });

  it('moves a branch that the agent left on one of its drafts', async t => {
    const { root, branch, draft, finalize } = await merging(t);
    git(root, ['commit', '-q', '-m', 'merge']);
    git(root, ['checkout', '-q', '--detach']);
    git(root, ['branch', '-q', '-f', branch, draft]);
    const { commit: head } = await finalize({});
    assert.equal(git(root, ['rev-parse', 'HEAD']), head);
    assert.equal(
      git(root, ['rev-parse', branch]),
      git(root, ['rev-parse', `${head}^1`])
    );
  });
});

/**
 * @param {ExecutorRuntime} runtime - The daemon that dies
 * @param {'before'|'during'|'after'} moment - Where it stops for good: before
 * the push, once the host has it, or once the push is over
 * @returns {Promise<boolean>} Resolves when it is there
 */
const dieAt = (runtime, moment) => {
  /** @type {PromiseWithResolvers<boolean>} */
  const { promise, resolve } = Promise.withResolvers();
  /** Never comes back, like a process that was killed. */
  const gone = () => {
    resolve(true);
    return new Promise(() => {});
  };
  if (moment === 'after') {
    runtime.queue = { ...runtime.queue, complete: /** @type {any} */ (gone) };
    return promise;
  }
  const { finalize } = runtime.workspaces;
  runtime.workspaces.finalize = (/** @type {FinalizeInput} */ input) =>
    finalize({
      ...input,
      // It hears about the branch before the push and right after it.
      observe: async (_branch, tip) => {
        if (moment === 'before' || tip) {
          await gone();
        }
      },
    });
  return promise;
};

describe('final commits after a crash', () => {
  for (const [moment, path, late] of /** @type {const} */ ([
    ['before', false, false],
    ['during', false, false],
    ['during', true, false],
    ['after', false, false],
    ['after', false, true],
    ['after', true, true],
  ])) {
    it(`ends with one set of commits when the daemon dies ${moment} the push${path ? ' of a folder' : ''}${late ? ', and comes back once its lease is over' : ''}`, async t => {
      // A second OpenPGP signature of the same commit is another commit.
      const { h, source, host, executor, closing, signed, enqueue, settled } =
        await project(t, {
          kind: 'gpg',
          path,
          script: `${commit('one')}echo rest > rest.txt`,
        });
      /** @type {string[]} */
      const pushed = [];
      const pause = join(h.paths.home, 'pause');
      const pid = join(h.paths.home, 'pid');
      await writeFile(pause, '');
      await h.agentEnv({
        FAKE_AGENT_PAUSE_FILE: pause,
        FAKE_AGENT_PIDFILE: pid,
      });
      const { id } = await enqueue({ maxAttempts: 2 });
      await executor.start();
      await waitForState(h.services, id, ['running', 'failed']);
      await executor.stop();
      await rm(pause);
      await waitUntil(() => pathExists(h.paths.job(id).status));
      /**
       * The daemon as it starts again, with the job as it left it.
       *
       * @returns {Promise<{ runtime: ExecutorRuntime; item: TrackedJob; }>} The new runtime and its tracked job.
       */
      const restart = async () => {
        const runtime = createRuntime(
          h.ctx,
          { env: { ...process.env, HOME: h.paths.home } },
          { release() {} }
        );
        runtime.flags.running = true;
        const [job] = await h.services.queue.leasedBy(h.nodeId);
        const state = await loadState(h.paths, id);
        assert.ok(state);
        state.job = { ...state.job, ...job };
        return { runtime, item: newTrackedJob(h.clock, job, state) };
      };
      const first = await restart();
      const dead = dieAt(first.runtime, moment);
      const survived = finish(first.runtime, first.item);
      const died = await Promise.race([dead, survived]);
      assert.ok(died);
      const branches = () =>
        git(host, [
          'for-each-ref',
          '--format=%(objectname)',
          'refs/heads/vespiary',
        ]);
      pushed.push(branches());
      assert.equal(pushed[0] !== '', moment !== 'before');
      if (late) {
        h.clock.advance(10 * 60_000);
        await h.services.queue.reclaimExpired();
        const next = h.executor();
        closing.push(() => next.stop());
        await next.start();
      } else {
        const second = await restart();
        await finish(second.runtime, second.item);
      }
      const done = await settled(id);
      assert.equal(done.pushError, null);
      assert.equal(branches(), done.metadata.commit);
      if (moment !== 'before') {
        assert.equal(done.metadata.commit, pushed[0]);
      }
      const commits = log(source, `main..${done.metadata.commit}`);
      assert.equal(commits.length, 2);
      for (const sha of commits) {
        assert.ok(signed(source, sha), sha);
      }
    });
  }
});
