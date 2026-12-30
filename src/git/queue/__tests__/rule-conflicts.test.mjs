import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { openConflicts } from '#executor/conflict-hunks.mjs';
import { git } from '#executor/git.mjs';
import { comparisonTree, mergeLists } from '#executor/merge-lists.mjs';
import { mergeTree } from '#executor/merge-work.mjs';
import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { lanes } from '../merge.mjs';
import { processProject } from '../processor.mjs';
import { lab } from './queue-lab.mjs';
import { workers } from './repair-lab.mjs';
/** @import {Lab} from './queue-lab.mjs' */
/** @import {Run} from '#executor/conflict-hunks.mjs' */
/** @import {WorkspaceContext} from '#executor/types.d.ts' */

const intro = '# Changelog\n\n## Unreleased\n\n- Old entry\n';
const older = '\n## 0.1.0\n\n- First release\n';
const ours = '- Work entry that goes on\n  in a second line\n';
const theirs = '- Target entry that goes on\n  in a second line, too\n';

/** Approved work and a target that both add to the end of the same files.
 * @param {Lab} repo - Checkout
 * @param {Record<string,string>} code - Another file of the work
 * @param {Record<string,string>} later - The same file on the target
 * @param {{edit?:boolean,initial?:Record<string,string>,followup?:Record<string,string>}} [options] - Other shared files, conflicts and a second reviewed commit
 * @returns {Promise<string>}
 */
async function bothSides(
  repo,
  code = {},
  later = {},
  { edit = false, initial = {}, followup } = {}
) {
  const { commit, work, publish, submit, review } = repo;
  const a = "import a from 'a';\n";
  const b = "import b from 'b';\n";
  const start = await commit('start', {
    'CHANGELOG.md': intro + older,
    'code.mjs': 'one\n',
    'imports.mjs': '',
    ...initial,
  });
  await publish('HEAD');
  await commit('approved', {
    'CHANGELOG.md': intro + ours + older,
    ...code,
    ...(edit && { 'imports.mjs': a + b }),
  });
  if (followup) {
    await commit('approved follow-up', followup);
  }
  const item = await submit(start);
  await review(item);
  await work('switch', '-qC', 'target', start);
  await commit('target', {
    'CHANGELOG.md': intro + theirs + older,
    ...later,
    ...(edit && { 'imports.mjs': b + a }),
  });
  await publish('HEAD');
  return item.id;
}

for (const [context, prefix, suffix] of [
  ['backtick fence', '```yaml\n', '```\n'],
  ['tilde fence', '~~~~yaml\n~~~\n', '~~~~\n'],
  ['HTML block', '<!--\n', '-->\n'],
  ['YAML front matter', '---\nroutes:\n', '---\n'],
]) {
  it(`requires lightweight review for list-shaped additions in a ${context}`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { mergeMethod: 'squash' });
    const guide = '- path: /reports/public\n  allow: true\n';
    const incoming = '- path: /reports/private\n  allow: false\n';
    const target = '- path: /reports/*\n  allow: true\n';
    const wrap = (/** @type {string} */ extra) => ({
      'guide.md': prefix + guide + extra + suffix,
    });
    const id = await bothSides(repo, wrap(incoming), wrap(target), {
      initial: wrap(''),
    });
    const { entry, reviews } = await repo.drain(id, { verdict: 'BLOCKER' });
    assert.equal(reviews, 1, entry.reason);
    assert.equal(entry.state, 'failed');
    const actual = await repo.run('show', 'main:guide.md');
    assert.equal(`${actual}\n`, wrap(target)['guide.md']);
  });
}

