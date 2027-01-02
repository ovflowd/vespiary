import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { z } from 'zod';

import { SECTION_SCHEMAS } from '#config/settings.mjs';
import { managerSettings, ownerSettings } from '#services/settings-owners.mjs';

import { nodes } from '../../__tests__/nodes.mjs';
import { stubWindow } from '../../__tests__/window.mjs';

// The router reads the location, and the theme the saved choice, when they
// load.
stubWindow('#/');
globalThis.localStorage = /** @type {any} */ ({
  getItem: () => null,
  removeItem() {},
});
globalThis.document = /** @type {any} */ ({
  documentElement: { removeAttribute() {}, setAttribute() {} },
});

const { authState } = await import('../session.mjs');
const {
  DENIED,
  deniedReason,
  isAdmin,
  isInNoGroup,
  isProjectLimited,
  managerAccess,
  may,
  mayEverywhere,
  mayGrant,
  wizardOpen,
  pageAllowed,
  pageRefusal,
} = await import('../rights.mjs');
const { navGroups } = await import('../../components/navigation.mjs');
const { status } = await import('../status.mjs');
const { ICON_NAMES } = await import('../../components/icons.mjs');
const { ProjectLink } = await import('../../components/project-link.mjs');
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
 * The pages the sidebar lists for some rights.
 *
 * @param {Rights} rights - What the person may do
 * @returns {string[]} The pages' paths
 */
const paths = rights =>
  navGroups(rights).flatMap(([, items]) => items.map(item => item.path));

/**
 * @param {string[]} permissions - What one group gives
 * @param {string[] | null} projects - Where
 * @returns {Rights} The rights of a person in it
 */
const holding = (permissions, projects) => ({
  admin: false,
  actions: ['ask'],
  projects,
  groups: [{ permissions, projects }],
});

