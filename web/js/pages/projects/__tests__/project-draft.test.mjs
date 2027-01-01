import assert from 'node:assert/strict';
import { it } from 'node:test';

import { api } from '../../../lib/api.mjs';
import { createDraftStore } from '../../../lib/draft-store.mjs';
import { bindDraftForm } from '../../../lib/use-draft-form.mjs';
import { saveProject } from '../project-draft.mjs';

/** @import { TestContext } from 'node:test' */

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

let projects = 0;

/** A project form with one change of the orchestrator's switch.
 * @param {boolean|null} on - What it is set to
 * @param {boolean|null} [was] - What it is
 * @returns {{project:any,form:any,git:any,again:()=>any}} The form, what saving
 * it takes and how it reads once drawn again */
const switching = (on, was = null) => {
  // Drafts are kept by project, also from one test to the next.
  const project = {
    id: `demo-${++projects}`,
    sourceKind: 'path',
    source: '/srv/demo',
    revision: 1,
    orchestratorApproval: { own: was, allowed: was === true },
  };
  const session = { scope: 'test', store: createDraftStore() };
  const options = {
    key: 'project',
    entityId: project.id,
    fields: { account: {}, orchestratorApproves: {} },
    serverValue: {
      orchestratorApproves: was,
      account: '',
      source: '/srv/demo',
    },
    revision: project.revision,
  };
  bindDraftForm(session, options).set('orchestratorApproves')(on);
  const git = { accounts: [], rows: new Map(), accountReady: false };
  const again = () => bindDraftForm(session, options);
  return { project, form: again(), git, again };
};

/** @param {TestContext} t - Test
 * @param {any} project - Stored project
 * @param {{patch?:Error,put?:Error}} [fails] - Which write is refused
 * @returns {string[]} The writes, in order */
const writes = (t, project, fails = {}) => {
  /** @type {string[]} */
  const calls = [];
  let own = project.orchestratorApproval.own;
  const answer = () => ({
    ...project,
    revision: 2,
    orchestratorApproval: { own, allowed: own === true },
  });
  t.mock.method(api, 'patch', async () => {
    calls.push('patch');
    if (fails.patch) {
      throw fails.patch;
    }
    return answer();
  });
  t.mock.method(api, 'put', async (/** @type {string[]} */ ...args) => {
    const body = /** @type {any} */ (args[1]);
    calls.push('put');
    if (fails.put) {
      throw fails.put;
    }
    own = body.on;
    return answer();
  });
  return calls;
};

for (const [on, was, order] of /** @type {const} */ ([
  [true, null, ['patch', 'put']],
  [null, false, ['patch', 'put']],
  [false, null, ['put', 'patch']],
])) {
  it(`saves a switch set to ${on} in the order that stays safe`, async t => {
    const { project, form, git } = switching(on, was);
    const calls = writes(t, project);

    const errors = await saveProject(form, project, { git });

    assert.deepEqual(errors, []);
    assert.deepEqual(calls, order);
    assert.equal(form.valueOf('orchestratorApproves'), on);
    assert.equal(form.isDirty(), false);
  });
}

it('does not turn the switch on where the rest of the save is refused', async t => {
  const { project, form, git } = switching(true);
  const calls = writes(t, project, { patch: new Error('refused') });

  const errors = await saveProject(form, project, { git });

  assert.deepEqual(errors, ['refused']);
  assert.deepEqual(calls, ['patch']);
});

it('keeps the switch to save where only that is refused', async t => {
  const { project, form, git } = switching(true);
  writes(t, project, { put: new Error('no passkey') });
  /** @type {any[]} */
  const patched = [];

  const errors = await saveProject(form, project, {
    git,
    onPatched: current => patched.push(current),
  });

  assert.deepEqual(errors, ['no passkey']);
  assert.equal(patched[0]?.revision, 2);
  assert.equal(form.latestRevision(), 2);
  assert.equal(form.valueOf('orchestratorApproves'), true);
  assert.equal(form.isDirty(), true);
});

it('shows a switch turned off although the rest of the save is stale', async t => {
  const { project, form, git, again } = switching(false, true);
  const { orchestratorApproval: _switch, ...current } = project;
  const stale = Object.assign(new Error('stale'), {
    details: { current: { ...current, revision: 3 } },
  });
  const calls = writes(t, project, { patch: stale });

  await saveProject(form, project, { git });

  assert.deepEqual(calls, ['put', 'patch']);
  assert.equal(again().serverValue.orchestratorApproves, false);
});

it('saves nothing while a typed token is not stored', async t => {
  const patch = t.mock.method(api, 'patch', async () => ({}));
  const project = {
    id: 'demo',
    sourceKind: 'git',
    source: 'https://example.org/site.git',
    revision: 1,
  };
  const session = { scope: 'test', store: createDraftStore() };
  const options = {
    key: 'project',
    entityId: project.id,
    fields: { account: {}, source: {} },
    serverValue: { source: project.source, account: '' },
    revision: project.revision,
  };
  bindDraftForm(session, options).set('source')(
    'https://example.org/other.git'
  );
  bindDraftForm(session, options).setPending(
    'projectToken.git',
    'not stored',
    true
  );
  const form = bindDraftForm(session, options);
  const git = {
    accounts: [],
    rows: new Map(),
    remotes: new Map(),
    accountReady: true,
    accountError: null,
    retryAccounts() {},
  };

  const errors = await saveProject(form, project, { git });

  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /A token is typed but not stored/);
  assert.equal(patch.mock.callCount(), 0);
  assert.equal(form.isDirty(), true);
});
