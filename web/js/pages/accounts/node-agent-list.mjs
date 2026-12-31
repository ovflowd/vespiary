import { useRef, useState } from 'preact/hooks';

import { SearchField } from '../../components/fields/search-field.mjs';
import { FilteredEmpty } from '../../components/filtered-empty.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import { Card } from '../../components/ui/card.mjs';
import { html } from '../../lib/html.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { useRecords } from '../../lib/use-pagination.mjs';
import { unreachable } from '../nodes/reach.mjs';
import { agentRows, byAttention, nodeSummary } from './node-agent-report.mjs';
import { NodeRow } from './node-agent-row.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { NodeEntry } from './node-agent-row.mjs' */

/** From this many nodes on, a search field finds one by name. */
const SEARCH_FROM = 10;

/**
 * @param {any} node - A /cluster/status entry
 * @param {{ selfId: string, accounts: any[], done: string[] }} known - The node
 * serving the dashboard, every account and the sign-ins that just worked
 * @returns {NodeEntry} What its row shows
 */
const nodeEntry = (node, { selfId, accounts, done }) => {
  const reason = unreachable(node, selfId, 'account.login', 'sign-ins');
  const rows = agentRows(node, { accounts, done, blocked: Boolean(reason) });

  return { node, rows, summary: nodeSummary(node, rows), reason };
};

/**
 * Keeps the rows where they are while one is open, so that a new report cannot
 * move what is being read.
 *
 * @param {NodeEntry[]} entries - In the order they would be listed now
 * @param {boolean} hold - Whether a row is open
 * @returns {NodeEntry[]} In the order to list them
 */
const useHeldOrder = (entries, hold) => {
  const order = useRef(/** @type {string[]} */ ([]));
  const place = new Map(order.current.map((id, index) => [id, index]));
  const listed = hold
    ? entries.toSorted(
        (left, right) =>
          (place.get(left.node.id) ?? place.size) -
          (place.get(right.node.id) ?? place.size)
      )
    : entries;
  order.current = listed.map(entry => entry.node.id);

  return listed;
};

/**
 * The rows that are open: none at first.
 *
 * @returns {[Set<string>, (id: string, open: boolean) => void]} Their node ids,
 * and what takes a toggle
 */
const useOpenRows = () => {
  const [open, setOpen] = useState(() => new Set());
  /**
   * @param {string} id - The node
   * @param {boolean} shown - Whether its row is now open
   * @returns {void} No value
   */
  const toggle = (id, shown) =>
    setOpen(ids => {
      const next = new Set(ids);
      if (shown) {
        next.add(id);
      } else {
        next.delete(id);
      }

      return next;
    });

  return [open, toggle];
};

/**
 * @param {string} search - What to find, or nothing
 * @returns {void} No value
 */
const find = search => setQuery({ 'node-q': search, 'node-page': null });

/**
 * The rows of one page. Each search starts it afresh: going back to the first
 * page then leaves the focus in the search field, where the typing goes on.
 *
 * @param {{ found: NodeEntry[], open: Set<string>, toggle: (id: string, open: boolean) => void, onSignIn: (node: any, provider: string) => void }} props
 * The rows to page, the open ones, and what takes a toggle and opens a sign-in
 * @returns {Markup} The list and its pager
 */
const Page = ({ found, open, toggle, onSignIn }) => {
  const { items, anchor, footer } = useRecords(
    found,
    'node-',
    false,
    'Other nodes pagination'
  );

  return html`${anchor}
    <ul class="disclosure-list" aria-label="Other nodes">
      ${items.map(
        entry =>
          html`<${NodeRow}
            key=${entry.node.id}
            entry=${entry}
            open=${open.has(entry.node.id)}
            onToggle=${(/** @type {boolean} */ shown) => toggle(entry.node.id, shown)}
            onSignIn=${(/** @type {string} */ provider) => onSignIn(entry.node, provider)}
          />`
      )}
    </ul>
    ${footer}`;
};

/**
 * The satellites, one closed row each: those that need attention first, a
 * search from many on and pages beyond one screenful of them.
 *
 * @param {{ nodes: any[], selfId: string, accounts: any[], done: string[], onSignIn: (node: any, provider: string) => void }} props
 * The satellites, the node serving the dashboard, every account, the sign-ins
 * that just worked and what opens one
 * @returns {Markup} The card
 */
export const NodeAgentList = ({ nodes, onSignIn, ...known }) => {
  const [open, toggle] = useOpenRows();
  const listed = useHeldOrder(
    nodes.map(node => nodeEntry(node, known)).toSorted(byAttention),
    nodes.some(node => open.has(node.id))
  );
  const search = location.value.query.get('node-q') ?? '';
  const term = search.trim().toLowerCase();
  const found = listed.filter(entry =>
    entry.node.name.toLowerCase().includes(term)
  );

  return html`<${Card} title="Agent CLIs on other nodes">
    ${
      nodes.length > SEARCH_FROM || search
        ? html`<${FilterBar}>
            <${SearchField}
              label="Search nodes"
              value=${search}
              onChange=${find}
            />
          <//>`
        : null
    }
    ${
      found.length > 0
        ? html`<${Page}
            key=${search}
            ...${{ found, open, toggle, onSignIn }}
          />`
        : html`<${FilteredEmpty}
            title="No nodes match"
            onReset=${() => find('')}
          />`
    }
  <//>`;
};
