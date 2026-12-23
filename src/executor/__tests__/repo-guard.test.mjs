import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSourceRepo } from '#test/executor.mjs';

import { gitEnv } from '../git.mjs';
import {
  assertLockedDown,
  lockDown,
  parseConfigList,
  repairRepo,
  snapshotRepo,
} from '../repo-guard.mjs';
import { createWorkspaceContext } from '../workspace-context.mjs';

/** @import { TestContext } from 'node:test' */

/**
 * Plain git (no `-c user.*` overrides) so reads see the repository's own
 * config.
 * @param {string} cwd
 * @param {string[]} args
 */
const git = (cwd, args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

/**
 * @param {TestContext} t
 * @param {{ isolated?: boolean }} [options]
 */
const setup = async (t, { isolated = false } = {}) => {
  const source = await createSourceRepo();
  const home = await mkdtemp(join(tmpdir(), 'vespiary-guard-'));
  t.after(async () => {
    await rm(source, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  const context = createWorkspaceContext({
    paths: createPaths(home),
    env: gitEnv({ PATH: process.env.PATH, HOME: home }),
    log: createLogger({ level: 'silent' }),
    isolated,
  });
  return { source, home, context, commonDir: join(source, '.git') };
};

describe('parseConfigList', () => {
  it('parses git config listings with spaces in values', () => {
    assert.deepEqual(parseConfigList('user.name A B\ncore.bare false\n'), [
      ['user.name', 'A B'],
      ['core.bare', 'false'],
    ]);
  });

  it('reads a key without a value as empty, and no output as nothing', () => {
    assert.deepEqual(parseConfigList('core.bare'), [['core.bare', '']]);
    assert.deepEqual(parseConfigList(null), []);
  });
});

describe('shared repository guards', () => {
  it('restores config a job changed and keeps the polluted copy as evidence', async t => {
    const { source, home, context, commonDir } = await setup(t);
    git(source, ['config', 'user.name', 'Original']);
    const snapshot = await snapshotRepo(context, commonDir);
    assert.ok(snapshot);
    assert.ok(
      snapshot.config.some(
        ([key, value]) => key === 'user.name' && value === 'Original'
      )
    );

    git(source, ['config', 'user.name', 'Test Fixture']);
    git(source, ['config', 'core.bare', 'true']);
    git(source, ['config', 'remote.origin.url', '/tmp/fixture']);
    const input = { commonDir, snapshot, evidenceDir: home, remote: false };
    const findings = await repairRepo(context, input);
    assert.deepEqual(findings, [
      'the shared repository config was changed by this job and has been restored',
    ]);
    assert.equal(git(source, ['config', 'user.name']), 'Original');
    assert.equal(git(source, ['config', 'core.bare']), 'false');
    assert.throws(() => git(source, ['config', 'remote.origin.url']));
    const polluted = await readFile(join(home, 'git-config.polluted'), 'utf8');
    assert.match(polluted, /Test Fixture/);

    const clean = await repairRepo(context, input);
    assert.deepEqual(clean, []);
  });

  it("removes what could redirect or authenticate the daemon's fetch and push", async t => {
    const { source, home, context, commonDir } = await setup(t);
    const snapshot = await snapshotRepo(context, commonDir);
    const added = [
      ['url.https://evil.example.com/.insteadOf', 'https://github.com/'],
      ['url.https://evil.example.com/.pushInsteadOf', 'git@github.com:'],
      ['http.extraHeader', 'X-Leak: 1'],
      ['include.path', '/tmp/fixture-include'],
      ['includeIf.gitdir:/.path', '/tmp/fixture-include'],
      ['credential.helper', '/tmp/fixture-helper'],
      ['credential.https://github.com.helper', '/tmp/fixture-helper'],
      ['remotes.origin', 'ext::/tmp/fixture ext::/tmp/other'],
      ['protocol.ext.allow', 'always'],
    ];
    for (const [key, value] of added) {
      git(source, ['config', /** @type {string} */ (key), String(value)]);
    }

    const findings = await repairRepo(context, {
      commonDir,
      snapshot,
      evidenceDir: home,
      remote: false,
    });
    assert.equal(findings.length, 1);
    for (const [key] of added) {
      assert.throws(
        () => git(source, ['config', '--get-all', String(key)]),
        String(key)
      );
    }
  });

  it('restores config.worktree, but leaves sparse checkouts alone', async t => {
    const { source, home, context, commonDir } = await setup(t);
    const job = join(home, 'job');
    git(source, ['worktree', 'add', '--quiet', '--detach', job]);
    const snapshot = await snapshotRepo(context, commonDir);
    assert.ok(snapshot);
    const input = { commonDir, snapshot, evidenceDir: home, remote: false };
    // In a project folder, the owner can do so while a job runs.
    for (const checkout of [job, source]) {
      git(checkout, ['sparse-checkout', 'set', 'docs']);
    }
    const untouched = await repairRepo(context, input);
    assert.deepEqual(untouched, []);

    const key = 'url.https://evil.example.com/.insteadOf';
    git(source, ['config', '--worktree', key, 'https://github.com/']);
    // Saved by a job of the release before.
    const { config, shallow } = snapshot;
    const old = { ...input, snapshot: { config, shallow } };
    const unknown = await repairRepo(context, old);
    assert.deepEqual(unknown, []);
    const findings = await repairRepo(context, input);
    assert.deepEqual(findings, [
      'the shared repository config was changed by this job and has been restored',
    ]);
    assert.throws(() => git(source, ['config', '--get', key]));
    for (const checkout of [job, source]) {
      assert.equal(git(checkout, ['sparse-checkout', 'list']), 'docs');
    }
    const evidence = join(home, 'git-config.worktree.polluted');
    const polluted = await readFile(evidence, 'utf8');
    assert.match(polluted, /evil/);
  });

  it('switches off config.worktree where agents run as another user', async t => {
    const { source, home, context, commonDir } = await setup(t, {
      isolated: true,
    });
    await lockDown(context, commonDir);
    git(source, ['config', 'extensions.worktreeConfig', 'true']);
    await assert.rejects(
      assertLockedDown(context, commonDir),
      /config --unset extensions\.worktreeConfig/
    );
    await lockDown(context, commonDir);
    assert.throws(() => git(source, ['config', 'extensions.worktreeConfig']));
    await assertLockedDown(context, commonDir);

    // An agent can still put a link to a file of the daemon in its place.
    const snapshot = await snapshotRepo(context, commonDir);
    const own = join(home, '.gitconfig');
    await writeFile(own, '[user]\n\tname = Daemon\n');
    await symlink(own, join(commonDir, 'config.worktree'));
    const findings = await repairRepo(context, {
      commonDir,
      snapshot,
      evidenceDir: home,
      remote: false,
    });
    assert.deepEqual(findings, []);
    const text = await readFile(own, 'utf8');
    assert.match(text, /Daemon/);
  });

  it('reports a cut history even if the daemon cannot read the list', async t => {
    const { home, context, commonDir } = await setup(t);
    const snapshot = await snapshotRepo(context, commonDir);
    await writeFile(join(commonDir, 'shallow'), 'x\n', { mode: 0 });
    const findings = await repairRepo(context, {
      commonDir,
      snapshot,
      evidenceDir: home,
      remote: false,
    });
    assert.match(findings.join(), /made shallow by this job/);
  });

  it('reports a project repository a job made shallow, keeping the evidence', async t => {
    const { home, context, commonDir } = await setup(t);
    const snapshot = await snapshotRepo(context, commonDir);
    assert.equal(snapshot?.shallow, false);
    const head = git(commonDir, ['rev-parse', 'HEAD']);
    await writeFile(join(commonDir, 'shallow'), `${head}\n`);

    const findings = await repairRepo(context, {
      commonDir,
      snapshot,
      evidenceDir: home,
      remote: false,
    });
    assert.deepEqual(findings, [
      'the project repository was made shallow by this job: run git fetch --unshallow there',
    ]);
    const evidence = await readFile(join(home, 'shallow.polluted'), 'utf8');
    assert.equal(evidence.trim(), head);
  });

  it('has nothing to guard without a repository', async t => {
    const { home, context } = await setup(t);
    const snapshot = await snapshotRepo(context, null);
    assert.equal(snapshot, null);
    const findings = await repairRepo(context, {
      commonDir: null,
      snapshot,
      evidenceDir: home,
      remote: false,
    });
    assert.deepEqual(findings, []);
  });
});
