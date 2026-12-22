import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

/** The history entries the router replaced. */
const replaced = /** @type {string[]} */ ([]);

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/orchestrator' },
  addEventListener() {},
  history: {
    /** @param {unknown} _state @param {string} _title @param {string} url */
    replaceState(_state, _title, url) {
      replaced.push(url);
      globalThis.window.location.hash = url;
    },
  },
});
const { location, match } = await import('../../../lib/router.mjs');
const { Notice } = await import('../../../components/notice.mjs');
const { TabBar, TabLabel } = await import('../../../components/tab-bar.mjs');
const { Tabs } = await import('../../../components/tabs.mjs');
const { Badge, StateBadge } = await import('../../../components/ui.mjs');
const {
  FleetState,
  FleetTabs,
  MAIN,
  MissingNotice,
  openTab,
  orchestratorPath,
  RoutingNote,
  showTab,
} = await import('../fleet.mjs');
const { boardOf } = await import('../board-card.mjs');
const { StateHistory } = await import('../state-card.mjs');
const { status } = await import('../../../lib/status.mjs');

/**
 * Every text child of a rendered tree, in order, with function components
 * rendered in place.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string[]} The text pieces
 */
const texts = node => {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(texts);
  }

  if (typeof node !== 'object') {
    const text = String(node).trim();

    return text ? [text] : [];
  }

  if (
    typeof node.type === 'function' &&
    node.type !== Tabs &&
    node.type !== TabBar
  ) {
    return texts(node.type(node.props));
  }

  return [node.props?.children].flat().flatMap(texts);
};

/**
 * An orchestrator as GET /orchestrators lists it.
 *
 * @param {Record<string, unknown>} fields - What differs from an idle main
 * @returns {any} The status
 */
const orchestrator = fields => ({
  id: MAIN,
  state: 'idle',
  enabled: true,
  usageLimited: null,
  ...fields,
});

