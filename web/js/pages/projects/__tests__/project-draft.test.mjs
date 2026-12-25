import assert from 'node:assert/strict';
import { it } from 'node:test';

import { api } from '../../lib/api.mjs';
import { createDraftStore } from '../../lib/draft-store.mjs';
import { bindDraftForm } from '../../lib/use-draft-form.mjs';
import { saveProject } from '../projects/project-draft.mjs';

for (const host of ['git.example.org:2222', 'git.example.org']) {
  it(`keeps an explicit SSH account on ${host} when editing the repository path`, async t => {
    const project = {
      id: 'demo',
      sourceKind: 'git',
      source: 'ssh://git@git.example.org:2222/team/site.git',
      revision: 1,
    };
    const source = 'ssh://git@git.example.org:2222/team/other.git';
    const patch = t.mock.method(api, 'patch', async () => ({
      ...project,
      source,
      revision: 2,
    }));
    const put = t.mock.method(api, 'put', async () => ({}));
    const session = { scope: 'test', store: createDraftStore() };
    const options = {
      key: 'project',
      entityId: project.id,
      fields: { account: {}, source: {} },
      serverValue: { source: project.source, account: 'work' },
      revision: project.revision,
    };
    bindDraftForm(session, options).set('source')(source);
    const form = bindDraftForm(session, options);
    const git = {
      accounts: [{ id: 'work', host }],
      rows: new Map(),
      remotes: new Map(),
      accountReady: true,
      accountError: null,
      retryAccounts() {},
    };

    const errors = await saveProject(form, project, { git });

    assert.deepEqual(errors, []);
    assert.equal(patch.mock.callCount(), 1);
    assert.deepEqual(patch.mock.calls[0]?.arguments[1], { source });
    assert.equal(put.mock.callCount(), 0);
    assert.equal(form.valueOf('account'), 'work');
    assert.equal(form.isDirty(), false);
  });
}

for (const account of ['work', '']) {
  it(`acknowledges a restored Git account edit matching the server (${account || 'default'})`, async t => {
    const put = t.mock.method(api, 'put', async () => ({}));
    const session = { scope: 'test', store: createDraftStore() };
    const project = {
      id: 'demo',
      sourceKind: 'git',
      source: 'https://github.com/org/demo',
    };
    const options = {
      key: 'project',
      entityId: project.id,
      fields: { account: {}, source: {} },
      serverValue: { source: project.source, account: 'old' },
    };
    bindDraftForm(session, options).set('account')(account);
    const form = bindDraftForm(session, {
      ...options,
      serverValue: { source: project.source, account },
    });
    const git = {
      accounts: [{ id: 'work', host: 'github.com' }],
      rows: new Map(),
      remotes: new Map(),
      accountReady: true,
      accountError: null,
      retryAccounts() {},
    };
    assert.ok(form.isDirty());
    const errors = await saveProject(form, project, { git });
    assert.deepEqual(errors, []);
    assert.equal(put.mock.callCount(), 0);
    assert.equal(form.isDirty(), false);
  });
}
