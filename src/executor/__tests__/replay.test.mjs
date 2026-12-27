/** @import { ReplayReport } from '../conflict-hunks.mjs' */
/** @import { WorkspaceContext } from '../types.d.ts' */
/** @import { FinalizeResult } from '../workspace-types.d.ts' */

import assert from 'node:assert/strict';
import {
  access,
  chmod,
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { assertCandidate } from '#git/queue/reviewed-range.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';

import { resolveHunks, rewrite } from '../conflict-hunks.mjs';
import { finalizeWorkspace } from '../finalize.mjs';
import { git as run, gitTry } from '../git.mjs';
import { comparisonTree, mergeLists } from '../merge-lists.mjs';
import { mergeTree } from '../merge-work.mjs';
import { replay } from '../replay.mjs';

/** @import {TestContext} from 'node:test' */
/** @import {Hunk} from '../conflict-hunks.mjs' */
/** @param {TestContext} t - Cleanup
 * @param {string} path - Conflicting path
 * @returns {Promise<{ apply: (extra?: object) => Promise<ReplayReport>; command: (...args: string[]) => string; baseCommit: string; mergeHead: string; root: string; reviewedBase: string; }>}
 */
async function fixture(t, path = 'change.txt') {
  const root = await createSourceRepo();
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  /**
   * @param {string[]} args - Git arguments
   * @returns {string}
   */
  const command = (...args) => git(root, args);
  /**
   * @param {string} line - New line
   * @returns {Promise<string>}
   */
  async function edit(line) {
    await writeFile(join(root, path), `before\n${line}\nafter\n`);
    command('add', '--', path);
    command('commit', '-qm', line);
    return command('rev-parse', 'HEAD');
  }
  const reviewedBase = await edit('original');
  command('switch', '-qc', 'topic');
  const mergeHead = await edit('incoming');
  command('switch', '-q', 'main');
  const baseCommit = await edit('target');
  /**
   * @param {object} extra - Additional job inputs
   * @returns {Promise<ReplayReport>}
   */
  function apply(extra = {}) {
    const metadata = { reviewedBase, mergeHead, ...extra };
    return replay(
      /** @type {any} */ ({ run }),
      /** @type {any} */ ({
        workspace: { root, baseCommit: command('rev-parse', 'HEAD') },
        job: { metadata },
        gitUser: { name: 'Queue', email: 'queue@example.org' },
      }),
      { cwd: root, env: { PATH: process.env.PATH ?? '', HOME: root } }
    );
  }
  return { apply, command, baseCommit, mergeHead, root, reviewedBase };
}

it('neither records nor reuses resolutions', async t => {
  const { apply, command, root, baseCommit } = await fixture(t);
  await apply({ answers: ['target and incoming\n'] });
  const recorded = join(root, '.git', 'rr-cache');
  await assert.rejects(access(recorded), { code: 'ENOENT' });

  // Earlier releases left the folder in every clone.
  await mkdir(recorded);
  command('reset', '-q', '--hard', baseCommit);
  const again = await apply();
  assert.equal(again.hunks[0].resolution, undefined);
  const entries = await readdir(recorded);
  assert.deepEqual(entries, []);
});

for (const mergeMethod of ['squash', 'keep', 'rebase']) {
  it(`bounds ${mergeMethod} repair to Git conflict hunks`, async t => {
    const { apply, command, baseCommit, mergeHead } = await fixture(t);
    const first = await apply({ mergeMethod });
    assert.equal(first.hunks[0].main, 'target\n');
    assert.equal(first.hunks[0].incoming, 'incoming\n');
    assert.equal(command('rev-parse', 'HEAD'), baseCommit);
    const result = await apply({
      mergeMethod,
      answers: ['target and incoming\n'],
    });
    assert.equal(result.equivalent, false);
    assert.equal(
      command('show', 'HEAD:change.txt'),
      'before\ntarget and incoming\nafter'
    );
    assert.equal(command('log', '-1', '--format=%s'), 'incoming');
    assert.equal(
      command('log', '-1', '--format=%P'),
      mergeMethod === 'keep' ? `${baseCommit} ${mergeHead}` : baseCommit
    );
  });
}

it('limits regeneration to declared tracked outputs', async t => {
  const { apply, command, root, baseCommit } = await fixture(
    t,
    'package-lock.json'
  );
  const prior = await apply();
  assert.equal(prior.generate, true);
  await writeFile(join(root, 'README.md'), 'unrelated');
  await writeFile(join(root, 'package-lock.json'), 'combined');
  const report = await apply({ generateFrom: baseCommit, prior });
  assert.equal(report.generate, undefined);
  assert.equal(command('show', 'HEAD:README.md'), '# demo');
  assert.equal(command('show', 'HEAD:package-lock.json'), 'combined');
});

it('combines list additions and rejects marker injection', async () => {
  const text =
    '<<<<<<< ours\n- first\n||||||| base\n=======\n- second\n>>>>>>> theirs\n';
  const joined = await resolveHunks(text, 'CHANGELOG.md', [], []);
  assert.equal(joined, '- first\n- second\n');
  await assert.rejects(
    resolveHunks(text, 'file.txt', [], ['<<<<<<< x\n']),
    /markers/
  );
});

/** @param {string} main - Target
 * @param {string} incoming - Reviewed
 * @param {string} eol - Line ending
 * @param {string[]} base - Lines both sides changed
 * @returns {string}
 */
const marked = (main, incoming, eol = '\n', base = []) =>
  [
    '<<<<<<< a',
    ...main.split('\n'),
    '||||||| base',
    ...base,
    '=======',
    ...incoming.split('\n'),
    '>>>>>>> b',
    'kept=1',
    '',
  ].join(eol);

it('finds each conflict and the lines around it', async () => {
  const one = '<<<<<<< a\nmain\n||||||| base\n=======\njob\n>>>>>>> b\n';
  /** @type {Hunk[]} */
  const hunks = [];
  const out = await resolveHunks(
    `\n1\n2\n${one}3\n4\n5\n6\n${one}`,
    'file.txt',
    hunks,
    ['both\n', 'again\n']
  );
  assert.equal(out, '\n1\n2\nboth\n3\n4\n5\n6\nagain\n');
  assert.deepEqual(
    hunks.map(({ before, after }) => [before, after]),
    [
      ['\n1\n2\n', '3\n4\n5'],
      ['4\n5\n6\n', ''],
    ]
  );
  for (const text of ['plain\n', one.slice(0, -8), `${one}=======\n`]) {
    await assert.rejects(
      resolveHunks(text, 'file.txt', [], ['x', 'x']),
      /Unsupported conflict markers/
    );
  }
  await assert.rejects(
    resolveHunks(one.replace('main', '>>>>>>> x'), 'file.txt', [], []),
    /Ambiguous nested/
  );
});

it('combines entries with wrapped lines, nested items and blank lines', async () => {
  for (const [main, incoming, combined] of [
    [
      '- A\n  - test\n- B\n  - test',
      '- C\n  - test',
      '- A\n  - test\n- B\n  - test\n- C\n  - test',
    ],
    ['- A\n  wrapped\n\n- B', '- C\n\n- B', '- A\n  wrapped\n\n- B\n- C'],
    ['\n- A', '- C\n  wrapped', '\n- A\n- C\n  wrapped'],
    ['- A\n', '- C', '- A\n- C\n'],
    ['', '- C', '- C'],
  ]) {
    const text = marked(main, incoming).replace('kept=1', '- kept');
    const out = await resolveHunks(text, 'plan.md', [], []);
    assert.equal(out, `${combined}\n- kept\n`);
  }
});

it('leaves anything but complete list entries to the repair model', async () => {
  // Git moved the shared end of both entries below the conflict.
  const shared = marked('- A', '- C').replace('kept=1', '  wrapped');
  for (const text of [
    shared,
    marked('- A\ntext', '- C'),
    marked('  wrapped', '- C'),
    marked('# A', '- C'),
  ]) {
    /** @type {Hunk[]} */
    const hunks = [];
    await resolveHunks(text, 'plan.md', hunks, []);
    assert.equal(hunks[0].resolution, undefined, text);
  }
});

it('keeps following lines and CRLF endings', async () => {
  for (const eol of ['\n', '\r\n']) {
    const out = await resolveHunks(
      marked('# target', '# incoming', eol),
      'config.ini',
      [],
      ['# both']
    );
    assert.equal(out, `# both${eol}kept=1${eol}`);
  }
});

it('renumbers incoming migrations above the target and updates references', async t => {
  const { root, command, apply, reviewedBase } = await fixture(t);
  const dir = 'src/store/migrations';
  command('switch', '-qc', 'queue', reviewedBase);
  await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, dir, '071_main.mjs'), '071_main');
  command('add', '.');
  command('commit', '-qm', 'target');
  command('switch', '-qc', 'incoming', reviewedBase);
  await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, dir, '071_work.mjs'), '071_work');
  await writeFile(join(root, 'migration.test.mjs'), '071_work');
  command('add', '.');
  command('commit', '-qm', 'incoming');
  const mergeHead = command('rev-parse', 'HEAD');
  command('switch', '-q', 'queue');
  const report = await apply({ mergeHead });
  assert.equal(report.equivalent, false);
  assert.equal(command('show', `HEAD:${dir}/071_main.mjs`), '071_main');
  assert.equal(command('show', `HEAD:${dir}/072_work.mjs`), '072_work');
  assert.equal(command('show', 'HEAD:migration.test.mjs'), '072_work');
});

