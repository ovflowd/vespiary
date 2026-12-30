import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { methods, checks, page } from './landing-everyday-lab.mjs';
import { lab } from './queue-lab.mjs';

for (const mergeMethod of methods) {
  for (const conflicts of [true, false]) {
    for (const target of ['unmoved', 'moved']) {
      for (const from of ['start', 'first part']) {
        it(`lands a second part of landed work without asking (${mergeMethod}, conflicts ${conflicts}, ${target} target, reviewed from the ${from})`, async () => {
          await using t = await createTestServices();
          const repo = await lab(t, { mergeMethod, conflicts, checks });
          const { commit, work, publish, submit, review, drain, run } = repo;
          const start = await commit('start', { file: page({}) });
          await publish('HEAD');
          if (target === 'moved') {
            await commit('other', { other: 'other\n' });
            await publish('HEAD');
          }
          await work('switch', '-qC', 'topic', start);
          await commit('first', { file: page({ 5: 'first' }) });
          const first = await submit(start);
          await review(first);
          const before = await drain(first.id);
          assert.equal(before.entry.state, 'landed', before.entry.reason);
          await work('switch', '-qf', 'topic');
          await commit('second', { file: page({ 5: 'first', 15: 'second' }) });
          // Keeping both parents needs a start the target contains.
          const landed = from === 'start' ? start : first.head;
          const second = await submit(landed);
          await review(second);
          const { entry, reviews } = await drain(second.id);
          assert.equal(entry.state, 'landed', entry.reason);
          assert.equal(reviews, 0);
          const file = await run('show', 'main:file');
          assert.equal(`${file}\n`, page({ 5: 'first', 15: 'second' }));
        });
      }
    }
  }
}
