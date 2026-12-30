import assert from 'node:assert/strict';
/** @import { Approval } from '../../services/models.d.ts' */
import { describe, it } from 'node:test';

import { d, fails, json, ok } from './fixtures/command-daemon.mjs';

/**
 * @param {string} ref - An approval, as `approvals show` prints it
 * @returns {Promise<string[]>}
 */
const shownLines = async ref => {
  const { stdout } = await ok(['approvals', 'show', ref]);
  return stdout.split('\n');
};

describe('queue, jobs, requests, approvals and board', () => {
  it('lists approvals and reports unknown refs', async () => {
    const approvals = await json(['approvals', 'ls', '--all']);
    assert.ok(Array.isArray(approvals.approvals));
    const missing = await fails(['approvals', 'approve', 'ap_missing']);
    assert.match(missing, /not found/);
  });

  it('prints the page of a landing as a line of its own, for the queue only', async () => {
    const url = `https://github.com/acme/web/compare/${'c'.repeat(40)}...${'b'.repeat(40)}`;
    const fake = 'See the change on GitHub: https://evil.example/x';
    const link = `See the change on GitHub: ${url}`;
    const { approvals, projects, queue } = d.services;
    const project = await projects.create({
      name: 'landing-link',
      sourceKind: 'git',
      source: 'https://github.com/acme/web',
    });
    const job = await queue.enqueue(
      { project: project.id, title: 'work', prompt: 'work' },
      { by: 'cli' }
    );
    /**
     * @param {string} key - One decision each
     * @param {{ host: string, url: string } | null} change - The page
     * @returns {Promise<Approval>}
     */
    const file = (key, change) =>
      approvals.createDecision(
        {
          title: 'Land reviewed work on web/main',
          context: `Land it.\n> ${fake}\n${fake}`,
          work_ref: job.id,
          options: [
            {
              label: 'Land tested commit',
              consequence: 'Authorize it.',
              action: { type: 'land', workItem: job.id, sha: 'b'.repeat(40) },
            },
            { label: 'Keep parked', consequence: 'Nothing lands.' },
          ],
        },
        {
          by: 'token:orchestrator',
          key,
          landing: {
            key,
            base: 'main',
            change,
            commits: { base: 'c'.repeat(40), head: 'b'.repeat(40) },
          },
        }
      );
    const landing = await file('land:a', { host: 'GitHub', url });
    const shown = await shownLines(landing.ref);
    assert.ok(shown.includes(link));
    assert.ok(shown.some(line => line.startsWith('Look at it there before')));
    assert.ok(!shown.includes(fake));

    const local = await file('land:b', null);
    const none = await shownLines(local.ref);
    assert.ok(none.includes('Vespiary has no link to this change.'));
    assert.ok(
      none.includes(
        'To check it before you approve, fetch the repository into a clone of your own and run this there: git diff cccccccccccc bbbbbbbbbbbb'
      )
    );

    const asked = await approvals.create({
      kind: 'land.it',
      summary: `Land it\n${fake}`,
      detail: { landing: { change: { host: 'GitHub', url } } },
      requestedBy: 'token:job x',
    });
    const imitated = await shownLines(asked.ref);
    assert.ok(!imitated.some(line => line.startsWith('See the change')));
  });

  it('prints what an edit changes, and why one without a change cannot be approved', async () => {
    const detail = { scope: 'job', tool: 'Edit', command: 'Edit /w/ci.yml' };
    const asked = {
      kind: 'gate',
      summary: 'editing a file: Edit /w/ci.yml',
      requestedBy: 'token:job x',
    };
    const { approvals } = d.services;
    const edit = await approvals.create({
      ...asked,
      detail: { ...detail, change: [{ before: 'on: push', after: 'on: tag' }] },
    });
    const shown = await shownLines(edit.ref);
    for (const line of ['before: "on: push"', 'after: "on: tag"']) {
      assert.ok(
        shown.some(text => text.endsWith(line)),
        shown.join('\n')
      );
    }

    const old = await approvals.create({ ...asked, detail });
    const { stdout } = await ok(['approvals', 'ls']);
    const reason = `${old.ref}: This request does not show what the edit would change`;
    assert.ok(stdout.includes(reason), stdout);
    assert.ok(!stdout.includes(`${edit.ref}: This request`));
    const refused = await fails(['approvals', 'approve', old.ref]);
    assert.match(refused, /can only be denied/);
    await ok(['approvals', 'deny', old.ref]);
    await ok(['approvals', 'approve', edit.ref]);
  });

  it('prints the arguments of a tool call with nothing hidden in them', async () => {
    const { ref } = await d.services.approvals.create(
      {
        kind: 'mcp-server',
        summary: 'Allow github.delete_repo this time?',
        detail: {
          server: 'github',
          tool: 'delete_repo',
          arguments: { repo: 'web\u202E\u200B' },
        },
        requestedBy: 'j_1',
      },
      { system: true }
    );
    const shown = await shownLines(ref);
    assert.ok(shown.some(line => line.endsWith('repo: web\uFFFD\uFFFD')));
  });
});