for (const [side, mergeMethod] of [
  ['topic', 'squash'],
  ['topic', 'rebase'],
  ['main', 'rebase'],
]) {
  it(`keeps the mode ${side} changed through a ${mergeMethod} conflict`, async t => {
    const { apply, command, root } = await fixture(t);
    command('switch', '-q', side);
    await chmod(join(root, 'change.txt'), 0o755);
    command('commit', '-qa', '--amend', '--no-edit');
    const mergeHead = command('rev-parse', 'topic');
    command('switch', '-q', 'main');
    await apply({ mergeHead, mergeMethod, answers: ['both\n'] });
    assert.match(command('ls-tree', 'HEAD', 'change.txt'), /^100755 /);
    const file = await stat(join(root, 'change.txt'));
    // Git applies the umask to the checkout, so only the owner bit is certain.
    assert.equal(file.mode & 0o100, 0o100);
    assert.equal(command('status', '--porcelain'), '');
  });
}

it('refuses two additions that disagree on the mode', async t => {
  const { apply, command, root, reviewedBase } = await fixture(t);
  /** @type {string[]} */
  const heads = [];
  for (const [branch, mode] of /** @type {const} */ ([
    ['theirs', 0o755],
    ['ours', 0o644],
  ])) {
    command('switch', '-qc', branch, reviewedBase);
    await writeFile(join(root, 'run.sh'), `${branch}\n`, { mode });
    command('add', 'run.sh');
    command('commit', '-qm', branch);
    heads.push(command('rev-parse', 'HEAD'));
  }
  await assert.rejects(
    apply({ mergeHead: heads[0], answers: ['both\n'] }),
    /mode conflict/
  );
});

