import assert from 'node:assert/strict';
import { chmod, stat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { git } from '#test/executor.mjs';

import { integrateBase } from '../base-freshness.mjs';
import { clearScratch } from '../job-files.mjs';
import { createWorkspaceContext } from '../workspace-context.mjs';
import { completion, job, project, setup } from './workspace-fixture.mjs';

for (const pending of [false, true]) {
  it(`recovers retained edits with an older pending merge ${pending}`, async t => {
    const { source, manager } = await setup(t);
    const task = job('j_restart', { title: 'resume', metadata: {} });
    const repo = project(source);
    const { root } = await manager.prepare(task, repo);
    await writeFile(join(root, 'README.md'), 'job\n');
    if (pending) {
      git(root, ['commit', '-am', 'job']);
      await writeFile(join(source, 'README.md'), 'old main\n');
      git(source, ['commit', '-am', 'old base']);
      await manager.prepare(task, repo);
      assert.ok(git(root, ['ls-files', '-u']));
      await writeFile(join(root, 'README.md'), 'resolution\n');
    }
    await writeFile(join(root, 'new'), 'untracked\n');
    await writeFile(join(source, pending ? 'later' : 'README.md'), 'main\n');
    git(source, ['add', '.']);
    git(source, ['commit', '-m', 'move']);
    const tip = git(source, ['rev-parse', 'HEAD']);
    const workspace = await manager.prepare(task, repo);
    const check = () => manager.refreshBase?.(workspace, task, repo, {});
    if (!pending) {
      await assert.rejects(async () => check(), /conflict marker/);
      const refused = await manager.finalize({
        workspace,
        job: task,
        push: false,
        gitUser: { name: 'Test', email: null },
        signing: null,
        pushEnv: {},
      });
      assert.match(refused.error ?? '', /conflict marker/);
      assert.equal(refused.committed, false);
      await writeFile(join(root, 'README.md'), 'resolution\n');
    }
    const stale = await check();
    assert.equal(stale, null);
    const result = await manager.finalize({
      workspace,
      job: task,
      push: false,
      gitUser: { name: 'Test', email: null },
      signing: null,
      pushEnv: {},
    });
    assert.equal(result.error, null);
    git(root, ['merge-base', '--is-ancestor', tip, 'HEAD']);
    assert.equal(git(root, ['show', 'HEAD:new']), 'untracked');
    assert.equal(git(root, ['show', 'HEAD:README.md']), 'resolution');
  });
}

it('retains staged, working and untracked versions if checkout fails', async t => {
  const { source, manager, deps } = await setup(t);
  const task = job('j_interrupt');
  const workspace = await manager.prepare(task, project(source));
  const { root } = workspace;
  await writeFile(join(root, 'README.md'), 'staged');
  git(root, ['add', 'README.md']);
  const index = git(root, ['write-tree']);
  await writeFile(join(root, 'README.md'), 'working');
  await writeFile(join(root, 'new'), 'draft');
  git(source, ['commit', '--allow-empty', '-m', 'move']);
  const context = createWorkspaceContext(deps);
  const run = context.run;
  context.run = async (args, options) => {
    if (args[0] === 'read-tree') {
      throw new Error('interrupted');
    }
    return run(args, options);
  };
  await assert.rejects(integrateBase(context, workspace, task), /interrupted/);
  const saved = git(root, [
    'for-each-ref',
    '--format=%(objectname)',
    'refs/worktree/vespiary/',
  ]);
  assert.equal(
    git(root, ['show', `refs/worktree/vespiary-index/${index}:README.md`]),
    'staged'
  );
  assert.equal(git(root, ['show', `${saved}:README.md`]), 'working');
  assert.equal(git(root, ['show', `${saved}:new`]), 'draft');
  const retry = await manager.prepare(task, project(source));
  const stale = await manager.refreshBase?.(retry, task, project(source), {});
  assert.equal(stale, null);
});

it('stages an on-disk resolution of an unmerged index at the current base', async t => {
  const { source, manager } = await setup(t);
  const task = job('j_resolved');
  const repo = project(source);
  const { root } = await manager.prepare(task, repo);
  await writeFile(join(root, 'README.md'), 'job\n');
  git(root, ['commit', '-am', 'job']);
  await writeFile(join(source, 'README.md'), 'main\n');
  git(source, ['commit', '-am', 'base']);
  const workspace = await manager.prepare(task, repo);
  await writeFile(join(root, 'README.md'), 'combined\n');
  assert.ok(git(root, ['ls-files', '-u']));
  const stale = await manager.refreshBase?.(workspace, task, repo, {});
  assert.equal(stale, null);
  assert.equal(git(root, ['ls-files', '-u']), '');
  assert.equal(git(root, ['show', ':README.md']), 'combined');
});

for (const method of [
  'clean',
  'dirty',
  'keep',
  'rebase',
  'squash',
  'replay-keep',
  'replay-squash',
  'replay-rebase',
]) {
  it(`protects ignored work during base checkout (${method})`, async t => {
    const { source, manager } = await setup(t);
    await writeFile(join(source, '.gitignore'), 'temp\n');
    git(source, ['add', '.gitignore']);
    git(source, ['commit', '-m', 'ignore']);
    const task = job('j_private');
    const repo = project(source);
    const workspace = await manager.prepare(task, repo);
    const { root } = workspace;
    await writeFile(join(root, 'temp'), 'private');
    if (method === 'dirty') {
      await writeFile(join(root, 'draft'), 'draft');
    }
    await writeFile(join(source, 'temp'), 'main');
    git(source, ['add', '-f', 'temp']);
    git(source, ['commit', '-m', 'track']);
    if (method === 'clean' || method === 'dirty') {
      await assert.rejects(manager.prepare(task, repo), /overwrite ignored/);
    } else {
      const result = await manager.finalize({
        ...completion,
        workspace,
        job: job(task.id, {
          createdBy: 'merge-queue',
          metadata: {
            mergeHead: git(source, ['rev-parse', 'HEAD']),
            mergeMethod: method.replace('replay-', ''),
            replayChange: method.startsWith('replay-'),
            reviewedBase: workspace.baseCommit,
            deterministic: true,
          },
        }),
      });
      assert.match(result.error ?? '', /overwrite ignored/);
    }
    const contents = await readFile(join(root, 'temp'), 'utf8');
    assert.equal(contents, 'private');
  });
}

for (const dirty of [false, true, 'local']) {
  it(`accepts Setext headings (dirty ${dirty})`, async t => {
    const { source, manager } = await setup(t);
    const task = job('j_heading', { title: 'heading', metadata: {} });
    const repo = project(source);
    const { root } = await manager.prepare(task, repo);
    if (dirty) {
      await writeFile(join(root, 'draft'), 'draft');
    }
    await writeFile(
      join(dirty === 'local' ? root : source, 'heading.md'),
      'Heading\n=======\n'
    );
    git(source, ['add', '.']);
    git(source, ['commit', '--allow-empty', '-m', 'heading']);
    const workspace = await manager.prepare(task, repo);
    const stale = await manager.refreshBase?.(workspace, task, repo, {});
    assert.equal(stale, null);
    const result = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.equal(result.error, null);
    assert.equal(git(root, ['show', 'HEAD:heading.md']), 'Heading\n=======');
  });
}

for (const action of ['refresh', 'prepare', 'finalize']) {
  it(`saves staged work alongside unresolved entries during ${action}`, async t => {
    const { source, manager } = await setup(t);
    const task = job('j_staged', { title: 'save', metadata: {} });
    const repo = project(source);
    const { root } = await manager.prepare(task, repo);
    await writeFile(join(root, 'README.md'), 'job\n');
    git(root, ['commit', '-am', 'job']);
    await writeFile(join(source, 'README.md'), 'main\n');
    git(source, ['commit', '-am', 'main']);
    const workspace = await manager.prepare(task, repo);
    assert.ok(git(root, ['ls-files', '-u']));
    await writeFile(join(root, 'draft'), 'staged');
    git(root, ['add', 'draft']);
    await writeFile(join(root, 'draft'), 'working');
    await writeFile(join(root, 'README.md'), 'resolved\n');
    if (action === 'prepare') {
      git(source, ['commit', '--allow-empty', '-m', 'advance']);
      await manager.prepare(task, repo);
    } else if (action === 'refresh') {
      const stale = await manager.refreshBase?.(workspace, task, repo, {});
      assert.equal(stale, null);
    } else {
      const result = await manager.finalize({
        ...completion,
        workspace,
        job: task,
      });
      assert.equal(result.error, null);
    }
    const saved = git(root, [
      'for-each-ref',
      '--format=%(objectname)',
      'refs/worktree/vespiary-index/',
    ]);
    assert.equal(git(root, ['show', `${saved}:draft`]), 'staged');
    assert.equal(git(root, ['show', ':draft']), 'working');
  });
}

for (const [kind, newline] of [
  ['LF', '\n'],
  ['CRLF', '\r\n'],
  ['large', '\n'],
]) {
  it(`stages resolved text and rejects remaining markers (${kind})`, async t => {
    const { source, manager } = await setup(t);
    const task = job('j_text', { title: 'resolve', metadata: {} });
    const repo = project(source);
    const tail =
      kind === 'large'
        ? 'common text for a generated file\n'.repeat(530000)
        : '';
    /**
     * @param {string} line
     * @returns {string}
     */
    const content = line => `a${newline}${line}${newline}${tail}`;
    await writeFile(join(source, 'README.md'), content('b'));
    git(source, ['commit', '-am', 'original']);
    const { root } = await manager.prepare(task, repo);
    await writeFile(join(root, 'README.md'), content('job'));
    await writeFile(join(source, 'README.md'), content('main'));
    git(source, ['commit', '-am', 'main']);
    const workspace = await manager.prepare(task, repo);
    const file = join(root, 'README.md');
    const unresolved = await readFile(file, 'utf8');
    assert.ok(unresolved.includes(`>>>>>>> ${workspace.baseCommit}${newline}`));
    await writeFile(file, content('resolved'));
    const stale = await manager.refreshBase?.(workspace, task, repo, {});
    assert.equal(stale, null);
    assert.equal(
      git(root, ['rev-parse', ':README.md']),
      git(root, ['hash-object', 'README.md'])
    );
    await writeFile(file, unresolved);
    await assert.rejects(
      async () => manager.refreshBase?.(workspace, task, repo, {}),
      /conflict marker/
    );
  });
}

for (const kind of ['binary', 'delete']) {
  it(`requires explicit resolution of marker-free conflicts (${kind})`, async t => {
    const { source, manager, deps } = await setup(t);
    const task = job('j_explicit', {
      kind: 'agent',
      leaseNode: 'a',
      title: 'resolve',
      metadata: {},
    });
    const repo = project(source);
    const { root } = await manager.prepare(task, repo);
    if (kind === 'binary') {
      await writeFile(join(root, 'README.md'), 'job\0');
    } else {
      await rm(join(root, 'README.md'));
    }
    await writeFile(
      join(source, 'README.md'),
      kind === 'binary' ? 'main\0' : 'main'
    );
    git(source, ['commit', '-am', 'main']);
    const pending = await manager.prepare(task, repo);
    const stages = git(root, ['ls-files', '-u']);
    assert.ok(stages);
    await manager.saveUnfinished(pending, task, repo);
    assert.equal(git(root, ['ls-files', '-u']), stages);
    const unfinished = { node: 'a', id: task.id, reason: 'cancelled' };
    const workspace = await manager.prepare(
      { ...task, metadata: { unfinished } },
      repo
    );
    assert.equal(git(root, ['ls-files', '-u']), stages);
    const scratch = deps.paths.job(task.id).scratch;
    await mkdir(scratch, { recursive: true });
    const wrong = join(
      scratch,
      `merge-resolved-${git(root, ['rev-parse', 'HEAD'])}`
    );
    await writeFile(wrong, '');
    await assert.rejects(
      async () => manager.refreshBase?.(workspace, task, repo, {}),
      /explicitly/
    );
    const result = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.match(result.error ?? '', /explicitly/);
    assert.ok(git(root, ['ls-files', '-u']));
    const { gitDir, baseCommit } = workspace;
    assert.ok(gitDir);
    const { mode } = await stat(gitDir);
    await chmod(gitDir, 0o555);
    try {
      if (kind === 'binary') {
        await writeFile(join(root, 'README.md'), 'resolved\0');
      } else {
        await rm(join(root, 'README.md'));
      }
      assert.ok(git(root, ['ls-files', '-u']));
      assert.ok(
        workspace.baseUpdate?.includes(
          `touch "$TMPDIR/merge-resolved-${baseCommit}"`
        )
      );
      await writeFile(join(scratch, `merge-resolved-${baseCommit}`), '');
    } finally {
      await chmod(gitDir, mode);
    }
    await clearScratch(scratch, workspace.pendingMerge);
    await assert.rejects(stat(wrong), { code: 'ENOENT' });
    const stale = await manager.refreshBase?.(workspace, task, repo, {});
    assert.equal(stale, null);
    const done = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.equal(done.error, null);
    if (kind === 'binary') {
      assert.equal(git(root, ['show', 'HEAD:README.md']), 'resolved\0');
    } else {
      assert.equal(git(root, ['ls-files', 'README.md']), '');
    }
  });
}

for (const committed of [false, true]) {
  it(`resumes landed continuations after main advances (committed ${committed})`, async t => {
    const { source, manager } = await setup(t);
    const repo = project(source);
    const fixCommit = git(source, ['rev-parse', 'HEAD']);
    git(source, ['branch', 'topic']);
    const task = job('j_landed', {
      title: 'repair',
      metadata: { fixBranch: 'topic', fixCommit },
    });
    const { root, branch } = await manager.prepare(task, repo);
    await writeFile(join(root, 'demo.test.js'), 'repair');
    if (committed) {
      git(root, ['add', '.']);
      git(root, ['commit', '-m', 'repair']);
    }
    git(source, ['commit', '--allow-empty', '-m', 'advance']);
    const workspace = await manager.prepare({ ...task, branch }, repo);
    assert.equal(workspace.branch, branch);
    const result = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.equal(result.error, null);
    assert.equal(result.testsOnlyFix, true);
    assert.equal(git(root, ['show', 'HEAD:demo.test.js']), 'repair');
    git(root, [
      'merge-base',
      '--is-ancestor',
      git(source, ['rev-parse', 'HEAD']),
      'HEAD',
    ]);
  });
}

for (const explicit of [false, true]) {
  it(`requires explicit staging after upstream removes ignore rules (${explicit})`, async t => {
    const { source, manager } = await setup(t);
    await writeFile(join(source, '.gitignore'), 'private.txt\n');
    git(source, ['add', '.']);
    git(source, ['commit', '-m', 'ignore']);
    const repo = project(source);
    const task = job('j_ignore', { title: 'ignore', metadata: {} });
    const { root } = await manager.prepare(task, repo);
    await writeFile(join(root, 'private.txt'), 'secret');
    git(source, ['rm', '.gitignore']);
    git(source, ['commit', '-m', 'remove rule']);
    await manager.prepare(task, repo);
    if (explicit) {
      git(root, ['add', 'private.txt']);
    }
    git(source, ['commit', '--allow-empty', '-m', 'again']);
    const workspace = await manager.prepare(task, repo);
    const stale = await manager.refreshBase?.(workspace, task, repo, {});
    assert.equal(stale, null);
    assert.equal(
      git(root, ['ls-files', 'private.txt']),
      explicit ? 'private.txt' : ''
    );
    const result = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.equal(result.error, null);
    assert.equal(
      git(root, ['ls-tree', '--name-only', 'HEAD', 'private.txt']),
      explicit ? 'private.txt' : ''
    );
    const contents = await readFile(join(root, 'private.txt'), 'utf8');
    assert.equal(contents, 'secret');
  });
}

for (const interrupt of [
  'none',
  'read-tree',
  'update-index',
  'edited',
  'staged',
]) {
  it(`resumes unresolved merges across base advances after ${interrupt}`, async t => {
    const { source, manager, deps } = await setup(t);
    const repo = project(source);
    const task = job('j_resume', { title: 'resume', metadata: {} });
    const first = await manager.prepare(task, repo);
    const { root } = first;
    await writeFile(join(root, 'README.md'), 'job\n');
    await writeFile(join(source, 'README.md'), 'main\n');
    git(source, ['commit', '-am', 'move']);
    const previous = git(source, ['rev-parse', 'HEAD']);
    if (interrupt === 'none') {
      await manager.prepare(task, repo);
    } else {
      const context = createWorkspaceContext(deps);
      const run = context.run;
      context.run = async (args, options) => {
        const result = await run(args, options);
        if (
          args[0] === (interrupt === 'read-tree' ? interrupt : 'update-index')
        ) {
          throw new Error('interrupted');
        }
        return result;
      };
      await assert.rejects(integrateBase(context, first, task), /interrupted/);
    }
    const resolved = interrupt === 'edited' || interrupt === 'staged';
    if (resolved) {
      await writeFile(join(root, 'README.md'), 'resolution\n');
      if (interrupt === 'staged') {
        git(root, ['add', 'README.md']);
      }
    }
    git(source, ['commit', '--allow-empty', '-m', 'advance']);
    for (let i = 0; i < 2; i++) {
      const pending = await manager.prepare(task, repo);
      if (resolved) {
        assert.equal(git(root, ['show', ':README.md']), 'resolution');
        continue;
      }
      assert.equal(pending.baseCommit, previous);
      const contents = await readFile(join(root, 'README.md'), 'utf8');
      assert.match(contents, /<<<<<<<.*\njob/);
    }
    await writeFile(join(root, 'README.md'), 'resolution\n');
    const workspace = await manager.prepare(task, repo);
    const result = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.equal(result.error, null);
    assert.equal(git(root, ['show', 'HEAD:README.md']), 'resolution');
    git(root, [
      'merge-base',
      '--is-ancestor',
      git(source, ['rev-parse', 'HEAD']),
      'HEAD',
    ]);
  });
}

for (const attrs of ['', '-diff', 'conflict-marker-size=11']) {
  it(`accepts local Setext headings and rejects unresolved conflicts (${attrs})`, async t => {
    const { source, manager } = await setup(t);
    await writeFile(
      join(source, '.gitattributes'),
      attrs ? `README.md ${attrs}\n` : ''
    );
    git(source, ['add', '.']);
    git(source, ['commit', '-m', 'attrs']);
    const repo = project(source);
    const task = job('j_markers', { title: 'heading', metadata: {} });
    const { root } = await manager.prepare(task, repo);
    const heading = 'Heading\n=======\n';
    await writeFile(join(root, 'heading.md'), heading);
    await writeFile(join(root, 'README.md'), 'job\n');
    await writeFile(join(source, 'README.md'), 'main\n');
    git(source, ['commit', '-am', 'move']);
    const workspace = await manager.prepare(task, repo);
    await assert.rejects(
      async () => manager.refreshBase?.(workspace, task, repo, {}),
      /conflict marker/
    );
    const refused = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.match(refused.error ?? '', /conflict marker/);
    await writeFile(join(root, 'README.md'), heading);
    const stale = await manager.refreshBase?.(workspace, task, repo, {});
    assert.equal(stale, null);
    const result = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.equal(result.error, null);
    assert.equal(git(root, ['show', 'HEAD:heading.md']), heading.trim());
  });
}

for (const append of [true, false]) {
  it(`prepares a moved changelog before launch (independent additions ${append})`, async t => {
    const { source, manager } = await setup(t);
    const task = job('j_log', { metadata: {} });
    const repo = project(source);
    const path = 'CHANGELOG.md';
    const prefix = '## Unreleased\n\n';
    const original = `${prefix}- Original.\n`;
    await writeFile(join(source, path), original);
    git(source, ['add', path]);
    git(source, ['commit', '-m', 'changelog']);
    const { root } = await manager.prepare(task, repo);
    const start = append ? original : prefix;
    await writeFile(join(root, path), `${start}- Job.\n  More detail.\n`);
    await writeFile(join(source, path), `${start}- Main.\n`);
    git(source, ['commit', '-am', 'update']);
    const updated = await manager.prepare(task, repo);
    const text = await readFile(join(root, path), 'utf8');
    assert.equal(updated.baseCommit, git(source, ['rev-parse', 'HEAD']));
    if (append) {
      assert.equal(text, `${original}- Main.\n- Job.\n  More detail.\n`);
      assert.equal(git(root, ['ls-files', '-u']), '');
    } else {
      assert.equal(updated.pendingMerge, updated.baseCommit);
      assert.match(text, /<<<<<<<[\s\S]*Job[\s\S]*Main/);
    }
  });
}

for (const removed of [false, true]) {
  it(`tells whether a test-only fix kept every test (removed ${removed})`, async t => {
    const { source, manager } = await setup(t);
    const repo = project(source);
    await writeFile(join(source, 'save.test.mjs'), 'case\n');
    git(source, ['add', '.']);
    git(source, ['commit', '-m', 'test']);
    const fixCommit = git(source, ['rev-parse', 'HEAD']);
    git(source, ['branch', 'topic']);
    const task = job('j_kept', {
      title: 'repair',
      metadata: { fixBranch: 'topic', fixCommit },
    });
    const workspace = await manager.prepare(task, repo);
    const test = join(workspace.root, 'save.test.mjs');
    await (removed ? rm(test) : writeFile(test, 'repair\n'));
    const result = await manager.finalize({
      ...completion,
      workspace,
      job: task,
    });
    assert.equal(result.error, null);
    assert.equal(result.testsOnlyFix, true);
    assert.equal(result.testsKept, !removed);
  });
}

/** Leaves a conflict as an agent's own command does, without a pending merge.
 * @type {Record<string,(at:{root:string,save:(file:string,text:string)=>Promise<void>,branch:()=>void,back:()=>string}) => Promise<string[]>>} */
const unsettled = {
  'cherry-pick': async ({ save, branch, back }) => {
    branch();
    await save('README.md', 'theirs');
    const commit = back();
    await save('README.md', 'ours');
    return ['cherry-pick', commit];
  },
  revert: async ({ save }) => {
    await save('README.md', 'first');
    await save('README.md', 'second');
    return ['revert', '--no-edit', 'HEAD~1'];
  },
  'stash pop': async ({ root, save }) => {
    await writeFile(join(root, 'README.md'), 'stashed\n');
    git(root, ['stash', 'push', '--quiet']);
    await save('README.md', 'ours');
    return ['stash', 'pop'];
  },
  'merge --squash': async ({ save, branch, back }) => {
    branch();
    await save('README.md', 'theirs');
    const commit = back();
    await save('README.md', 'ours');
    return ['merge', '--squash', commit];
  },
  rebase: async ({ save, branch, back }) => {
    branch();
    await save('README.md', 'theirs');
    const commit = back();
    await save('README.md', 'ours');
    await save('second', 'second');
    return ['rebase', commit];
  },
  'merge in a queue repair': async ({ save, branch, back }) => {
    branch();
    await save('README.md', 'theirs');
    const commit = back();
    await save('README.md', 'ours');
    return ['merge', commit];
  },
};

for (const [name, prepare] of Object.entries(unsettled)) {
  it(`commits no conflict that ${name} left`, async t => {
    const { source, manager } = await setup(t);
    const queue = name === 'merge in a queue repair';
    const task = job('j_unsettled', {
      title: 'edit',
      metadata: queue ? { mergeHead: 'head' } : {},
      ...(queue && { createdBy: 'merge-queue' }),
    });
    const workspace = await manager.prepare(task, project(source));
    const { root } = workspace;
    const own = String(workspace.branch);
    const command = await prepare({
      root,
      save: async (file, text) => {
        await writeFile(join(root, file), `${text}\n`);
        git(root, ['add', '-A']);
        git(root, ['commit', '--quiet', '-m', text]);
      },
      branch: () => git(root, ['checkout', '--quiet', '-b', 'side']),
      back: () => {
        const commit = git(root, ['rev-parse', 'HEAD']);
        git(root, ['checkout', '--quiet', own]);
        return commit;
      },
    });
    const tip = git(root, ['rev-parse', own]);
    assert.throws(() => git(root, command));
    const finish = () =>
      manager.finalize({ workspace, job: task, ...completion });
    const reason =
      name === 'rebase'
        ? /A rebase is unfinished, so nothing is committed/
        : /files in conflict, so nothing is committed: README\.md\./;
    const refused = await finish();
    assert.match(refused.error ?? '', reason);
    assert.equal(refused.committed, false);
    assert.equal(refused.retryable, true);
    assert.equal(git(root, ['rev-parse', own]), tip);
    await writeFile(join(root, 'README.md'), 'resolved\n');
    git(root, ['add', 'README.md']);
    if (name === 'rebase') {
      // The second commit is still to replay.
      const early = await finish();
      assert.match(early.error ?? '', reason);
      assert.equal(git(root, ['rev-parse', own]), tip);
      git(root, ['-c', 'core.editor=true', 'rebase', '--continue']);
    }
    const settled = await finish();
    assert.equal(settled.error, null);
    assert.equal(git(root, ['show', `${own}:README.md`]), 'resolved');
  });
}

it('preserves an unfinished rebase when the target moves before retry', async t => {
  const { source, manager } = await setup(t);
  const repo = project(source);
  const task = job('j_rebase', { title: 'edit', metadata: {} });
  const workspace = await manager.prepare(task, repo);
  const { root } = workspace;
  const file = join(root, 'README.md');
  await writeFile(file, 'ours\n');
  git(root, ['commit', '-am', 'ours']);
  git(source, ['checkout', '-b', 'side']);
  await writeFile(join(source, 'README.md'), 'theirs\n');
  git(source, ['commit', '-am', 'theirs']);
  git(source, ['checkout', 'main']);
  assert.throws(() => git(root, ['rebase', 'side']));
  const refused = await manager.finalize({
    workspace,
    job: task,
    ...completion,
  });
  assert.match(refused.error ?? '', /A rebase is unfinished/);

  git(source, ['commit', '--allow-empty', '-m', 'move target']);
  const retry = () => manager.prepare(task, repo);
  const reason = /target moved.*rebase is unfinished.*new job/;
  const target = git(source, ['rev-parse', 'HEAD']);
  const conflicts = git(root, ['ls-files', '-u']);
  assert.ok(conflicts);
  await writeFile(file, 'resolution\n');
  await assert.rejects(retry, reason);
  assert.equal(git(root, ['ls-files', '-u']), conflicts);
  git(root, ['add', 'README.md']);
  await writeFile(file, 'further edits\n');
  await writeFile(join(root, 'draft'), 'untracked\n');
  await assert.rejects(retry, reason);
  await assert.rejects(manager.compareTarget(workspace, task, target), reason);
  assert.equal(git(root, ['show', ':README.md']), 'resolution');
  const working = await readFile(file, 'utf8');
  assert.equal(working, 'further edits\n');
  const draft = await readFile(join(root, 'draft'), 'utf8');
  assert.equal(draft, 'untracked\n');
});

it('stages nothing while a rebase that recreates a merge is unfinished', async t => {
  const { source, manager } = await setup(t);
  const repo = project(source);
  const task = job('j_merges', { title: 'edit', metadata: {} });
  const workspace = await manager.prepare(task, repo);
  const { root } = workspace;
  const file = join(root, 'README.md');
  /** @param {string} text - README line and commit subject */
  const commit = async text => {
    await writeFile(file, `${text}\n`);
    git(root, ['commit', '--quiet', '-am', text]);
  };
  const base = git(root, ['rev-parse', 'HEAD']);
  git(root, ['checkout', '--quiet', '-b', 'side']);
  await commit('theirs');
  git(root, ['checkout', '--quiet', String(workspace.branch)]);
  await commit('ours');
  assert.throws(() => git(root, ['merge', 'side']));
  await commit('merged');
  assert.throws(() =>
    git(root, ['rebase', '--rebase-merges', '--no-ff', base])
  );
  git(root, ['rev-parse', '--verify', 'MERGE_HEAD']);

  const refresh = async () => {
    const index = git(root, ['ls-files', '--stage']);
    const found = await manager.refreshBase?.(workspace, task, repo, {});
    assert.equal(git(root, ['ls-files', '--stage']), index);
    return found;
  };
  const conflicted = await refresh();
  assert.equal(conflicted, null);
  await writeFile(file, 'resolution\n');
  git(root, ['add', 'README.md']);
  await writeFile(file, 'further edits\n');
  await writeFile(join(root, 'draft'), 'untracked\n');
  const resolved = await refresh();
  assert.equal(resolved, null);

  git(source, ['commit', '--allow-empty', '-m', 'move target']);
  const target = await refresh();
  assert.equal(target, git(source, ['rev-parse', 'HEAD']));
  await assert.rejects(
    manager.compareTarget(workspace, task, String(target)),
    /target moved.*rebase is unfinished/
  );
});

it('lets a retry finish a rebase when the target did not move', async t => {
  const { source, manager } = await setup(t);
  const repo = project(source);
  const task = job('j_unmoved', { title: 'edit', metadata: {} });
  git(source, ['checkout', '--quiet', '-b', 'side']);
  await writeFile(join(source, 'README.md'), 'theirs\n');
  git(source, ['commit', '--quiet', '-am', 'theirs']);
  git(source, ['checkout', '--quiet', 'main']);
  await writeFile(join(source, 'later'), 'main\n');
  git(source, ['add', 'later']);
  git(source, ['commit', '--quiet', '-m', 'later']);
  const workspace = await manager.prepare(task, repo);
  const { root } = workspace;
  await writeFile(join(root, 'README.md'), 'ours\n');
  git(root, ['commit', '--quiet', '-am', 'ours']);
  // HEAD goes on from `side`, which lacks the target. The branch has it.
  assert.throws(() => git(root, ['rebase', 'side']));
  const conflicts = git(root, ['ls-files', '-u']);
  // The store keeps the branch of the first attempt.
  const again = { ...task, branch: workspace.branch };

  const retried = await manager.prepare(again, repo);
  assert.equal(retried.branch, workspace.branch);
  assert.equal(retried.baseUpdate, undefined);
  const stale = await manager.refreshBase?.(retried, again, repo, {});
  assert.equal(stale, null);
  assert.equal(git(root, ['ls-files', '-u']), conflicts);
  const refused = await manager.finalize({
    workspace: retried,
    job: again,
    ...completion,
  });
  assert.match(refused.error ?? '', /A rebase is unfinished.*Retry the job/);
  assert.doesNotMatch(refused.error ?? '', /git rebase/);

  await writeFile(join(root, 'README.md'), 'resolved\n');
  git(root, ['add', 'README.md']);
  git(root, ['-c', 'core.editor=true', 'rebase', '--continue']);
  const done = await manager.finalize({
    workspace: retried,
    job: again,
    ...completion,
  });
  assert.equal(done.error, null);
  assert.equal(done.commit, git(root, ['rev-parse', String(retried.branch)]));
  assert.ok(done.commits > 0);
});
