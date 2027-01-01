import { Disclosure } from '../../components/disclosure.mjs';
import { Icon } from '../../components/icons.mjs';
import { InstalledBadge, LoginBadge } from '../../components/providers.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { RowCards } from '../../components/row-cards.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { ACTIONS_COLUMN } from '../../components/ui/data-table.mjs';
import { providerLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { AgentRow, NodeSummary } from './node-agent-report.mjs' */

/**
 * @typedef {object} NodeEntry
 * @property {any} node - A /cluster/status entry
 * @property {AgentRow[]} rows - Its CLIs
 * @property {NodeSummary} summary - What its closed row says
 * @property {string | null} reason - Why it cannot be reached from here
 */

/**
 * @param {{ row: AgentRow, node: any, onSignIn: () => void }} props - The row,
 * its node and what opens the sign-in
 * @returns {Markup} The table row
 */
const Row = ({ row: { id, reported, signedIn, login, signsIn }, ...props }) => {
  const label = providerLabel(id);
  const action = signedIn ? 'Sign in again' : 'Sign in';

  return html`<tr>
    <th scope="row">${label}</th>
    <td class="row-state">
      ${
        reported
          ? html`<${InstalledBadge} provider=${reported} />`
          : html`<span class="muted">Unknown</span>`
      }
    </td>
    <td data-label="Logged in"><${LoginBadge} provider=${login} /></td>
    <${ActionsCell}>
      ${
        signsIn && isAdmin()
          ? html`<button
              type="button"
              class="small"
              aria-label=${`${action} to ${label} on ${props.node.name}`}
              onClick=${props.onSignIn}
            >
              <${Icon} name="login" />${action}
            </button>`
          : null
      }
    <//>
  </tr>`;
};

/**
 * @param {{ node: any, rows: AgentRow[] }} props - The node and its rows
 * @returns {Markup} How to install what it is missing, or nothing
 */
const Missing = ({ node, rows }) => {
  const missing = rows
    .filter(row => row.reported?.detected.installed === false)
    .map(row => row.id);

  return missing.length > 0
    ? html`<p class="muted small">
        Missing CLIs, to install on ${node.name}:${' '}
        <code>vespiary install agents ${missing.join(',')}</code>
      </p>`
    : null;
};

/**
 * One satellite's CLIs: what it last reported, and why it cannot be reached.
 *
 * @param {{ entry: NodeEntry, onSignIn: (provider: string) => void }} props
 * The node and what opens a sign-in
 * @returns {Markup} The table and its notes
 */
const NodeClis = ({ entry: { node, rows, summary, reason }, onSignIn }) => {
  const title = `Agent CLIs on ${node.name}`;

  return html`${reason ? html`<p class="muted">${reason}${summary.reported ? ' The table shows what it last reported.' : ''}</p>` : null}
    ${
      summary.reported || reason
        ? null
        : html`<p class="muted">
            ${node.name} hasn’t reported its CLIs yet. If this stays, update
            Vespiary on it.
          </p>`
    }
    ${
      summary.reported || !reason
        ? html`<${RowCards}
            caption=${title}
            columns=${['Provider', 'Installed', 'Logged in', ACTIONS_COLUMN]}
          >
            ${rows.map(row => html`<${Row} key=${row.id} row=${row} node=${node} onSignIn=${() => onSignIn(row.id)} />`)}
          <//>`
        : null
    } <${Missing} node=${node} rows=${rows} />`;
};

/**
 * @param {{ node: any, summary: NodeSummary }} props - The node and its state
 * @returns {Markup} The name, and enough to decide whether to open the row
 */
const Summary = ({ node, summary: { offline, reported, needed, text } }) =>
  html`<span class="node-agents-line">
    <strong>${node.name}</strong>
    ${offline ? html`<${Badge} tone="warn">Offline<//>` : null}
    ${reported ? null : html`<${Badge}>Not reported<//>`}
    ${
      needed > 0
        ? html`<${Badge} tone="warn">
            ${needed} ${needed === 1 ? 'CLI needs' : 'CLIs need'} a sign-in
          <//>`
        : null
    }
    ${text ? html`<span class="muted">${text}</span>` : null}
  </span>`;

/**
 * One satellite as an accordion row. Its table is only built while open, so
 * many nodes cost no more than their names.
 *
 * @param {{ entry: NodeEntry, open: boolean, onToggle: (open: boolean) => void, onSignIn: (provider: string) => void }} props
 * The node, whether it is open, and what takes a toggle and opens a sign-in
 * @returns {Markup} The list item
 */
export const NodeRow = ({ entry, open, onToggle, onSignIn }) =>
  html`<li>
    <${Disclosure}
      class="disclosure-row"
      label=${html`<${Summary} node=${entry.node} summary=${entry.summary} />`}
      open=${open}
      onToggle=${(/** @type {Event & { currentTarget: HTMLDetailsElement }} */ event) => onToggle(event.currentTarget.open)}
    >
      ${open ? html`<${NodeClis} entry=${entry} onSignIn=${onSignIn} />` : null}
    <//>
  </li>`;