describe('dashboard rights', () => {
  it('opens every page to an owner, and none of theirs to anyone else', () => {
    for (const path of ['/settings', '/system', '/people', '/']) {
      assert.equal(pageAllowed(path, OWNER), true, path);
    }

    for (const path of [
      '/settings',
      '/settings/dashboard',
      '/system',
      '/security',
      '/people',
      '/integrations/git',
      '/integrations/runners',
      '/runners',
      '/runners/ci',
      '/tunnel',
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
    assert.equal(pageRefusal('/settings', SCOPED), 'manage');
    assert.equal(pageRefusal('/queue', SCOPED), null);
    assert.equal(pageRefusal('/orchestrator', MEMBER), null);
    assert.ok(!paths(SCOPED).includes('/orchestrator'));
    assert.ok(paths(SCOPED).includes('/queue'));
    assert.ok(paths(MEMBER).includes('/orchestrator'));
  });

  it('knows somebody in no group from who is in one that gives nothing', () => {
    assert.equal(isInNoGroup({ ...MEMBER, actions: [], groups: [] }), true);
    const watches = { permissions: [], projects: null };
    assert.equal(
      isInNoGroup({ ...MEMBER, actions: [], groups: [watches] }),
      false
    );
    // A server from before groups.
    assert.equal(isInNoGroup(MEMBER), false);
    assert.equal(isInNoGroup({ ...OWNER, groups: [] }), false);
  });

  it('links visible projects by id and keeps missing or restricted ones plain', () => {
    const project = {
      id: 'p_1',
      name: 'site',
      sourceKind: 'git',
      source: 'git@github.com:org/site.git',
    };
    for (const projects of [['site'], ['p_1'], null]) {
      signInAs({ ...MEMBER, projects });
      const tree = nodes(ProjectLink({ project }));
      assert.equal(
        tree.find(node => node.type === 'a')?.props.href,
        '#/projects?project=p_1'
      );
      assert.equal(
        tree.find(node => node.type?.name === 'TruncatedText')?.props.detail,
        project.source
      );
      assert.equal(
        tree.find(node => node.type?.name === 'IntegrationIcon')?.props.kind,
        'github'
      );
    }
    signInAs({ ...MEMBER, projects: [] });
    assert.equal(nodes(ProjectLink({ project }))[0]?.props.text, 'site');
    signInAs(OWNER);
    assert.equal(
      nodes(ProjectLink({ fallback: 'deleted' }))[0]?.props.text,
      'deleted'
    );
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

  it('takes an action and its project from the same group', () => {
    /** @type {Rights} */
    const mixed = {
      admin: false,
      actions: ['ask', 'queue'],
      projects: null,
      groups: [
        { permissions: ['ask'], projects: null },
        { permissions: ['queue'], projects: ['p1', 'site'] },
      ],
    };
    assert.equal(deniedReason('queue', undefined, mixed), null);
    assert.equal(deniedReason('queue', { id: 'p1' }, mixed), null);
    assert.match(
      deniedReason('queue', { id: 'p2', name: 'api' }, mixed) ?? '',
      /don’t cover api/
    );
    assert.equal(deniedReason('request', { id: 'p1' }, mixed), DENIED.request);
    assert.equal(isProjectLimited(mixed), false);
  });

  it('opens pages to who manages or operates every project', () => {
    const admin = holding(['ask', 'manage', 'operate'], null);
    const sre = holding(['ask', 'operate'], null);
    const lead = holding(['ask', 'manage'], ['p1']);

    for (const path of ['/settings', '/people', '/system', '/security']) {
      assert.equal(pageRefusal(path, admin), null, path);
      assert.equal(pageRefusal(path, sre), 'manage', path);
      assert.equal(pageRefusal(path, lead), 'manage', path);
    }

    for (const path of [
      '/integrations',
      '/integrations/runners',
      '/integrations/runners/rn_1',
      '/runners/ci',
    ]) {
      assert.equal(pageRefusal(path, sre), null, path);
      assert.equal(pageRefusal(path, lead), 'operate', path);
    }

    for (const path of ['/integrations/git/ga_1', '/integrations/agents']) {
      assert.equal(pageRefusal(path, sre), 'owner', path);
    }

    assert.equal(pageRefusal('/updates', admin), 'owner');
    assert.equal(mayEverywhere('manage', lead), false);
    assert.equal(may('manage', { id: 'p1' }, lead), true);
    assert.equal(may('manage', { id: 'p2' }, lead), false);
  });

  it('greys out the settings the server keeps for owners', () => {
    const access = managerAccess(managerSettings());
    /**
     * @param {any} schema - A JSON Schema
     * @param {string[]} path - Where it is
     * @returns {string[][]} The path of every setting
     */
    const leaves = (schema, path) =>
      schema.type === 'object' && schema.properties
        ? Object.entries(schema.properties).flatMap(([key, value]) =>
            leaves(value, [...path, key])
          )
        : [path];

    for (const [section, schema] of Object.entries(SECTION_SCHEMAS)) {
      const json = z.toJSONSchema(schema, {
        io: 'input',
        unrepresentable: 'any',
      });

      for (const [, ...rest] of leaves(json, [section])) {
        const after = rest.reduceRight(
          (value, key) => ({ [key]: value }),
          /** @type {any} */ ('changed')
        );
        const path = [section, ...rest].join('.');

        assert.equal(
          access?.(path),
          ownerSettings(/** @type {any} */ (section), {}, after).length === 0,
          path
        );
      }
    }

    assert.equal(managerAccess(undefined), null);
  });

  it('offers only the roles the viewer may give', () => {
    /** @type {Rights} */
    const lead = {
      admin: false,
      actions: ['ask', 'request', 'approve', 'queue'],
      projects: ['p1'],
      groups: [
        {
          permissions: ['ask', 'request', 'approve', 'queue', 'manage'],
          projects: ['p1'],
        },
      ],
    };
    const triage = { id: 'triage', permissions: ['ask', 'request'] };
    const admins = { id: 'admin', permissions: ['ask', 'manage'] };
    const sre = { id: 'sre', permissions: ['ask', 'operate'] };

    assert.equal(mayGrant(triage, { id: 'p1' }, lead), true);
    assert.equal(mayGrant(triage, { id: 'p2' }, lead), false);
    assert.equal(mayGrant(triage, null, lead), false);
    assert.equal(mayGrant(sre, { id: 'p1' }, lead), false);
    assert.equal(mayGrant(admins, { id: 'p1' }, lead), false);
    assert.equal(mayGrant(admins, null, OWNER), true);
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
      ['Run again: Fix it', null],
      ['Delete Fix it', null],
    ]);
    assert.deepEqual(buttons(MEMBER), [['Run again: Fix it', DENIED.queue]]);
    assert.deepEqual(buttons(SCOPED), [['Run again: Fix it', null]]);
    assert.equal(isAdmin(), false);
  });

  it("lets a job page, which knows only the project's id, through for a person limited by name", () => {
    const job = { id: 'j1', title: 'Fix it', state: 'failed', projectId: 'p1' };
    signInAs({ ...SCOPED, projects: ['p1', 'site'] });
    const denied = nodes(JobActions({ job, reload: () => {} }))
      .filter(node => typeof node.props?.label === 'string')
      .map(node => node.props.denied ?? null);

    assert.deepEqual(denied, [null]);
  });
});

const { tunnelConnectedCount, tunnelState } = await import('../tunnel.mjs');

describe('Sidebar navigation', () => {
  it('uses a shared icon for every registered route', () => {
    for (const [, items] of navGroups(OWNER)) {
      for (const { path, icon } of items) {
        assert.ok(ICON_NAMES.includes(icon), `${path} requires a shared icon`);
      }
    }
  });

  it('places Tasks after Queue, for a person of some projects as well', () => {
    for (const rights of [OWNER, MEMBER, SCOPED]) {
      const pages = paths(rights);
      assert.equal(pages[pages.indexOf('/queue') + 1], '/tasks');
    }
  });

  it('places Tunnel after Nodes for owners only', () => {
    const pages = paths(OWNER);
    assert.equal(pages[pages.indexOf('/nodes') + 1], '/tunnel');
    assert.ok(!paths(MEMBER).includes('/tunnel'));
  });

  it('shows Primary on a satellite only, and to owners only', t => {
    t.after(() => {
      status.value = null;
    });
    assert.ok(!paths(OWNER).includes('/primary'));

    status.value = /** @type {any} */ ({ node: { mode: 'satellite' } });
    assert.ok(paths(OWNER).includes('/primary'));
    assert.ok(!paths(MEMBER).includes('/primary'));
  });
});

describe('Tunnel status', () => {
  for (const connected of [0, 1]) {
    it(`hides the count after a failed refresh following a snapshot with ${connected} connected`, () => {
      const hub = { listening: true, connected };
      assert.equal(tunnelConnectedCount(hub, null), connected);
      assert.equal(tunnelConnectedCount(hub, new Error('offline')), null);
      assert.equal(tunnelConnectedCount(hub, null), connected);
    });
  }

  it('distinguishes an idle listener, normal operation and recent failures', () => {
    assert.equal(tunnelState(null), 'idle');
    const hub = { listening: true, satellites: [{ state: 'down' }] };
    assert.equal(tunnelState(hub), 'listening');
    assert.equal(
      tunnelState({ ...hub, traffic: { hour: { errors: 1 } } }),
      'degraded'
    );
    assert.equal(
      tunnelState({ satellites: [{ state: 'reconnecting' }] }),
      'degraded'
    );
    assert.equal(tunnelState(hub, new Error('offline')), 'degraded');
  });
});

it('only exposes setup navigation during an open owner run', () => {
  for (const rights of [OWNER, MEMBER]) {
    signInAs(rights);
    const session = authState.peek();
    assert.ok(session);
    for (const completedAt of [null, 1]) {
      authState.value = {
        ...session,
        wizard: { step: null, skipped: [], completedAt, completedBy: null },
      };
      const visible = rights.admin && completedAt === null;
      assert.equal(wizardOpen(), visible);
      assert.equal(paths(rights).includes('/setup'), visible);
    }
  }
});
