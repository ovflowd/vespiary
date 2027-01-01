import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { issueProvider } from '#test/issue-provider.mjs';
import { createTestServices } from '#test/services.mjs';

import { issueContext } from '../issues/references.mjs';

/** Characters that a person does not see, or sees in another order. */
const UNSEEN = ['\u202e', '\u200b', '\u2028', String.fromCodePoint(0xe0041)];
const HIDDEN = `Fix${UNSEEN.join('')}it`;
const RAW = /[\p{Cf}\p{Zl}\p{Zp}]/u;

/** The command on the server. */
const CLI = { by: 'cli', personId: null, steer: true };

describe('words of an issue', () => {
  it('reach a prompt with what nobody sees written out', () => {
    const context = issueContext([
      /** @type {any} */ ({
        key: '1',
        title: HIDDEN,
        body: HIDDEN,
        comments: [],
      }),
    ]);
    const [, , , entry] = context.split('\n');

    assert.doesNotMatch(context, RAW);
    assert.equal(JSON.parse(String(entry)).body, HIDDEN);
  });

  it('are shown before a Start, and name a task without the unseen', async () => {
    const host = { down: false };
    await using t = await createTestServices({
      issueProvider: async project => {
        const adapter = issueProvider(project);

        return {
          ...adapter,
          read: async (kind, key) => {
            if (host.down) {
              throw new Error('unreachable');
            }

            const item = await adapter.read(kind, key);

            return item && { ...item, title: HIDDEN, body: `${HIDDEN}\nMore` };
          },
        };
      },
    });
    const project = await t.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: 'https://github.com/acme/demo.git',
    });
    const { id, title, revision } = await t.services.tasks.addIssue(
      { project: project.id, issue: '12' },
      CLI
    );
    const { written, issue } = await t.services.tasks.startPreview(id);
    host.down = true;
    const unread = await t.services.tasks.startPreview(id);

    assert.equal(title, 'Fix it');
    assert.equal(issue?.key, '12');
    assert.equal(written?.title, 'Fix\\u202e\\u200b\\u2028\\udb40\\udc41it');
    assert.match(String(written?.body), /it\nMore$/);
    // The host does not say who wrote it.
    assert.equal(written?.outside, true);
    assert.doesNotMatch(JSON.stringify(written), RAW);
    assert.deepEqual([unread.written, unread.revision], [null, revision]);
  });

  it("are shown with a task's own hidden characters written out", async () => {
    await using t = await createTestServices();
    const project = await t.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: 'https://github.com/acme/demo.git',
    });
    const body = `${HIDDEN}\n\tkept \u2714\ufe0f`;
    const { id } = await t.services.tasks.add(
      { project: project.id, title: 'Tidy\u202eup', body },
      CLI
    );
    const preview = await t.services.tasks.startPreview(id);

    assert.equal(preview.title, 'Tidy\\u202eup');
    assert.match(preview.body, /^Fix\\u202e.*it\n\tkept \u2714\ufe0f$/);
  });
});
