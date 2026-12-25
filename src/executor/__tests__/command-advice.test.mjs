import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { scrubText } from '#core/scrub.mjs';
import { homeProblems } from '#src/start-checks.mjs';
import { readText } from '#test/repo.mjs';

import { OWN_GIT } from '../constants.mjs';
import { pushJob } from '../push-job.mjs';

/**
 * What no message gives a person for a place that jobs write: Git with a
 * folder, or a delete, move, chmod or chown with a path.
 */
const READY =
  /\bgit (?:-C|push|fetch|config|switch|checkout)\b|\b(?:rm|mv|chmod|chown)\b(?: -\w+)* \S*\//;

/** A word to remove something that does not say who does it and when. */
const UNTIMED =
  /(?<!must |must change or )\b(?:delete (?:it|that|them(?! by hand)|those|the link)\b|remove (?:it|that|those)\b|Remove that\b|move it away)|by hand, look|Run chmod/;

describe('advice for places that jobs write', () => {
  it('sends a push to the node with the commit, through Vespiary', async () => {
    const commit = 'a'.repeat(40);
    const job = {
      id: 'j_one',
      state: 'succeeded',
      mode: 'rw',
      branch: 'vespiary/j_one',
      leaseNode: 'n_other',
      metadata: { commit, commits: 1, pushed: false },
    };
    const ctx = /** @type {any} */ ({
      nodeId: 'n_self',
      services: { jobs: { get: async () => job } },
    });
    await assert.rejects(pushJob(ctx, job.id), error => {
      const { message } = /** @type {Error} */ (error);
      assert.equal(
        message,
        'node n_other ran this job and has its commit: use Push again or vespiary jobs push there, or run the job again if that node is a satellite'
      );
      assert.doesNotMatch(message, READY);
      return true;
    });
  });

  it('gives no command with the path of a file another user left in the home', () => {
    const theirs = "/home/vespiary/.config/$(x) 'y'";
    const [problem = ''] = homeProblems({
      foreign: [theirs],
      failed: [],
      toJobs: [],
      changed: [],
    });
    assert.ok(problem.includes(theirs), 'the alert names the file');
    assert.match(
      problem,
      /Look at each one with ls -ld\. While no job runs, the owner of this server must give each one that is theirs to \S+, and remove each one that nobody knows, as root\.$/
    );
    assert.doesNotMatch(problem, READY);
    const [open = ''] = homeProblems({
      foreign: [],
      failed: ['/home/vespiary/.npm'],
      toJobs: [],
      changed: [],
    });
    assert.doesNotMatch(open, READY);
    assert.match(open, /While no job runs, \S+ must take that write access/);
  });

  it('tells nobody to delete or move a path where jobs write', async () => {
    const sources = await readdir(new URL('..', import.meta.url), {
      recursive: true,
    });
    const files = sources
      .filter(name => name.endsWith('.mjs') && !name.includes('__tests__'))
      .map(name => `src/executor/${name}`);
    for (const file of [
      ...files,
      'src/core/cgroup-stats.mjs',
      'src/core/proc.mjs',
      'src/core/process-tree.mjs',
      'src/start-checks.mjs',
    ]) {
      const text = await readText(file);
      const messages = text
        .split('\n')
        .filter(line => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
        .join('\n');
      assert.doesNotMatch(messages, UNTIMED, file);
    }
  });

  it('names a docs section that is there and says when its commands are safe', async () => {
    // The package does not hold the docs, so a message needs the whole address,
    // and an alert keeps no more of it than this.
    assert.equal(scrubText(OWN_GIT, Infinity), OWN_GIT);
    const [, title = '', file = ''] =
      /^"(.+)" in https:\/\/github\.com\/ovflowd\/vespiary\/blob\/main\/(\S+)$/.exec(
        OWN_GIT
      ) ?? [];
    const docs = await readText(file);
    const [, rest = ''] = docs.split(
      '### Your own commands where jobs write\n'
    );
    const [section = ''] = rest.split('\n## ');
    assert.equal(title, 'Your own commands where jobs write');
    assert.match(section, /Run Git\s+there only while all of this holds/);
    for (const action of [
      'vespiary jobs push <id>',
      'vespiary queue again <id>',
      'vespiary janitor run',
    ]) {
      assert.ok(section.includes(action), action);
    }
    // No command there names a place under Vespiary's own folder.
    assert.doesNotMatch(section, /git -C|(?:worktrees|repos|jobs)\/\S* *$/m);
  });

  it('has an owner look for what a job can add to a Git folder before any fetch', async () => {
    const docs = await readText('docs/security.md');
    const [, rest = ''] = docs.split(
      '### Your own commands where jobs write\n'
    );
    const [section = ''] = rest.split('\n## ');
    // A job can add both to a Git folder, and Git run by hand acts on them.
    assert.match(section, /no `\.git\/config\.worktree` that is not yours/);
    assert.match(section, /`find \.git -type l` lists the links/);
    assert.match(section, /no `\.git\/objects\/info\/alternates`/);
    assert.match(section, /No job runs on that machine, of any project/);
    assert.match(section, /Vespiary's clone, no check makes Git safe/);
    const commands = section
      .split('\n')
      .filter(line => line.startsWith('git '));
    assert.equal(commands[0], 'git config --unset extensions.worktreeConfig');
    assert.match(section, /is on, run only the first one, which turns it off/);
    for (const fetch of commands.filter(line => line.startsWith('git fetch'))) {
      assert.match(fetch, / --no-recurse-submodules /);
    }
  });

  it('keeps a recursive chown as root from what jobs made', async () => {
    const docs = await readText('docs/deployment/bare-metal.md');
    const lines = docs.split('\n').filter(line => /^chown\b.* -R\b/.test(line));
    assert.ok(lines.length > 0);
    assert.match(docs, /^systemctl stop .* 'vespiary-agent@\*'\nmv /m);
    for (const line of lines) {
      assert.match(line, /^chown -R --from=root /);
    }
  });
});
