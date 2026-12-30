import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import {
  checks,
  policies,
  parks,
  landsAfterReview,
} from './landing-rule-lab.mjs';
import { lab } from './queue-lab.mjs';

/** What the target did after the review started, and what the work made of it
 * after it took that. The review shows neither.
 * @type {Record<string,[string,string,string]>} */
const unseen = {
  'drops a line': ['one\n', 'two\n', 'one\n'],
  'rewrites a line': ['one\n', 'two\n', 'three\n'],
  'moves a line': ['a\nb\n', 'new\na\nb\n', 'a\nb\nnew\n'],
  'moves a repeated line': ['a\nb\n', 'a\na\nb\n', 'a\nb\na\n'],
  'drops braces': ['a\n', '{\na\n}\n', 'a\nextra\n'],
  'restores the order': ['a\nb\nc\n', 'b\nc\na\n', 'a\nb\nc\n'],
  'restores a final newline': ['a\n', 'a', 'a\n'],
  'changes spaces': ['a\n', '  a\n', 'a\n'],
};

for (const { mergeMethod, conflicts } of policies.filter(
  policy => policy.conflicts || policy.mergeMethod === 'squash'
)) {
  for (const [name, [before, changed, after]] of Object.entries(unseen)) {
    it(`reviews work again that ${name} of the target unseen (${mergeMethod}, conflicts ${conflicts})`, async () => {
      await using t = await createTestServices();
      const repo = await lab(t, { checks, conflicts, mergeMethod });
      const { commit, publish, submit, review } = repo;
      const start = await commit('start', { file: before });
      await commit('other', { file: changed });
      await publish('HEAD');
      await commit('approved', { file: after, wanted: 'wanted\n' });
      const item = await submit(start);
      await review(item);
      await (conflicts
        ? landsAfterReview(repo, item.id)
        : parks(repo, item.id));
      const file = await repo.work(
        'show',
        `${conflicts ? item.head : 'origin/main'}:file`
      );
      const landed = await repo.run('show', 'main:file');
      assert.equal(landed, file.trim());
    });
  }
}
