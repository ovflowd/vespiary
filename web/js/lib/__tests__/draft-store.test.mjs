import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createDraftStore,
  currentSnapshot,
  draftAt,
  isDirty,
  publishDraft,
  putField,
  settleDraft,
} from '../draft-store.mjs';
import { bindDraftForm, draftFields } from '../use-draft-form.mjs';

/** @type {[string, string, string, unknown, unknown][]} */
const cases = [
  ['settings', 'providers', 'grok.extraArgs', ['ls'], ['pwd']],
  [
    'settings',
    'providers',
    'claude.env',
    { VALUE: 'line 1\nline 2' },
    { VALUE: 'line 1\nline 3' },
  ],
  ['project', 'p1', 'defaultBranch', 'main', 'trunk'],
  ['project', 'p1', 'mergeQueue', { enabled: false }, { enabled: true }],
  ['queue-priority', 'j1', 'priority', '5', '12'],
  ['queue-target', 'j1', 'model', 'a', 'b'],
  ['preferred-models', 'grok', 'preferredModels', ['a'], ['b']],
  ['orchestrator-target', 'main', 'effort', 'low', 'high'],
  ['memory', 'm1', 'tags', ['one'], ['two']],
  ['catalog-action', 'hub:a', 'text', 'first', 'second'],
  ['catalog-policies', 'mcp1', 'policy', 'ask', 'deny'],
  ['notification-delivery', '', 'channels', ['web'], ['telegram']],
  ['request-reply', 'r1', 'text', 'first', 'second'],
  ['setup-agents', '', 'mode', 'tmux', 'headless'],
  ['enqueue', '', 'nodeAffinity', 'node-a', 'node-b'],
  ['node-models', 'node-a', 'grok', { model: 'a' }, { model: 'b' }],
  ['messaging-channel', 'telegram', 'label', 'Team A', 'Team B'],
  ['setup-owner', '', 'name', 'First', 'Second'],
  ['setup-code', '', 'code', 'one', 'two'],
  ['project-create', '', 'labels', ['first'], ['first', 'second']],
  ['account-create', 'claude', 'label', 'first', 'second'],
  ['git-mapping', 'p1', 'account', 'a', 'b'],
  ['git-profile', 'a', 'userName', 'first', 'second'],
  ['git-device', 'a', 'clientId', 'first', 'second'],
  ['git-account-create', 'github', 'label', 'first', 'second'],
  ['person', 'alice', 'aliases', ['a'], ['b']],
  ['orchestrator-create', '', 'id', 'work', 'night'],
  ['git-import', 'account:repo', 'branch', 'main', 'second'],
  ['file-import', 'remote:path', 'labels', ['a'], ['b']],
  ['remote-create', 'sftp', 'root', 'first', 'second'],
  ['token-create', '', 'label', 'first', 'second'],
  ['chat-reply', 'person', 'text', 'first', 'second'],
];

describe('shared draft snapshots', () => {
  for (const [form, entity, field, submitted, newer] of cases) {
    it(`keeps later ${form} edits when ${field} saves`, () => {
      const store = createDraftStore();
      const id = JSON.stringify(['person', form, entity]);
      const draft = draftAt(store, id);
      const before = { value: {}, revision: 1 };
      const after = { value: putField({}, field, submitted), revision: 2 };
      const sent = { [field]: { value: submitted, base: undefined } };
      draft.changes.fields[field] = { value: newer, base: undefined };
      publishDraft(store, id, draft);
      settleDraft(draft, before, after, sent);
      assert.equal(store.dirty.value, 1);
      const edit = draftAt(store, id).changes.fields[field];
      assert.deepEqual(edit.value, newer);
      assert.deepEqual(edit.base, submitted);
      assert.equal(currentSnapshot(draft, before), after);
    });
  }

  it('keeps failures and unfinished entries after acknowledging another field', () => {
    const store = createDraftStore();
    const draft = draftAt(store, 'project');
    const before = { value: { branch: 'main', account: 'a' }, revision: 1 };
    const after = { value: { branch: 'trunk', account: 'a' }, revision: 2 };
    const branch = { value: 'trunk', base: 'main' };
    draft.changes.fields = { branch, account: { value: 'b', base: 'a' } };
    draft.changes.pending.labels = { text: 'in progress' };
    settleDraft(draft, before, after, { branch });
    assert.equal(draft.changes.fields.branch, undefined);
    assert.equal(draft.changes.fields.account.value, 'b');
    assert.equal(draft.changes.pending.labels.text, 'in progress');
    assert.ok(isDirty(draft.changes));
  });
});