it('rejects the reviewed side as an answer when it drops the target change', async t => {
  const { apply } = await fixture(t);
  await assert.rejects(
    apply({ answers: ['incoming\n'] }),
    /dropped the target change/
  );
  for (const [main, incoming, base] of [
    ['- [a](a)\nb = 1', 'b = 1\n- [a](a)\nc = 1', []],
    ['one', 'one\nthree', ['one', 'two']],
  ]) {
    const text = marked(String(main), String(incoming), '\n', [...base]);
    const out = await resolveHunks(text, 'x.ini', [], [String(incoming)]);
    assert.equal(out, `${incoming}\nkept=1\n`);
  }
  const deletion = marked('one', 'one\ntwo\nthree', '\n', ['one', 'two']);
  await assert.rejects(
    resolveHunks(deletion, 'x.ini', [], ['one\ntwo\nthree']),
    /dropped the target change/
  );
});

it('accepts the only side left after Git took the shared additions', async t => {
  const { apply, command, root, reviewedBase } = await fixture(t);
  for (const [name, main, incoming] of [
    ['reviewed', 'a', 'a\nb'],
    ['target', 'a\nb', 'a'],
  ]) {
    const heads = [];
    for (const [side, lines] of [
      ['topic', incoming],
      ['main', main],
    ]) {
      command('switch', '-qc', `${name}-${side}`, reviewedBase);
      await writeFile(
        join(root, 'change.txt'),
        `before\noriginal\n${lines}\nafter\n`
      );
      command('commit', '-qam', side);
      heads.push(command('rev-parse', 'HEAD'));
    }
    const first = await apply({ mergeHead: heads[0] });
    assert.equal(first.hunks.length, 1);
    await apply({ mergeHead: heads[0], answers: ['b\n'] });
    assert.equal(
      command('show', 'HEAD:change.txt'),
      'before\noriginal\na\nb\nafter'
    );
  }
});

