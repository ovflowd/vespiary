import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { stubWindow } from '../../__tests__/window.mjs';
import { authState } from '../../lib/session.mjs';
import {
  aheadOfRelease,
  availableUpdates,
  hasSystemPackages,
  hasUpdate,
  needsUpdate,
  uncheckedItems,
} from '../../lib/updates.mjs';

// The router reads the location when it loads.
stubWindow('#/nodes');
// The chart library wants a real document as soon as it loads.
mock.module('uplot', { defaultExport: class {} });
const { blockedActions, reachBadge, unreachable } =
  await import('../nodes/reach.mjs');
const { AddNodeDialog, JoinCommand } = await import('../nodes/add-node.mjs');
const { AvailableUpdates, ComponentsTable, UncheckedLine } =
  await import('../updates/node-updates.mjs');
const { SystemSection } = await import('../updates/system-updates.mjs');
const { NodeDialog } = await import('../nodes.mjs');
const { NodeActions } = await import('../nodes/node-actions.mjs');
const { cleanUpText } = await import('../nodes/housekeeping.mjs');

/**
 * The components a tree renders, by name, with their props, depth first.
 *
 * @param {any} node - A node of the html tag's output
 * @param {string} name - The component's name
 * @returns {any[]} Their props
 */
const propsOf = (node, name) => {
  if (!node || typeof node !== 'object') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(child => propsOf(child, name));
  }

  const own = node.type?.name === name ? [node.props] : [];

  return [
    ...own,
    ...[node.props?.children].flat().flatMap(child => propsOf(child, name)),
  ];
};

it('offers node removal only to owners and only for other nodes', () => {
  const previous = authState.value;
  const props = {
    node: { id: 'n_sat', name: 'node-2', role: 'satellite' },
    selfId: 'n_primary',
    updates: 0,
    open: () => {},
    reload: async () => {},
  };
  try {
    authState.value = null;
    assert.equal(
      propsOf(NodeActions(props), 'CardActions')[0].remove,
      undefined
    );

    authState.value = /** @type {any} */ ({
      user: { rights: { admin: true } },
    });
    const [remote] = propsOf(NodeActions(props), 'CardActions');
    assert.equal(remote.remove.props.label, 'Remove node-2');
    const [local] = propsOf(
      NodeActions({ ...props, selfId: props.node.id }),
      'CardActions'
    );
    assert.equal(local.remove, null);
  } finally {
    authState.value = previous;
  }
});

const ITEMS = [
  {
    id: 'agent:claude',
    kind: 'agent',
    state: 'outdated',
    installed: '2.1.340',
  },
  { id: 'agent:codex', kind: 'agent', state: 'current', installed: '0.179.0' },
  { id: 'system:git', kind: 'system', state: 'missing', installed: null },
  {
    id: 'vespiary',
    kind: 'vespiary',
    state: 'current',
    installed: '0.3.0-rc.1',
    restartPending: true,
  },
  { id: 'agent:gemini', kind: 'agent', state: 'missing', installed: null },
  {
    id: 'system:tmux',
    label: 'tmux',
    kind: 'system',
    state: 'unknown',
    install: 'other',
    installed: '3.5a',
  },
  {
    id: 'system:bubblewrap',
    kind: 'system',
    state: 'unknown',
    install: 'image',
    installed: '0.11.0',
  },
];

/** Nothing to reload in a render test. */
const reload = async () => {};

/** Nothing to close in a render test. */
const onClose = () => {};

const NODE = {
  id: 'n_gpu',
  name: 'gpu-box',
  report: { checkedAt: 1, items: ITEMS, last: null },
  request: null,
};