for (const [
  label,
  prefix,
  targetEntry,
  workEntry,
  needsReview,
  [baseTail, targetTail, workTail] = ['', '', ''],
  mergeMethod = 'squash',
] of /** @type {const} */ ([
  [
    'shared link destinations',
    '',
    '- [Old][setup]\n\n  [setup]: /old-setup\n',
    '- [New][setup]\n\n  [SETUP]: /new-setup\n',
    true,
  ],
  [
    'shared image titles',
    '',
    '- ![Old][logo]\n\n  [logo]: /logo.svg "old"\n',
    '- ![New][logo]\n\n  [logo]: /logo.svg "new"\n',
    true,
  ],
  [
    'shadowed definitions',
    '[setup]: /original\n\n',
    '- [Old][setup]\n\n  [setup]: /old-setup\n',
    '- [New][setup]\n\n  [setup]: /new-setup\n',
    true,
  ],
  [
    'unchanged shared definition',
    '[setup]: /original\n\n',
    '- [Old][setup]\n',
    '- [New][setup]\n',
    false,
  ],
  [
    'an outside-hunk reviewed link changing from /approved-setup to /target-setup',
    '',
    '- Target note\n',
    '- [Setup guide][setup]\n',
    true,
    [
      `${older}\n[setup]: /approved-setup\n`,
      `${older}\n[setup]: /target-setup\n`,
      `${older}\n[setup]: /approved-setup\n`,
    ],
  ],
  [
    'an outside-hunk target image title changing from "target" to "reviewed"',
    '',
    '- ![Target logo][logo]\n',
    '- Work note\n',
    true,
    [
      `${older}\n[logo]: /logo.svg "target"\n`,
      `${older}\n[logo]: /logo.svg "target"\n`,
      `${older}\n[logo]: /logo.svg "reviewed"\n`,
    ],
  ],
  [
    'an outside-hunk unused definition changing from /old to /new',
    '',
    '- Target note\n',
    '- [Setup guide][setup]\n',
    false,
    [
      `${older}\n[setup]: /setup\n[unused]: /old\n`,
      `${older}\n[setup]: /setup\n[unused]: /new\n`,
      `${older}\n[setup]: /setup\n[unused]: /old\n`,
    ],
  ],
  [
    'an outside-hunk target link changing from /target to /reviewed in a later rebased commit',
    '',
    '- [Target guide][guide]\n',
    '- Work note\n',
    true,
    [
      `${older}\n[guide]: /target\n`,
      `${older}\n[guide]: /target\n`,
      `${older}\n[guide]: /reviewed\n`,
    ],
    'rebase',
  ],
])) {
  it(`verifies Markdown list merges with ${label}`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { mergeMethod });
    const path = 'guide.md';
    const guide = `${prefix}- Existing\n`;
    const id = await bothSides(
      repo,
      {
        [path]:
          guide + workEntry + (mergeMethod === 'rebase' ? baseTail : workTail),
      },
      { [path]: guide + targetEntry + targetTail },
      {
        initial: { [path]: guide + baseTail },
        followup:
          mergeMethod === 'rebase'
            ? { [path]: guide + workEntry + workTail }
            : undefined,
      }
    );
    const target = await repo.work('rev-parse', 'HEAD');
    const head = await repo.work('rev-parse', '@{-1}');
    const { entry, reviews } = await repo.drain(id, { verdict: 'BLOCKER' });
    assert.equal(reviews, needsReview ? 1 : 0, entry.reason ?? label);
    assert.equal(entry.state, needsReview ? 'failed' : 'landed', entry.reason);
    const landed = await repo.run('show', `main:${path}`);
    const combined = guide + targetEntry + workEntry + targetTail;
    assert.equal(
      `${landed}\n`,
      needsReview ? guide + targetEntry + targetTail : combined
    );

    const options = {
      cwd: repo.root,
      env: { PATH: process.env.PATH ?? '', HOME: t.paths.home },
    };
    /** @type {Run} */
    const run = (args, input) => git(args, { ...options, input });
    const context = /** @type {WorkspaceContext} */ ({ run: git });
    const open = await openConflicts(run, target, head);
    assert.deepEqual(open, needsReview ? [path] : []);
    const marked = await mergeTree(context, options, head, target);
    const original = await run(['cat-file', 'blob', `${marked.tree}:${path}`]);
    assert.match(original, /^<<<<<<< /m);
    const tree = await comparisonTree(context, options, head, target);
    const compared = await run(['cat-file', 'blob', `${tree}:${path}`]);
    assert.equal(compared, needsReview ? original : combined);
    const file = join(repo.root, path);
    await writeFile(file, original);
    const pending = await mergeLists(context, options, {
      entries: marked.entries.filter(line => line.endsWith(`\t${path}`)),
      base: target,
    });
    assert.equal(pending, needsReview);
    const resolved = await readFile(file, 'utf8');
    assert.equal(resolved, needsReview ? original : combined);
  });
}

