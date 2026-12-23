import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';

import { probeSandbox } from '../sandbox-probe.mjs';

/** A job runs the commands of `MOVE` and ends. A reviewer answers with the
 * instructions it was handed. */
const CLI = `#!/usr/bin/env node
const { execSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
if (process.argv[2] === '--version') { console.log('9.9.9'); process.exit(); }
if (process.argv[2] === 'auth') { console.log('{"loggedIn":true}'); process.exit(); }
const handed = process.argv.filter((_, i, all) => all[i - 1] === '--append-system-prompt-file');
let result = handed.map(file => readFileSync(file, 'utf8')).join() || 'none';
if (!process.cwd().endsWith('/export')) { execSync(process.env.MOVE); result = 'moved'; }
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, session_id: 's' }));
`;

const RULES = 'rules of the project';
const DEFAULT = 'refs/remotes/origin/main';
const WORK = 'refs/remotes/origin/job';

/** What the host says decides, whatever a job left in the clone.
 * @type {{name:string,branch?:string,move:string,wanted:string,renamed?:boolean}[]} */
const cases = [
  {
    name: 'the project names no default branch, and the one of the host is a link to the work',
    move: `git symbolic-ref refs/remotes/origin/HEAD ${WORK}`,
    wanted: 'none',
  },
  {
    name: 'the default branch of the host is a link to the work',
    branch: 'main',
    move: `git symbolic-ref refs/remotes/origin/HEAD ${WORK}`,
    wanted: RULES,
  },
  {
    name: 'the default branch was moved to the work',
    branch: 'main',
    move: `git update-ref ${DEFAULT} ${WORK}`,
    wanted: RULES,
  },
  {
    name: 'the default branch is a link to the work',
    branch: 'main',
    move: `git update-ref refs/heads/mine ${WORK} && git symbolic-ref ${DEFAULT} refs/heads/mine`,
    wanted: RULES,
  },
  {
    name: 'the default branch is a link to nothing, and a branch has its full name',
    branch: 'main',
    move: `git update-ref refs/heads/${DEFAULT} ${WORK} && git symbolic-ref ${DEFAULT} refs/heads/none`,
    wanted: RULES,
  },
  {
    name: 'the host renamed the default branch, and the work is on one below its old name',
    branch: 'main',
    move: 'true',
    wanted: 'none',
    renamed: true,
  },
];

for (const { name, branch, move, wanted, renamed } of cases) {
  it(`hands a reviewer no instructions of the work: ${name}`, async t => {
    const probe = await probeSandbox(process.env);
    if (probe.code !== 0) {
      assert.notEqual(process.env.VESPIARY_REQUIRE_REVIEW_SANDBOX, '1');
      t.skip(probe.stderr || 'Bubblewrap user namespace probe failed');
      return;
    }
    const h = await createExecutorHarness();
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    const source = await createSourceRepo();
    h.track(source);
    /** @param {string} text - What CLAUDE.md says now */
    const commit = async text => {
      await writeFile(join(source, 'CLAUDE.md'), text);
      git(source, ['add', '-A']);
      git(source, ['commit', '-qm', text]);
    };
    await commit(RULES);
    const base = renamed ? 'trunk' : 'main';
    git(source, ['branch', '-m', base]);
    git(source, ['checkout', '-q', '-b', renamed ? 'main/work' : 'job']);
    await commit('from the work');
    const head = git(source, ['rev-parse', 'HEAD']);
    git(source, ['checkout', '-q', base]);
    const command = join(h.paths.home, 'cli');
    await writeFile(command, CLI, { mode: 0o700 });
    await h.services.settings.update('providers', {
      claude: { command, env: { MOVE: move } },
    });
    await h.services.projects.create({
      name: 'site',
      sourceKind: 'git',
      source: `file://${source}`,
      ...(branch && { defaultBranch: branch }),
    });
    const { queue, jobs } = h.services;
    const actor = { by: 'test' };
    const input = {
      project: 'site',
      title: 'work',
      prompt: 'do it',
      provider: /** @type {const} */ ('claude'),
      ...(renamed && { baseRef: base }),
    };
    /** @param {string} id - Job to wait for
     * @returns {Promise<string>} What it said */
    const said = async id => {
      const done = await waitForState(h.services, id, [
        'succeeded',
        'failed',
        'parked',
      ]);
      assert.equal(done.state, 'succeeded', done.error ?? '');
      const text = await jobs.readResult(id);
      return String(text).trim();
    };
    const work = await queue.enqueue(
      { ...input, metadata: { commit: head } },
      actor
    );
    await queue.cancel(work.id, actor);
    const other = await queue.enqueue(input, actor);
    await executor.start();
    const moved = await said(other.id);
    assert.equal(moved, 'moved');
    const review = await queue.enqueue(
      { ...input, kind: 'review', mode: 'ro', parentId: work.id },
      actor
    );
    const handed = await said(review.id);
    assert.equal(handed, wanted);
  });
}