describe('the updates a node has', () => {
  it('lists only what can be updated: newer versions, pending restarts and missing tools', () => {
    assert.deepEqual(
      availableUpdates(NODE).map(item => item.id),
      ['agent:claude', 'system:git', 'vespiary']
    );
    assert.equal(hasUpdate({ state: 'unknown' }), false);
    assert.deepEqual(availableUpdates({ report: null }), []);
  });

  it('never calls a node up to date while a component could not be checked', () => {
    assert.deepEqual(
      uncheckedItems(NODE).map(item => item.id),
      ['system:tmux'],
      "not a tool the container image's update brings"
    );
    const checked = {
      ...NODE,
      report: { ...NODE.report, items: [ITEMS[1], ITEMS[5], ITEMS[6]] },
    };
    assert.match(
      JSON.stringify(AvailableUpdates({ node: checked, reload })),
      /Nothing to update\./
    );
    const line = UncheckedLine({ nodes: [checked] });
    assert.match(
      JSON.stringify(line),
      /Could not check the latest version of.*tmux/
    );
    const sure = {
      ...NODE,
      report: { ...NODE.report, items: [ITEMS[1]] },
    };
    assert.match(
      JSON.stringify(AvailableUpdates({ node: sure, reload })),
      /Everything is up to date\./
    );
    assert.equal(UncheckedLine({ nodes: [sure] }), null);
  });

  it('shows a Vespiary prerelease ahead of every release as a pre-release', () => {
    assert.equal(aheadOfRelease({ ...ITEMS[3], restartPending: false }), true);
    assert.equal(
      aheadOfRelease(/** @type {any} */ (ITEMS[3])),
      false,
      'not while a newer version waits for a restart'
    );
    assert.equal(
      aheadOfRelease({
        kind: 'vespiary',
        state: 'current',
        installed: '0.2.0',
      }),
      false
    );
    assert.equal(
      aheadOfRelease({
        kind: 'system',
        state: 'current',
        installed: '2.47.3-1',
      }),
      false,
      'a package revision is no prerelease'
    );
  });

  it('puts a node on the Updates page while it has something to do', () => {
    assert.equal(needsUpdate(NODE), true);
    const current = {
      ...NODE,
      report: { ...NODE.report, items: [ITEMS[1]] },
    };
    assert.equal(needsUpdate(current), false);
    assert.equal(needsUpdate({ ...current, request: { target: 'x' } }), true);
    assert.equal(needsUpdate({ ...current, report: null }), true);
  });

  it("renders a node's Update dialog with its available updates only, and Info with every component", () => {
    const update = AvailableUpdates({ node: NODE, reload });
    const [table] = propsOf(update, 'UpdatesTable');
    assert.deepEqual(
      table.items.map((/** @type {any} */ item) => item.id),
      ['agent:claude', 'system:git', 'vespiary']
    );
    const [system] = propsOf(update, 'SystemSection');
    assert.equal(system.node, NODE);
    const info = propsOf(ComponentsTable({ node: NODE }), 'UpdateRow');
    assert.deepEqual(
      info.map(row => row.item.id),
      ITEMS.map(item => item.id)
    );
  });
});

describe('system packages on the Updates page', () => {
  const run = {
    id: 'r1',
    ok: true,
    startedAt: 1,
    finishedAt: 2,
    packages: [{ name: 'git', from: '1', to: '2' }],
    skipped: [],
  };
  const node = {
    id: 'n_1',
    name: 'build-1',
    request: null,
    report: {
      checkedAt: 1,
      items: [],
      last: null,
      system: {
        helper: 'installed',
        packages: [{ name: 'tmux', installed: '3.3a-3', candidate: '3.3a-4' }],
        lastRun: run,
      },
    },
  };
  it('lists a node with system packages to upgrade, and only then', () => {
    assert.equal(hasSystemPackages(node), true);
    assert.equal(needsUpdate(node), true);
    const none = {
      ...node,
      report: {
        ...node.report,
        system: { ...node.report.system, packages: [] },
      },
    };
    assert.equal(needsUpdate(none), false);
  });

  it('offers Apply, and leaves a run the last update shows to that notice', () => {
    const [shown] = propsOf(SystemSection({ node, reload }), 'SystemPackages');
    assert.equal(shown.pending, null);
    assert.equal(shown.system.lastRun, run);

    const closed = {
      ...node,
      request: { id: 'x', state: 'approval' },
      report: { ...node.report, last: { requestId: 'r1' } },
    };
    const [props] = propsOf(
      SystemSection({ node: closed, reload }),
      'SystemPackages'
    );
    assert.equal(props.system.lastRun, null);
    assert.match(props.pending, /already pending/);
  });
});

it('says that a cleanup keeps the database only while the node waits for that', () => {
  assert.match(
    cleanUpText(true),
    /^This also keeps the current database.*chat.*go after the chat’s retention time/
  );
  assert.match(cleanUpText(false), /^Removes what a dry run lists/);
});

describe('the commands of a node', () => {
  for (const kind of /** @type {const} */ ([
    'housekeeping',
    'update',
    'files',
    'tunnel',
    'info',
  ])) {
    it(`names the node by its id, which it does not choose (${kind})`, () => {
      for (const capabilities of [[], ['files']]) {
        const node = { id: 'n_01aaaa', name: 'x; $(id)', capabilities };
        const dialog = /** @type {any} */ (
          NodeDialog({
            dialog: { kind, node },
            selfId: 'n_01bbbb',
            onClose() {},
            reload: async () => {},
          })
        );
        const { commands } = dialog.props.actions.props;

        assert.ok(commands.length > 0);
        for (const command of commands) {
          assert.match(command, / n_01aaaa( |$)/);
          assert.ok(!command.includes(node.name));
        }
      }
    });
  }
});