for (const mergeMethod of ['squash', 'rebase', 'keep']) {
  it(`lands exact list additions without a model (${mergeMethod})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { mergeMethod });
    const id = await bothSides(repo, { 'new.mjs': 'new\n' });
    const { entry, reviews } = await repo.drain(id);
    assert.equal(reviews, 0, entry.reason);
    assert.equal(entry.state, 'landed', entry.reason);
    const log = await repo.run('show', 'main:CHANGELOG.md');
    assert.equal(`${log}\n`, intro + theirs + ours + older);
  });

  for (const verdict of ['APPROVED', 'BLOCKER']) {
    it(`reviews list conflicts alongside an import conflict (${mergeMethod}, ${verdict})`, async () => {
      await using t = await createTestServices();
      const repo = await lab(t, { mergeMethod });
      const id = await bothSides(
        repo,
        { 'new.mjs': 'new\n' },
        {},
        { edit: true }
      );
      const { entry, reviews } = await repo.drain(id, { verdict });
      assert.equal(reviews, 1, entry.reason);
      const log = await repo.run('show', 'main:CHANGELOG.md');
      if (verdict === 'BLOCKER') {
        assert.equal(entry.state, 'failed');
        assert.match(String(entry.reason), /rejected the result in CHANGELOG/);
        assert.equal(`${log}\n`, intro + theirs + older);
        return;
      }
      assert.equal(entry.state, 'landed', entry.reason);
      assert.equal(`${log}\n`, intro + theirs + ours + older);
      const { approved, target, actual } = JSON.parse(
        String(entry.repair?.report.comparison)
      );
      assert.match(approved, /^\+- Work entry/m);
      assert.match(target, /^\+- Target entry/m);
      assert.match(actual, /^\+- Work entry/m);
      assert.doesNotMatch(approved + target + actual, /new\.mjs/);
    });
  }
}

it('waits for a free slot instead of dropping the review', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks: [['npm', 'test']] });
  const { ctx, p } = repo;
  const id = await bothSides(repo, {}, {}, { edit: true });
  await processProject(ctx, p);
  await repo.serve();
  await processProject(ctx, p);
  const jobs = await workers(repo);
  assert.match(String(jobs.at(-1)?.title), /^Lightweight review/);
  // Other jobs keep every agent busy for a while.
  t.clock.advance(10 * 60000);
  await processProject(ctx, p);
  const { entry } = await repo.drain(id, { verdict: 'APPROVED' });
  assert.equal(entry.state, 'landed', entry.reason);
});

it('names the files and the way on if only an agent could resolve a conflict', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { parkStoppedConflicts: true });
  const { ctx, p, commit, publish } = repo;
  const id = await bothSides(
    repo,
    { 'code.mjs': 'work\n' },
    { 'code.mjs': 'target\n' }
  );
  /**
   * Whether the queue says that another try changes nothing.
   * @returns {Promise<boolean | undefined>}
   */
  const settled = async () => {
    await processProject(ctx, p);
    const [lane] = await lanes(ctx);
    return lane.entries.find(e => e.id === id)?.unchanged;
  };
  const { entry, reviews } = await repo.drain(id);
  assert.equal(entry.state, 'failed');
  assert.match(
    String(entry.reason),
    /^Conflicts with main in code\.mjs\. Queue fix starts a job that resolves them\.$/
  );
  assert.equal(reviews, 0);
  const jobs = await workers(repo);
  assert.ok(jobs.every(job => !job.metadata.hunkOnly));
  let same = await settled();
  assert.equal(same, true);
  // The fix must see the target, wherever the work itself started.
  await t.store.run('UPDATE jobs SET base_ref=? WHERE id=?', ['parent', id]);
  await control(ctx, { action: 'fix', id }, 'owner', true);
  const [{ entries }] = await lanes(ctx);
  const fix = await t.services.jobs.get(String(entries[0].fix));
  assert.equal(fix.baseRef, 'main');
  // The approved work stays while its fix runs, and goes on without it.
  await processProject(ctx, p);
  const retry = { action: /** @type {const} */ ('retry'), id };
  await assert.rejects(control(ctx, retry, 'owner', true), /fix round/);
  await t.services.queue.cancel(fix.id, { by: 'owner' });

  // Another target or other settings can change the outcome.
  await commit('later', { later: 'later\n' });
  await publish('HEAD');
  same = await settled();
  assert.equal(same, false);
  await control(ctx, retry, 'owner', true);
  await repo.drain(id);
  same = await settled();
  assert.equal(same, true);
  await t.services.projects.update(p.id, {
    providerOverrides: {
      ...p.providerOverrides,
      mergeQueue: { maxRepairAttempts: 1 },
    },
  });
  same = await settled();
  assert.equal(same, false);
});

for (const [cause, policy, replies] of /** @type {const} */ ([
  ['a review without a verdict', {}, { verdict: 'I cannot tell' }],
  [
    'agents without a usable answer',
    {
      checks: [['npm', 'test']],
      maxRepairAttempts: 1,
      repairModels: ['claude', 'codex'],
    },
    {},
  ],
])) {
  it(`offers another try after ${cause}`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, policy);
    const agents = 'checks' in policy;
    const id = await bothSides(
      repo,
      agents ? { 'code.mjs': 'work\n' } : {},
      agents ? { 'code.mjs': 'target\n' } : {},
      { edit: true }
    );
    const { entry } = await repo.drain(id, replies);
    assert.equal(entry.state, 'failed');
    assert.match(
      String(entry.reason),
      agents ? /attempts exhausted/ : /gave no verdict/
    );
    await processProject(repo.ctx, repo.p);
    const [lane] = await lanes(repo.ctx);
    assert.equal(lane.entries.find(e => e.id === id)?.unchanged, false);
  });
}
