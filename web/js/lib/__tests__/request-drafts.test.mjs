import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  batchDraft,
  clearRequestDrafts,
  partitionApprovalBatch,
  requestDraft,
  setRequestDraftOwner,
} from '../request-drafts.mjs';

/** @import * as RequestDraftsModule from '../request-drafts.mjs' */

/**
 * Reload the draft module with the same tab storage and no in-memory state.
 * @param {string} reload - Identifies the new module instance
 * @returns {Promise<typeof RequestDraftsModule>} Fresh module
 */
const reloadDrafts = reload => {
  const url = new URL('../request-drafts.mjs', import.meta.url);
  url.searchParams.set('reload', reload);
  return import(url.href);
};

// Keep the browser storage boundary explicit on Node versions without Web Storage.
const entries = new Map();
Object.defineProperty(globalThis, 'sessionStorage', {
  value: {
    getItem: entries.get.bind(entries),
    setItem: entries.set.bind(entries),
    removeItem: entries.delete.bind(entries),
  },
});

it('restores both draft types only for the verified person in the same tab', async () => {
  for (const [key, draft] of /** @type {const} */ ([
    ['compose', { title: ' Draft subject ', text: ' Draft request ' }],
    ['reply:r_question', { title: '', text: ' Draft reply ' }],
  ])) {
    clearRequestDrafts();
    setRequestDraftOwner('owner');
    requestDraft(key).setTitle(draft.title);
    requestDraft(key).setText(draft.text);

    const reloaded = await reloadDrafts(key);
    assert.equal(reloaded.requestDraft(key).text, '');
    reloaded.setRequestDraftOwner(undefined);
    assert.equal(reloaded.requestDraft(key).text, '');
    reloaded.setRequestDraftOwner('owner');
    const restored = reloaded.requestDraft(key);
    assert.equal(restored.text, draft.text);
    assert.equal(restored.title, draft.title);

    reloaded.setRequestDraftOwner('other');
    assert.equal(reloaded.requestDraft(key).text, '');
    restored.setText(draft.text);
    const switched = await reloadDrafts(`${key}:switched`);
    switched.setRequestDraftOwner('owner');
    assert.equal(switched.requestDraft(key).text, '');
    assert.equal(switched.requestDraft(key).title, '');

    switched.requestDraft(key).setText(draft.text);
    const otherOwner = await reloadDrafts(`${key}:other-owner-first`);
    otherOwner.setRequestDraftOwner('other');
    assert.equal(otherOwner.requestDraft(key).text, '');
    assert.equal(otherOwner.requestDraft(key).title, '');
    otherOwner.setRequestDraftOwner('owner');
    assert.equal(otherOwner.requestDraft(key).text, '');

    otherOwner.requestDraft(key).setText(draft.text);
    otherOwner.requestDraft(key).discard();
    const discarded = await reloadDrafts(`${key}:discarded`);
    discarded.setRequestDraftOwner('owner');
    assert.equal(discarded.requestDraft(key).text, '');

    discarded.requestDraft(key).setText(draft.text);
    discarded.clearRequestDrafts();
    const signedOut = await reloadDrafts(`${key}:signed-out`);
    signedOut.setRequestDraftOwner('owner');
    assert.equal(signedOut.requestDraft(key).text, '');
    assert.equal(signedOut.requestDraft(key).title, '');
  }
});

it('recovers a migrated request after reload and clears only the submitted version', async () => {
  clearRequestDrafts();
  setRequestDraftOwner('writer');
  requestDraft('migrated-chat').setText('Unsent message');
  const reloaded = await reloadDrafts('chat-off');
  reloaded.setRequestDraftOwner('writer');
  const draft = reloaded.requestDraft(reloaded.composerKey());
  assert.equal(draft.text, 'Unsent message');
  draft.setText('Updated while sending');
  draft.discard();
  const updated = reloaded.requestDraft(reloaded.composerKey());
  assert.equal(updated.text, 'Updated while sending');
  updated.discard();
  assert.equal(reloaded.composerKey(), 'compose');
  assert.equal(entries.size, 0);
});

it('keeps unsent decision notes out of approval batches', () => {
  setRequestDraftOwner('owner');
  for (const text of ['Keep this note', ' ', '']) {
    for (const mixed of [true, false]) {
      const selection = new Map([['one', 'ABCD']]);
      if (mixed) {
        selection.set('two', 'EFGH');
      }
      requestDraft('approval:ABCD').setText(text);
      const { ids, skipped } = partitionApprovalBatch(selection);
      assert.deepEqual(
        ids,
        [...selection.keys()].filter(id => !text || id !== 'one')
      );
      assert.deepEqual(
        skipped.map(item => item.ref),
        text ? ['ABCD'] : []
      );
      assert.equal(requestDraft('approval:ABCD').text, text);
    }
  }
  clearRequestDrafts();
});

it('clears only the submitted comment or reply', () => {
  setRequestDraftOwner('author');
  for (const key of ['comment:j_work', 'reply:r_work']) {
    requestDraft(key).setText('posted');
    const submitted = requestDraft(key);
    submitted.setText('next draft');
    submitted.discard();
    assert.equal(requestDraft(key).text, 'next draft');
    requestDraft(key).discard();
    assert.equal(requestDraft(key).text, '');
  }
  clearRequestDrafts();
});

it('preserves skipped batch notes and discards only the submitted version', () => {
  const ids = ['b', 'a'];
  for (const count of [0, 1, 2]) {
    for (const edit of [false, true]) {
      setRequestDraftOwner('author');
      const key = batchDraft('Resume', ids).key;
      requestDraft(key).setText(' retry ');
      const sent = batchDraft('Resume', ids);
      assert.equal(sent.note, 'retry');
      if (edit) {
        requestDraft(key).setText('new');
      }
      const skipped = ids.slice(count);
      const expected = count ? '' : ' retry ';
      sent.complete({
        decided: ids.slice(0, count),
        skipped: skipped.map(id => ({ id })),
      });
      assert.equal(requestDraft(key).text, edit ? 'new' : expected);
      if (skipped.length && !(edit && !count)) {
        assert.equal(batchDraft('Resume', skipped.toReversed()).note, 'retry');
      }
      clearRequestDrafts();
    }
  }
});