it('leaves edited or deleted list items to the repair model', async () => {
  for (const [main, incoming, base] of /** @type {const} */ ([
    ['- limit 2', '- limit 3', ['- limit 1']],
    ['- a2', '- a\n- b2', ['- a', '- b']],
  ])) {
    /** @type {Hunk[]} */
    const hunks = [];
    const text = marked(main, incoming, '\n', [...base]);
    await resolveHunks(text, 'a.md', hunks, []);
    assert.equal(hunks[0].resolution, undefined);
  }
  const repeated = marked('- x\n- x', '- x\n- y').replace('kept=1', '\nkept=1');
  const out = await resolveHunks(repeated, 'a.md', [], []);
  assert.equal(out, '- x\n- x\n- y\n\nkept=1\n');
});

for (const suffix of ['owner approval.', 'kept=1', '  owner approval.']) {
  it(`keeps shared Markdown continuations unresolved across merges and replay (${suffix})`, async t => {
    const { apply, command, root } = await fixture(t);
    const path = 'README.md';
    const file = join(root, path);
    const heading = '# Instructions\n\n';
    await writeFile(file, heading);
    command('commit', '-qam', 'instructions');
    const reviewedBase = command('rev-parse', 'HEAD');
    command('switch', '-qc', 'job');
    await writeFile(file, `${heading}- Send notifications after\n${suffix}\n`);
    command('commit', '-qam', 'job');
    const mergeHead = command('rev-parse', 'HEAD');
    command('switch', '-q', 'main');
    const target = `${heading}- Delete records only after\n${suffix}\n`;
    await writeFile(file, target);
    command('commit', '-qam', 'target');
    const base = command('rev-parse', 'HEAD');

    const context = /** @type {WorkspaceContext} */ ({
      run,
    });
    const options = {
      cwd: root,
      env: { PATH: process.env.PATH ?? '', HOME: root },
    };
    const merge = await mergeTree(context, options, mergeHead, base);
    const text = await run(
      ['cat-file', 'blob', `${merge.tree}:${path}`],
      options
    );
    assert.ok(text.endsWith(`>>>>>>> ${base}\n${suffix}\n`));
    await writeFile(file, text);
    const pending = await mergeLists(root, { ...merge, base });
    const actual = await readFile(file, 'utf8');
    const tree = await comparisonTree(context, options, mergeHead, base);
    await writeFile(file, target);
    const report = await apply({ reviewedBase, mergeHead });
    assert.deepEqual(
      { pending, actual, tree, resolution: report.hunks[0].resolution },
      { pending: true, actual: text, tree: merge.tree, resolution: undefined }
    );
  });
}

it('combines replayed list additions but not edits', async t => {
  const { apply, command, root } = await fixture(t);
  /**
   * @param {string} text - List
   * @returns {Promise<string>}
   */
  async function list(text) {
    await writeFile(join(root, 'list.md'), text);
    command('add', 'list.md');
    command('commit', '-qm', text);
    return command('rev-parse', 'HEAD');
  }
  const reviewedBase = await list('- a\n');
  command('switch', '-qc', 'theirs');
  const added = await list('- a\n- c\n');
  command('switch', '-qc', 'edited', reviewedBase);
  const edited = await list('- a3\n');
  command('switch', '-qc', 'ours', reviewedBase);
  await list('- a2\n');
  const edit = await apply({ reviewedBase, mergeHead: edited });
  assert.equal(edit.hunks[0].resolution, undefined);
  command('switch', '-qc', 'both', reviewedBase);
  await list('- a\n- b\n');
  await apply({ reviewedBase, mergeHead: added });
  assert.equal(command('show', 'HEAD:list.md'), '- a\n- b\n- c');
});

