import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { commitMessage } from '#executor/finalize.mjs';
import { generateSshKey, keyTools } from '#git/keys.mjs';
import { requiredContexts } from '#git/required-ci.mjs';
import { changes, finish, setup } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

import { lab, settle } from './queue-lab.mjs';
import { failed, repairs } from './repair-lab.mjs';

const subject = 'style(dashboard): align controls';

it('uses the work subject for nested fix and refresh rounds', async () => {
  const job = {
    id: 'j',
    provider: 'codex',
    title: `Refresh base for Review Fix ${subject}`,
  };
  const message = await commitMessage({ job });
  assert.equal(message, `${subject}\n\nVespiary-Job: j`);
});

it('inherits the parent subject when the fix round leaves no message', async () => {
  await using t = await createTestServices();
  await setup(t, {}, 'topic', { title: subject });
  const { reviews, queue } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  const [job] = await queue.list();
  assert.equal(job.title, `Fix ${subject}`);
  const message = await commitMessage({ job });
  assert.equal(message, `${subject}\n\nVespiary-Job: ${job.id}`);
});

for (const [mergeMethod, conflicts] of /** @type {const} */ ([
  ['rebase', true],
  ['rebase', false],
  ['squash', true],
  ['squash', false],
])) {
  it(`rewords generated subjects before checks during ${mergeMethod} (conflicts ${conflicts})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, {
      mergeMethod,
      conflicts,
      checks: [['npm', 'test']],
    });
    const base = await repo.work('rev-parse', 'HEAD');
    await repo.commit('Fix personal wording\n\nVespiary-Job: j_forged', {
      personal: 'text',
    });
    const item = await repo.submit(
      base,
      undefined,
      undefined,
      `Fix ${subject}\n\nBody`
    );
    await repo.review(item);
    /** @type {string[]} */
    const checked = [];
    repo.hooks.check = async ref => {
      const title = await repo.run('show', '-s', '--format=%s', ref);
      checked.push(title);
      return 'ok';
    };
    const { entry } = await repo.drain(item.id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.deepEqual(checked, [subject]);
    const message = await repo.run('show', '-s', '--format=%B', 'main');
    const owner =
      !conflicts && mergeMethod === 'squash' ? entry.integration : item.id;
    assert.equal(message, `${subject}\n\nBody\n\nVespiary-Job: ${owner}`);
    if (mergeMethod === 'rebase') {
      const personal = await repo.run('show', '-s', '--format=%s', 'main^');
      assert.equal(personal, 'Fix personal wording');
    }
  });
}

it('rebuilds a failed message check once without a repair agent', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {
    requireSignature: true,
    checks: [['npm', 'run', 'commitlint']],
    gateRepairAttempts: 2,
  });
  const base = await repo.work('rev-parse', 'HEAD');
  const pair = await generateSshKey(keyTools(), 'project');
  const file = join(t.paths.home, 'project');
  await writeFile(file, pair.privateKey, { mode: 0o600 });
  await t.services.settings.update('executor', {
    signing: { publicKey: pair.publicKey },
  });
  repo.hooks.signing = [
    ['gpg.format', 'ssh'],
    ['user.signingkey', file],
    ['commit.gpgsign', 'true'],
  ];
  const item = await repo.submit(base, undefined, undefined, 'plain work');
  await repo.review(item);
  repo.hooks.check = async ref => {
    const title = await repo.run('show', '-s', '--format=%s', ref);
    return ref === base || title === 'fix: plain work' ? 'ok' : failed;
  };
  const { entry } = await repo.drain(item.id);
  const attempts = await repairs(repo);
  assert.equal(attempts.length, 0);
  assert.equal(entry.state, 'landed', entry.reason);
  assert.notEqual(entry.candidate, item.head);
  assert.equal(entry.checkedHead, entry.candidate);
});

it('keeps a personal message unchanged and stops after one retry', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {
    checks: [['npm', 'run', 'commitlint']],
    gateRepairAttempts: 2,
    queueFixOnFailure: true,
  });
  const base = await repo.work('rev-parse', 'HEAD');
  await repo.commit('Fix my wording', { file: 'work' });
  const item = await repo.submit(base);
  await repo.review(item);
  let checked = 0;
  repo.hooks.check = async ref => {
    if (ref === base) {
      return 'ok';
    }
    checked++;
    assert.equal(ref, item.head);
    return failed;
  };
  const { entry } = await repo.drain(item.id);
  assert.equal(checked, 2);
  assert.equal(entry.state, 'failed');
  assert.equal(entry.fix, undefined);
  const attempts = await repairs(repo);
  assert.equal(attempts.length, 0);
});

it('rebuilds after the host rejects only commit messages and verifies the new tip', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {});
  const base = await repo.work('rev-parse', 'HEAD');
  const item = await repo.submit(base, undefined, undefined, 'plain work');
  await repo.review(item);
  const name = 'Commit messages';
  repo.hooks.required = async sha =>
    requiredContexts(
      async path => {
        if (path.startsWith('branches/')) {
          return { checks: [{ context: name, app_id: 7 }] };
        }
        if (path.startsWith('rules/')) {
          return [];
        }
        if (path.includes('/status?')) {
          return { statuses: [] };
        }
        const title = await repo.run('show', '-s', '--format=%s', sha);
        const conclusion = title === 'fix: plain work' ? 'success' : 'failure';
        return { check_runs: [{ name, app: { id: 7 }, conclusion }] };
      },
      'main',
      sha,
      true
    );
  const { entry } = await repo.drain(item.id);
  assert.equal(entry.state, 'landed', entry.reason);
  assert.notEqual(entry.candidate, item.head);
  assert.equal(entry.decisionRef, undefined);
});

it('keeps the approved subject when folding a code repair into a legacy fix', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {
    checks: [['npm', 'test']],
    gateRepairAttempts: 1,
  });
  const base = await repo.work('rev-parse', 'HEAD');
  const item = await repo.submit(base, undefined, undefined, `Fix ${subject}`);
  await repo.review(item);
  repo.hooks.check = async ref => {
    const files = await repo.run('ls-tree', '--name-only', ref);
    return files === 'change' ? failed : 'ok';
  };
  repo.hooks.repair = async () => {
    await writeFile(join(repo.root, 'fix'), 'repaired');
  };
  await settle(repo);
  const [repair] = await repairs(repo);
  const tip = await repo.run('rev-parse', 'main');
  assert.equal(tip, repair.metadata.commit);
  const message = await repo.run('show', '-s', '--format=%B', tip);
  assert.equal(message, `${subject}\n\nVespiary-Job: ${item.id}`);
});

it('keeps a title that begins with a label word where subjects are free', async () => {
  const job = { id: 'j', provider: 'codex', title: 'Fix the login form' };
  const kept = await commitMessage({ job });
  assert.equal(kept, 'Fix the login form\n\nVespiary-Job: j');
  const typed = await commitMessage({ job, typed: true });
  assert.equal(typed, 'fix: the login form\n\nVespiary-Job: j');
});