describe('Orchestrators page tabs', () => {
  it('puts each tab in the URL, where the route finds it again', () => {
    assert.equal(orchestratorPath('main'), '/orchestrator/main');
    assert.deepEqual(match('/orchestrator/:id', orchestratorPath('east')), {
      id: 'east',
    });
  });

  it('opens a tab in place of the last, and keeps focus on the tab list', () => {
    showTab('east');
    assert.deepEqual(replaced, ['#/orchestrator/east']);
    assert.equal(location.value.path, '/orchestrator/east');
    assert.equal(location.value.keepFocus, true);
  });

  it('opens the tab the path names, else main with a notice', () => {
    const items = [
      orchestrator({ id: 'east' }),
      orchestrator({}),
      orchestrator({ id: 'night' }),
    ];
    assert.equal(openTab(items, 'night').id, 'night');
    assert.equal(openTab(items, 'gone').id, MAIN);
    assert.equal(openTab([orchestrator({ id: 'east' })], 'gone').id, 'east');
    assert.equal(openTab([], MAIN), undefined);

    const notice = /** @type {any} */ (
      MissingNotice({ id: 'gone', shown: MAIN })
    );
    assert.equal(notice.type, Notice);
    assert.equal(notice.props.tone, 'warn');
    assert.deepEqual(texts(notice), [
      'There is no orchestrator named',
      'gone',
      '; this is',
      'main',
      '.',
    ]);
  });

  it('names each tab with a state in words and a tone, never a colour alone', () => {
    const idle = /** @type {any} */ (FleetState({ item: orchestrator({}) }));
    assert.equal(idle.type, StateBadge);
    assert.equal(idle.props.state, 'idle');

    const limited = /** @type {any} */ (
      FleetState({
        item: orchestrator({ state: 'working', usageLimited: { since: 1 } }),
      })
    );
    assert.equal(limited.type, Badge);
    assert.equal(limited.props.tone, 'warn');
    assert.deepEqual(texts(limited), ['Usage limit']);

    const off = /** @type {any} */ (
      FleetState({ item: orchestrator({ state: 'stopped', enabled: false }) })
    );
    assert.equal(off.props.tone, 'warn', 'as the State card says it');
    assert.deepEqual(texts(off), ['Disabled']);
  });

  it('shows one tab per orchestrator, the selected one marked, and Add at the end', () => {
    /** @type {string[]} */
    const selected = [];
    let adds = 0;
    const bar = /** @type {any} */ (
      FleetTabs({
        items: [
          orchestrator({ state: 'working' }),
          orchestrator({ id: 'east', state: 'needs_login' }),
        ],
        selected: 'east',
        onSelect: id => selected.push(id),
        onAdd: () => {
          adds += 1;
        },
      })
    );
    assert.equal(bar.type, TabBar);
    assert.equal(bar.props.label, 'Orchestrators');
    assert.equal(bar.props.value, 'east');
    assert.deepEqual(
      bar.props.tabs.map((/** @type {any} */ tab) => tab.id),
      ['main', 'east']
    );
    const label = bar.props.tabs[1].label;
    assert.equal(label.type, TabLabel);
    assert.deepEqual(texts(label), ['east', ',', 'Needs login']);
    bar.props.onChange('main');
    assert.deepEqual(selected, ['main']);

    assert.equal(bar.props.action.label, 'Add orchestrator');
    bar.props.action.onClick();
    assert.equal(adds, 1);

    const list = /** @type {any} */ (Tabs(bar.props));
    const [, east] = [list.props.children].flat(2);
    assert.equal(east.props.role, 'tab');
    assert.equal(east.props['aria-selected'], 'true');
    assert.equal(east.props['aria-controls'], 'panel-east');
  });

  it('keeps a single orchestrator in a tab row, without the sharing note', () => {
    const bar = /** @type {any} */ (
      FleetTabs({
        items: [orchestrator({})],
        selected: MAIN,
        onSelect: () => {},
        onAdd: () => {},
      })
    );
    assert.equal(bar.props.tabs.length, 1);
    assert.equal(bar.props.action.label, 'Add orchestrator');
    assert.equal(RoutingNote({ routing: 'least-loaded', count: 1 }), null);
  });

  it('says how work is shared once there are several', () => {
    assert.match(
      texts(RoutingNote({ routing: 'least-loaded', count: 2 })).join(' '),
      /one holding the least/
    );
    assert.match(
      texts(RoutingNote({ routing: 'round-robin', count: 2 })).join(' '),
      /next orchestrator in turn/
    );
  });
});

describe("an orchestrator's board", () => {
  const sections = [
    { id: 'main', text: 'main is busy', updatedAt: 20 },
    { id: 'east', text: 'east waits', updatedAt: 10 },
  ];

  it('shows each orchestrator its own section', () => {
    const board = {
      text: 'joined',
      updatedAt: 20,
      updatedBy: 'token:orchestrator',
      sections,
    };
    assert.deepEqual(boardOf(board, 'east'), {
      text: 'east waits',
      updatedAt: 10,
      updatedBy: null,
    });
    assert.deepEqual(boardOf(board, 'night'), {
      text: '',
      updatedAt: null,
      updatedBy: null,
    });
  });

  it('shows a board written whole in every tab, with who wrote it', () => {
    const board = { text: 'all', updatedAt: 5, updatedBy: 'cli', sections: [] };
    assert.deepEqual(boardOf(board, 'east'), {
      text: 'all',
      updatedAt: 5,
      updatedBy: 'cli',
    });
  });
});

it('separates human approvals from answers waiting for the orchestrator', t => {
  const previous = status.value;
  t.after(() => {
    status.value = previous;
  });
  status.value = /** @type {any} */ ({ approvals: { pending: 4 } });
  const data = orchestrator({ pending: { approvals: 1 } });
  const card = texts(StateHistory({ data })).join(' ');
  assert.match(card, /Waiting for it .*1 decided approval/u);
  assert.match(card, /Waiting for you 4 approvals/u);
});