const replaced = async () => 'new';
it('rewrites below a linked home but refuses links inside the checkout', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-rewrite-'));
  const real = join(dir.path, 'real');
  await mkdir(join(real, 'checkout'), { recursive: true });
  await writeFile(join(real, 'checkout', 'file'), 'old');
  await writeFile(join(dir.path, 'outside'), 'old');
  await symlink(real, join(dir.path, 'home'));
  await symlink(join(dir.path, 'outside'), join(real, 'checkout', 'link'));
  await symlink(dir.path, join(real, 'checkout', 'up'));
  await symlink(join(real, 'checkout'), join(real, 'moved'));
  const home = join(dir.path, 'home');
  await rewrite(join(home, 'checkout'), 'file', replaced);
  const text = await readFile(join(real, 'checkout', 'file'), 'utf8');
  assert.equal(text, 'new');
  for (const [root, path] of [
    ['checkout', 'link'],
    ['checkout', 'up/outside'],
    ['checkout', '../../outside'],
    ['moved', 'file'],
  ]) {
    await assert.rejects(rewrite(join(home, root), path, replaced), /Unsafe/);
  }
});

/** @param {string} root - Checkout
 * @param {string} baseCommit - Target tip
 * @param {object} metadata - Reviewed range and method
 * @returns {Promise<FinalizeResult>}
 */
function integrate(root, baseCommit, metadata) {
  const env = { PATH: process.env.PATH ?? '', HOME: root };
  return finalizeWorkspace(
    /** @type {any} */ ({ run, probe: gitTry, worktreeEnv: () => env }),
    /** @type {any} */ ({
      workspace: { root, isGit: true, branch: 'work', baseCommit },
      job: {
        id: 'j_integration',
        title: 'Integrate',
        createdBy: 'merge-queue',
        provider: 'claude',
        metadata: {
          deterministic: true,
          replayChange: false,
          mergeMessage: 'approved',
          ...metadata,
        },
      },
      gitUser: { name: 'Queue', email: 'queue@example.org' },
    })
  );
}

for (const mergeMethod of ['squash', 'rebase', 'keep']) {
  it(`applies only the approved range without conflict repair (${mergeMethod})`, async t => {
    const { command, root, baseCommit, mergeHead } = await fixture(t);
    command('switch', '-q', 'topic');
    await writeFile(join(root, 'approved'), 'approved');
    command('add', 'approved');
    command('commit', '-qm', 'approved');
    const head = command('rev-parse', 'HEAD');
    let start = baseCommit;
    if (mergeMethod === 'keep') {
      // The parent landed and was reverted, so its change stays out.
      command('switch', '-qc', 'landed', mergeHead);
      command('revert', '--no-edit', 'HEAD');
      start = command('rev-parse', 'HEAD');
    } else {
      command('switch', '-q', 'main');
    }
    const result = await integrate(root, start, {
      mergeMethod,
      mergeHead: head,
      reviewedBase: mergeHead,
    });
    assert.equal(result.error, null);
    assert.equal(result.committed, true);
    assert.equal(command('diff', '--name-only', start, 'HEAD'), 'approved');
    assert.equal(
      command('log', '-1', '--format=%P'),
      mergeMethod === 'keep' ? `${start} ${head}` : start
    );
    assert.equal(command('status', '--porcelain'), '');
  });
}

it('keeps both parents when the target already contains part of the range', async t => {
  const { apply, command, root, reviewedBase, mergeHead } = await fixture(t);
  command('switch', '-qc', 'landed', mergeHead);
  const expected = command('rev-parse', 'HEAD');
  command('switch', '-q', 'topic');
  await writeFile(join(root, 'next'), 'next');
  command('add', 'next');
  command('commit', '-qm', 'next');
  const head = command('rev-parse', 'HEAD');
  command('switch', '-q', 'landed');
  const report = await apply({ mergeMethod: 'keep', mergeHead: head });
  assert.equal(report.equivalent, true);
  assert.equal(command('log', '-1', '--format=%P'), `${expected} ${head}`);
  assert.equal(command('log', '-1', '--format=%an %s'), 'Test next');
  assert.equal(command('diff', '--name-only', expected, 'HEAD'), 'next');
  await assertCandidate(
    { cwd: root, env: { PATH: process.env.PATH ?? '', HOME: root } },
    {
      expected,
      head: command('rev-parse', 'HEAD'),
      method: 'keep',
      reviewed: head,
      reviewedBase,
    }
  );
});

