import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// The router reads the location, and the theme the saved choice, when they
// load.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/' },
  addEventListener() {},
  history: { replaceState() {} },
});
globalThis.localStorage = /** @type {any} */ ({ getItem: () => null });
globalThis.document = /** @type {any} */ ({
  documentElement: { removeAttribute() {}, setAttribute() {} },
});

const { authState } = await import('../session.mjs');
const {
  DENIED,
  deniedReason,
  isAdmin,
  isProjectLimited,
  pageAllowed,
  pageRefusal,
} = await import('../rights.mjs');
const { navGroups } = await import('../../components/layout.mjs');
const { JobActions } = await import('../../components/job-actions.mjs');

/** @import { Rights } from '../../types.d.ts' */

/** @type {Rights} */
const OWNER = {
  admin: true,
  actions: ['ask', 'request', 'approve', 'queue'],
  projects: null,
};

/** @type {Rights} */
const MEMBER = { admin: false, actions: ['ask', 'request'], projects: null };

/** @type {Rights} */
const SCOPED = { admin: false, actions: ['queue'], projects: ['site'] };

/**
 * Signs a person in, as `GET /auth/state` would tell the dashboard.
 *
 * @param {Rights} rights - What they may do
 * @returns {void}
 */
const signInAs = rights => {
  authState.value = /** @type {any} */ ({
    setup: { completed: true, codeActive: false },
    authenticated: true,
    user: {
      actor: 'passkey:laptop',
      via: 'web',
      role: rights.admin ? 'admin' : 'observer',
      credentialId: 'c1',
      person: { id: 'p1', name: 'Ana' },
      rights,
    },
    session: null,
    instance: { name: 'vespiary', rpName: 'Vespiary' },
  });
};

/**
 * Every element node of a tree, depth first, without calling components.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {any[]} The nodes
 */
const nodes = node => {
  if (node === null || typeof node !== 'object') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(nodes);
  }

  return [node, ...nodes(node.props?.children)];
};

/**
 * The pages the sidebar lists for some rights.
 *
 * @param {Rights} rights - What the person may do
 * @returns {string[]} The pages' paths
 */
const paths = rights =>
  navGroups(rights).flatMap(([, items]) => items.map(item => item.path));

describe('dashboard rights', () => {
  it('opens every page to an owner, and none of theirs to anyone else', () => {
    for (const path of ['/settings', '/security/tokens', '/people', '/']) {
      assert.equal(pageAllowed(path, OWNER), true, path);
    }

    for (const path of [
      '/settings',
      '/settings/dashboard',
      '/security',
      '/people',
      '/integrations/git',
      '/integrations/runners',
      '/runners',
      '/runners/ci',
      '/updates',
      '/setup/providers',
    ]) {
      assert.equal(pageAllowed(path, MEMBER), false, path);
    }

    for (const path of ['/', '/queue', '/jobs/j1', '/approvals', '/nodes']) {
      assert.equal(pageAllowed(path, MEMBER), true, path);
    }
  });

  it("leaves the pages a person can't open out of the sidebar", () => {
    assert.ok(paths(OWNER).includes('/settings'));
    assert.deepEqual(
      paths(MEMBER).filter(path => !pageAllowed(path, MEMBER)),
      []
    );
    assert.ok(!paths(MEMBER).includes('/people'));
    assert.ok(paths(MEMBER).includes('/queue'));
  });

  it('lists runners under Integrations, not as a page of their own', () => {
    assert.ok(paths(OWNER).includes('/integrations'));
    assert.ok(!paths(OWNER).includes('/runners'));
  });

  it('keeps a person limited to some projects off the pages of every project', () => {
    assert.equal(isProjectLimited(SCOPED), true);
    assert.equal(isProjectLimited(MEMBER), false);
    assert.equal(isProjectLimited(OWNER), false);
    assert.equal(pageRefusal('/orchestrator', SCOPED), 'projects');
    assert.equal(pageRefusal('/orchestrator/worker', SCOPED), 'projects');
    assert.equal(pageRefusal('/settings', SCOPED), 'owner');
    assert.equal(pageRefusal('/queue', SCOPED), null);
    assert.equal(pageRefusal('/orchestrator', MEMBER), null);
    assert.ok(!paths(SCOPED).includes('/orchestrator'));
    assert.ok(paths(SCOPED).includes('/queue'));
    assert.ok(paths(MEMBER).includes('/orchestrator'));
  });

  it('says why an action is refused, project by project', () => {
    assert.equal(deniedReason('queue', undefined, OWNER), null);
    assert.equal(deniedReason('queue', undefined, MEMBER), DENIED.queue);
    assert.equal(deniedReason('admin', undefined, SCOPED), DENIED.admin);
    assert.equal(deniedReason('request', undefined, MEMBER), null);
    assert.equal(deniedReason('queue', { name: 'site' }, SCOPED), null);
    assert.match(
      deniedReason('queue', { id: 'p2', name: 'api' }, SCOPED) ?? '',
      /don’t cover api/
    );
  });

  it("disables a job's queue controls with the reason, and hides deleting", () => {
    const job = { id: 'j1', title: 'Fix it', state: 'failed', projectId: 'p1' };
    const buttons = (/** @type {Rights} */ rights) => {
      signInAs(rights);

      return nodes(JobActions({ job, reload: () => {}, project: 'site' }))
        .filter(node => typeof node.props?.label === 'string')
        .map(node => [node.props.label, node.props.denied ?? null]);
    };

    assert.deepEqual(buttons(OWNER), [
      ['Retry Fix it', null],
      ['Rerun Fix it as a new job', null],
      ['Delete Fix it', null],
    ]);
    assert.deepEqual(buttons(MEMBER), [
      ['Retry Fix it', DENIED.queue],
      ['Rerun Fix it as a new job', DENIED.queue],
    ]);
    assert.deepEqual(buttons(SCOPED), [
      ['Retry Fix it', null],
      ['Rerun Fix it as a new job', null],
    ]);
    assert.equal(isAdmin(), false);
  });

  it("lets a job page, which knows only the project's id, through for a person limited by name", () => {
    const job = { id: 'j1', title: 'Fix it', state: 'failed', projectId: 'p1' };
    signInAs({ ...SCOPED, projects: ['p1', 'site'] });
    const denied = nodes(JobActions({ job, reload: () => {} }))
      .filter(node => typeof node.props?.label === 'string')
      .map(node => node.props.denied ?? null);

    assert.deepEqual(denied, [null, null]);
  });
});
