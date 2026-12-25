import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { lab } from './queue-lab.mjs';
/** @import {Lab} from './queue-lab.mjs' */

const methods = /** @type {const} */ (['squash', 'rebase', 'keep']);
const checks = [['npm', 'test']];

/** Everyday histories. Each publishes its target and returns the files that
 * must be there after landing. Some need another review, because the target no
 * longer has something that the review showed in a file the work edited.
 * @type {Record<string,{merges?:boolean,review?:boolean,build:(repo:Lab,start:string)=>Promise<Record<string,string>>}>} */
const everyday = {
  'the target changed other files': {
    async build({ commit, work, publish }, start) {
      await commit('approved', { file: page({ 25: 'wanted' }) });
      await work('switch', '-qc', 'target', start);
      await commit('other', { other: 'other\n' });
      await publish('HEAD');
      return { file: page({ 25: 'wanted' }), other: 'other\n' };
    },
  },
  'the target changed other lines': {
    async build({ commit, work, publish }, start) {
      await commit('approved', { file: page({ 25: 'wanted' }) });
      await work('switch', '-qc', 'target', start);
      await commit('other', { file: page({ 2: 'other' }) });
      await publish('HEAD');
      return { file: page({ 2: 'other', 25: 'wanted' }) };
    },
  },
  'the work merged the target three times': {
    merges: true,
    async build({ commit, work, publish }, start) {
      await work('branch', 'target', start);
      for (const round of ['1', '2', '3']) {
        await work('switch', '-q', 'target');
        await commit(`other ${round}`, { [`other${round}`]: round });
        await work('switch', '-q', 'topic');
        await commit(`part ${round}`, { file: page({ 5: round }) });
        await work('merge', '-q', '--no-edit', 'target');
      }
      await work('switch', '-q', 'target');
      await commit('later', { later: 'later\n' });
      await publish('HEAD');
      return { file: page({ 5: '3' }), other3: '3', later: 'later\n' };
    },
  },
  'the target changed a merged line again': {
    merges: true,
    async build({ commit, work, publish }, start) {
      await work('switch', '-qc', 'target', start);
      await commit('other', { version: '2\n' });
      await work('switch', '-q', 'topic');
      await commit('approved', { file: page({ 5: 'wanted' }) });
      await work('merge', '-q', '--no-edit', 'target');
      await work('switch', '-q', 'target');
      await commit('later', { version: '3\n' });
      await publish('HEAD');
      return { file: page({ 5: 'wanted' }), version: '3\n' };
    },
  },
  'the target reworked a part of what the work had merged': {
    merges: true,
    review: true,
    async build({ commit, work, publish }, start) {
      await work('switch', '-qc', 'target', start);
      await commit('other', { file: page({ 2: 'a\nother' }), other: 'x\n' });
      await work('switch', '-q', 'topic');
      await commit('approved', { file: page({ 25: 'wanted' }) });
      await work('merge', '-q', '--no-edit', 'target');
      await work('switch', '-q', 'target');
      await commit('rework', { file: page({}), other: 'x\ny\n' });
      await publish('HEAD');
      return { file: page({ 25: 'wanted' }), other: 'x\ny\n' };
    },
  },
  'both sides added to the same place before a merge': {
    merges: true,
    async build({ commit, work, publish }, start) {
      await work('switch', '-qc', 'target', start);
      await commit('other', { file: page({ 12: 'a\nother' }) });
      await work('switch', '-q', 'topic');
      await work('merge', '-q', '--no-edit', 'target');
      await commit('approved', { file: page({ 12: 'a\nother\nwanted' }) });
      await work('switch', '-q', 'target');
      const later = { 12: 'a\nother', 27: 'later' };
      await commit('later', { file: page(later) });
      await publish('HEAD');
      return { file: page({ 12: 'a\nother\nwanted', 27: 'later' }) };
    },
  },
  'both sides added to a file before and after a merge': {
    merges: true,
    async build({ commit, work, publish }, start) {
      await work('switch', '-qc', 'target', start);
      await commit('other', { file: page({ 2: 'a\nother' }) });
      await work('switch', '-q', 'topic');
      await commit('part', { file: page({ 12: 'b\nwanted' }) });
      await work('merge', '-q', '--no-edit', 'target');
      const both = { 2: 'a\nother', 12: 'b\nwanted' };
      await commit('approved', { file: page({ ...both, 22: 'more' }) });
      await work('switch', '-q', 'target');
      const later = { 2: 'a\nother', 27: 'later' };
      await commit('later', { file: page(later) });
      await publish('HEAD');
      return { file: page({ ...both, 22: 'more', 27: 'later' }) };
    },
  },
};

/** @param {Record<number,string>} edits - Replaced lines
 * @returns {string} Thirty lines */
const page = edits =>
  Array.from({ length: 30 }, (_, i) => `${edits[i] ?? `line ${i}`}\n`).join('');

for (const mergeMethod of methods) {
  for (const conflicts of [true, false]) {
    for (const [name, history] of Object.entries(everyday)) {
      const { merges, review: again = false, build } = history;
      if (merges && mergeMethod === 'rebase') {
        continue;
      }
      it(`lands ${again ? 'after another review' : 'without asking'} when ${name} (${mergeMethod}, conflicts ${conflicts})`, async () => {
        await using t = await createTestServices();
        const repo = await lab(t, { mergeMethod, conflicts, checks });
        const { commit, work, submit, review, drain, run } = repo;
        const start = await commit('start', { file: page({}), version: '1\n' });
        await work('switch', '-qc', 'topic');
        const expected = await build(repo, start);
        await work('switch', '-q', 'topic');
        const item = await submit(start);
        await review(item);
        const { entry, reviews } = await drain(item.id, {
          verdict: again ? 'APPROVED' : 'BLOCKER',
        });
        assert.equal(reviews, Number(again && conflicts));
        if (again && !conflicts) {
          assert.equal(entry.state, 'failed');
          assert.match(String(entry.reason), /differs from the reviewed/);
          return;
        }
        assert.equal(entry.state, 'landed', entry.reason);
        for (const [path, text] of Object.entries(expected)) {
          const landed = await run('show', `main:${path}`);
          assert.equal(landed, text.trim(), path);
        }
      });
    }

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