describe('forms use the same draft lifecycle', () => {
  for (const [field, other, pending] of [
    ['mergeQueue', 'labels', 'labels'],
    ['mergeQueue', 'policy', 'policy.json'],
    ['providers.claude', 'providers.grok', 'providers.grok.env'],
  ]) {
    it(`saves ${field} while ${pending} is unfinished`, async () => {
      const session = { scope: 'test', store: createDraftStore() };
      const options = {
        key: 'sections',
        serverValue: {},
        fields: { [field]: {}, [other]: {} },
      };
      const form = bindDraftForm(session, options);
      form.set(other)('another edit');
      form.setPending(pending, 'unfinished');
      const refreshed = {
        ...options,
        serverValue: putField({}, other, 'changed on the server'),
      };
      const section = bindDraftForm(session, { ...refreshed, only: [field] });
      assert.equal(section.dirty, false);
      assert.deepEqual(section.pending, {});
      assert.deepEqual(section.conflicts, []);
      assert.deepEqual(bindDraftForm(session, refreshed).conflicts, [other]);

      form.set(field)('edited');
      form.setPending(`${field}.entry`, 'unfinished here');
      const blocked = await form.save(
        () =>
          assert.fail(
            'an unfinished entry in the selected section was submitted'
          ),
        { only: [field] }
      );
      assert.equal(blocked, false);
      form.setPending(`${field}.entry`, '');
      const saved = await form.save(
        async ({ patch }) =>
          assert.deepEqual(patch, putField({}, field, 'edited')),
        { only: [field] }
      );
      assert.equal(saved, true);
      assert.equal(form.valueOf(other), 'another edit');
      assert.equal(form.pending[pending].text, 'unfinished');
    });
  }

  for (const [
    index,
    [key, entityId, field, submitted, newer],
  ] of cases.entries()) {
    it(`refreshes, remounts, resolves conflicts and retries ${key} ${field}`, async () => {
      const session = { scope: `test-${index}`, store: createDraftStore() };
      const fields = { [field]: {}, unrelated: {}, second: {} };
      const start = putField(
        { unrelated: 'before', second: 'old' },
        field,
        null
      );
      const refreshed = putField(
        { ...start, unrelated: 'after' },
        field,
        newer
      );
      const options = {
        key,
        entityId,
        fields,
        serverValue: start,
        revision: 1,
      };
      const initial = bindDraftForm(session, options);
      initial.set(field)(submitted);

      const next = { ...options, serverValue: refreshed, revision: 2 };
      const remounted = bindDraftForm(session, next);
      assert.deepEqual(remounted.valueOf(field), submitted);
      assert.equal(remounted.values.unrelated, 'after');
      assert.deepEqual(remounted.conflicts, [field]);
      remounted.keepMine(field);
      const editing = bindDraftForm(session, next);
      assert.deepEqual(editing.conflicts, []);

      editing.setPending(field, 'unfinished');
      const blocked = await editing.save(() =>
        assert.fail('an unfinished entry was submitted')
      );
      assert.equal(blocked, false);
      assert.equal(
        bindDraftForm(session, next).pending[field].text,
        'unfinished'
      );
      editing.setPending(field, '');

      editing.set('second')('retry me');
      const result = await editing.save(
        async ({ patch, revision }) => {
          assert.equal(revision, 2);
          assert.deepEqual(patch, putField({}, field, submitted));
          return { value: putField(refreshed, field, submitted), revision: 3 };
        },
        { only: [field] }
      );
      assert.equal(result, true);
      assert.equal(editing.isDirty(), true);

      await assert.rejects(
        editing.save(() => Promise.reject(new Error('section failed'))),
        /section failed/
      );
      const retried = await editing.save(async ({ patch }) => {
        assert.deepEqual(patch, { second: 'retry me' });
      });
      assert.equal(retried, true);
      assert.equal(editing.isDirty(), false);
    });
  }
});

// Exercise the same storage boundary as a browser reload.
const entries = new Map();
Object.defineProperty(globalThis, 'sessionStorage', {
  value: {
    getItem: entries.get.bind(entries),
    setItem: entries.set.bind(entries),
    removeItem: entries.delete.bind(entries),
  },
});

for (const key of ['project-create', 'project', 'git-import', 'file-import']) {
  it(`keeps setup commands in memory for ${key}`, () => {
    const store = createDraftStore();
    const initial = { setupCommand: '', name: '' };
    const form = bindDraftForm(
      { scope: 'person', store },
      { key, serverValue: initial, fields: draftFields(initial) }
    );
    const command = 'EXAMPLE_TOKEN=placeholder npm ci';
    form.set('name')('demo');
    form.set('setupCommand')(command);
    assert.equal(form.valueOf('setupCommand'), command);
    const draft = draftAt(store, JSON.stringify(['person', key, '']));
    assert.equal(draft.changes.fields.setupCommand.secret, true);
    const restored = bindDraftForm(
      { scope: 'person', store: createDraftStore() },
      { key, serverValue: initial, fields: draftFields(initial) }
    );
    assert.equal(restored.values.name, 'demo');
    assert.equal(restored.values.setupCommand, '');
    assert.ok(!JSON.stringify([...entries]).includes(command));
  });
}