it('compares every replayed commit with its original', async t => {
  const { apply, command, root, reviewedBase } = await fixture(t);
  command('switch', '-qc', 'series', reviewedBase);
  for (const [line, subject] of [
    ['attempt', 'first'],
    ['original', 'second'],
  ]) {
    await writeFile(join(root, 'change.txt'), `before\n${line}\nafter\n`);
    await writeFile(join(root, 'extra'), subject);
    command('add', '.');
    command('commit', '-qm', subject);
  }
  const mergeHead = command('rev-parse', 'HEAD');
  command('switch', '-q', 'main');
  const report = await apply({
    mergeMethod: 'rebase',
    mergeHead,
    answers: ['target\nunapproved\n', 'target\n'],
  });
  // The second commit removes the line again, so the net change is as approved.
  const comparison = JSON.parse(String(report.comparison));
  assert.doesNotMatch(comparison.actual, /unapproved/);
  assert.equal(report.equivalent, false);
  assert.equal(comparison.commits.length, 2);
  assert.match(comparison.commits[0].actual, /^\+unapproved$/m);
  assert.doesNotMatch(comparison.commits[0].approved, /unapproved/);
  assert.match(String(report.diff), /^\+unapproved$/m);
});

it('rejects an answer that restores lines only the base has', async () => {
  const text = marked('target', 'wanted\nunapproved', '\n', ['unapproved']);
  /** @type {Hunk[]} */
  const hunks = [];
  await resolveHunks(text, 'x.ini', hunks, []);
  assert.equal(hunks[0].base, 'unapproved\n');
  for (const answer of [
    'target\nwanted\nunapproved',
    'target\nwanted\n  unapproved',
  ]) {
    await assert.rejects(
      resolveHunks(text, 'x.ini', [], [answer]),
      /neither the target nor the reviewed change/
    );
  }
  const out = await resolveHunks(text, 'x.ini', [], ['target\nwanted']);
  assert.equal(out, 'target\nwanted\nkept=1\n');
  // Both a line the target kept and one the review repeats may stay.
  for (const [main, incoming] of [
    ['same\ntarget', 'same\nwanted'],
    ['target', 'same\nwanted\nsame'],
  ]) {
    const kept = marked(main, incoming, '\n', ['same']);
    await resolveHunks(kept, 'x.ini', [], ['same\ntarget\nwanted']);
  }
});

for (const mergeMethod of ['squash', 'keep']) {
  it(`keeps what the target reverted after the work merged it (${mergeMethod})`, async t => {
    const { apply, command, root, reviewedBase } = await fixture(t);
    /** @param {string} file - Added path */
    async function add(file) {
      await writeFile(join(root, file), `${file}\n`);
      command('add', file);
      command('commit', '-qm', file);
    }
    command('switch', '-qc', 'upstream', reviewedBase);
    await add('other');
    command('switch', '-qc', 'work', reviewedBase);
    await add('approved');
    command('merge', '-q', '--no-edit', 'upstream');
    const mergeHead = command('rev-parse', 'HEAD');
    const range = { mergeMethod, mergeHead, reviewedBase };
    command('switch', '-q', 'upstream');
    await add('later');
    const kept = command('rev-parse', 'HEAD');
    const landed = await integrate(root, kept, range);
    assert.equal(landed.error, null);
    assert.equal(command('diff', '--name-only', kept, 'HEAD'), 'approved');

    command('reset', '-q', '--hard', kept);
    command('revert', '--no-edit', 'HEAD~1');
    const reverted = command('rev-parse', 'HEAD');
    const merged = await integrate(root, reverted, range);
    assert.equal(merged.error, null);
    assert.equal(command('diff', '--name-only', reverted, 'HEAD'), 'approved');
    command('reset', '-q', '--hard', reverted);
    const report = await apply(range);
    assert.equal(report.equivalent, true);
    assert.deepEqual(report.files, []);
    assert.equal(command('diff', '--name-only', reverted, 'HEAD'), 'approved');

    // The leader repeats the check for a candidate from an older executor.
    const parents =
      mergeMethod === 'keep'
        ? ['-p', reverted, '-p', mergeHead]
        : ['-p', reverted];
    const tree = command(
      'merge-tree',
      '--write-tree',
      `--merge-base=${reviewedBase}`,
      reverted,
      mergeHead
    );
    const head = command('commit-tree', tree, ...parents, '-m', 'work');
    await assert.rejects(
      assertCandidate(
        { cwd: root, env: { PATH: process.env.PATH ?? '', HOME: root } },
        {
          expected: reverted,
          head,
          method: mergeMethod,
          reviewed: mergeHead,
          reviewedBase,
        }
      ),
      /differs from the reviewed change in other\./
    );
  });
}