describe('adding a node', () => {
  it('lets both desktop installers use the joining host unless given a name', () => {
    for (const name of ['', 'Work.Mac']) {
      const created = {
        token: { token: 'code', label: name || 'generated-label' },
        url: 'https://primary.example.com',
        warnings: [],
        name,
      };
      const view = JoinCommand({ created, onDone: onClose });
      const [, mac, windows] = propsOf(view, 'Snippet');

      assert.equal(mac.text.includes('--node-name'), Boolean(name));
      assert.equal(windows.text.includes('-Name'), Boolean(name));
      for (const installer of [mac, windows]) {
        assert.equal(installer.text.includes('Work.Mac'), Boolean(name));
        assert.ok(!installer.text.includes('generated-label'));
      }
    }
  });

  it('keeps the join token only while the dialog is open', () => {
    // A component with state could not be called outside a render: the
    // dialog itself holds nothing.
    const dialog = AddNodeDialog({ open: true, onClose });
    const [modal] = propsOf(dialog, 'Modal');
    assert.equal(modal.onClose, onClose, 'every way out closes it');
    const [flow] = propsOf(dialog, 'AddNodeFlow');
    assert.equal(
      flow.onClose,
      onClose,
      'the token lives in the content the modal drops on close'
    );
  });
});

describe('reaching a node from the dashboard', () => {
  const satellite = {
    id: 'n_sat',
    name: 'gpu-box',
    role: 'satellite',
    version: '0.3.0-rc.1',
    tunnel: { connected: true, ops: ['janitor.report', 'janitor.run'] },
  };

  it('badges a node this dashboard cannot reach, with why as its tooltip', () => {
    assert.equal(reachBadge(satellite, 'n_self'), null);
    assert.equal(
      reachBadge(
        { ...satellite, tunnel: { connected: false, ops: null } },
        'n_self'
      ),
      null,
      'the card itself says that the tunnel is down'
    );
    assert.equal(
      reachBadge(
        { ...satellite, tunnel: { connected: true, ops: [] } },
        'n_self'
      )?.text,
      'Update needed'
    );
    const member = { ...satellite, role: 'member', tunnel: null };
    assert.equal(
      reachBadge(member, 'n_self'),
      null,
      'every action of a member without file sharing opens here'
    );
    assert.equal(
      reachBadge({ ...member, capabilities: ['files'] }, 'n_self')?.text,
      'Own dashboard'
    );
  });

  it('reaches itself, and a satellite whose tunnel is up and knows the op', () => {
    assert.equal(unreachable({ ...satellite, id: 'n_self' }, 'n_self'), null);
    assert.equal(unreachable(satellite, 'n_self', 'janitor.run'), null);
  });

  it('says a satellite is offline, too old, or out of reach of a satellite', () => {
    assert.match(
      String(
        unreachable(
          { ...satellite, tunnel: { connected: false, ops: null } },
          'n_self'
        )
      ),
      /gpu-box is offline/
    );
    assert.equal(
      unreachable(
        {
          ...satellite,
          tunnel: { connected: false, version: null, ops: null },
        },
        'n_self'
      ),
      "gpu-box has no tunnel to this node, so it can't be reached from here.",
      'one that polls over HTTPS never opens a tunnel'
    );
    assert.match(
      String(
        unreachable(
          { ...satellite, tunnel: { connected: true, ops: null } },
          'n_self',
          'janitor.run'
        )
      ),
      /runs Vespiary 0\.3\.0-rc\.1, too old for this from here/
    );
    assert.equal(
      unreachable(
        { ...satellite, tunnel: { connected: true, ops: null } },
        'n_self'
      ),
      null,
      'the ops every tunnel knows need no announcement'
    );
    assert.match(
      String(unreachable({ ...satellite, tunnel: undefined }, 'n_self')),
      /holds no tunnels/
    );
    assert.match(
      String(unreachable({ ...satellite, role: 'member' }, 'n_self')),
      /member of the cluster/
    );
  });

  it("disables a node's Housekeeping and Files, with why, when they cannot open from here", () => {
    const offline = {
      ...satellite,
      capabilities: ['agents', 'files'],
      tunnel: { connected: false, ops: null },
    };
    const away = blockedActions(offline, 'n_self');
    assert.match(String(away.housekeeping), /gpu-box is offline/);
    assert.equal(away.files, away.housekeeping, 'one reason, said once');
    const old = blockedActions(
      { ...offline, tunnel: { connected: true, ops: null } },
      'n_self'
    );
    assert.match(String(old.housekeeping), /too old for Housekeeping/);
    assert.equal(old.files, null, 'file sharing is as old as the tunnel');
    const member = blockedActions(
      { ...offline, role: 'member', tunnel: undefined },
      'n_self'
    );
    assert.equal(
      member.housekeeping,
      null,
      "a member's last pass is in the shared store"
    );
    assert.match(String(member.files), /member of the cluster/);
    const noFiles = blockedActions(
      { ...offline, capabilities: ['agents'] },
      'n_self'
    );
    assert.equal(noFiles.files, null, 'it opens to show how to share');
    assert.deepEqual(blockedActions({ ...offline, id: 'n_self' }, 'n_self'), {
      housekeeping: null,
      files: null,
    });
  });
});
