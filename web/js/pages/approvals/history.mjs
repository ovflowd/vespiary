import { useState } from 'preact/hooks';

import {
  ApprovalKind,
  ApprovalState,
} from '../../components/approval-card.mjs';
import { SelectField, TextField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import {
  Card,
  CliHint,
  DataTable,
  Empty,
  ErrorNotice,
  Loaded,
  Time,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import {
  actorOf,
  approvalPath,
  decidedWhere,
  headline,
  matchesSearch,
  stateLabel,
} from '../../lib/approvals.mjs';
import { DECIDED_APPROVAL_STATES } from '../../lib/constants.mjs';
import { plural } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href, setQuery } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Most decided approvals the history loads. */
const HISTORY_LIMIT = 200;

const COLUMNS = [
  'Decision',
  'Approval',
  'Asked for',
  'Asked by',
  'Decided by',
  'Decided',
];

/** The decision filter's choices. */
const DECISION_OPTIONS = [
  { value: '', label: 'Any' },
  ...DECIDED_APPROVAL_STATES.map(state => {
    const label = stateLabel(state);

    return { value: state, label: label[0]?.toUpperCase() + label.slice(1) };
  }),
];

/**
 * Who an actor is, with their role muted after the name.
 *
 * @param {{ actor: string | null }} props - The actor
 * @returns {Markup} The name
 */
const Who = ({ actor }) => {
  const who = actorOf(actor);

  return html`<span title=${actor ?? undefined}>${who.name}</span
    >${who.role ? html` <span class="muted">(${who.role})</span>` : null}`;
};

/**
 * One decided approval in the history table.
 *
 * @param {{ approval: any }} props - The approval
 * @returns {Markup} The row
 */
const HistoryRow = ({ approval }) => {
  const via = decidedWhere(approval);

  return html`<tr>
    <td><${ApprovalState} state=${approval.state} /></td>
    <th scope="row">
      <a href=${href(approvalPath(approval.ref))}
        ><${ApprovalKind} kind=${approval.kind} /></a
      >${' '}<code class="small">${approval.ref}</code>
    </th>
    <td class="small">${headline(approval.summary)}</td>
    <td><${Who} actor=${approval.requestedBy} /></td>
    <td>
      ${
        approval.state === 'expired'
          ? html`<span class="muted">nobody</span>`
          : html`<${Who} actor=${approval.decidedBy} />`
      }
      ${via ? html`<span class="muted small"> via ${via}</span>` : null}
    </td>
    <td class="nowrap"><${Time} at=${approval.decidedAt} /></td>
  </tr>`;
};

/**
 * Asks for the newest approvals, of one state or of all.
 *
 * @param {string} state - The decision filter, empty for any
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<{ approvals: any[] }>} The response
 */
const fetchHistory = (state, signal) =>
  state
    ? api.get(`/approvals?state=${state}&limit=${HISTORY_LIMIT}`, { signal })
    : api.get(`/approvals?limit=${HISTORY_LIMIT}`, { signal });

/**
 * Loads decided approvals, of one state or of all. Without a state the
 * newest approvals are loaded and the pending ones dropped, so fewer than the
 * limit may be left even when older decisions exist.
 *
 * @param {string} state - The decision filter, empty for any
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<{ items: any[], full: boolean }>} The newest decided
 * approvals, and whether the limit cut older ones off
 */
const loadHistory = async (state, signal) => {
  const { approvals } = await fetchHistory(state, signal);

  return {
    items: approvals.filter(item => item.state !== 'pending'),
    full: approvals.length >= HISTORY_LIMIT,
  };
};

/**
 * What the history shows, at the end of the filter row.
 *
 * @param {{ shown: number, loaded: number, full: boolean }} props - How many
 * match, how many were loaded, and whether older ones were left out
 * @returns {Markup} The count
 */
const Count = ({ shown, loaded, full }) =>
  html`<span class="muted small" aria-live="polite"
    >${shown === loaded ? plural(shown, 'decision') : `${shown} of ${plural(loaded, 'decision')}`}${full ? ', the latest only' : ''}</span
  >`;

/**
 * The history's empty state: none decided yet, or none matching.
 *
 * @param {{ filtered: boolean, onClear: () => void }} props - Whether a
 * filter is set, and what clears them
 * @returns {Markup} The empty state
 */
const NoDecisions = ({ filtered, onClear }) =>
  html`<${Card}>
    <${Empty}
      title=${filtered ? 'Nothing matches these filters' : 'No decisions yet'}
    >
      ${
        filtered
          ? html`<button type="button" class="small" onClick=${onClear}>
              <${Icon} name="close" />Clear the filters
            </button>`
          : html`<p class="muted">
              Approved, denied, withdrawn and expired approvals are listed here.
            </p>`
      }
    <//>
  <//>`;

/**
 * Decided approvals, newest first: what was asked, by whom, and who decided
 * how and when, filtered by decision and by text.
 *
 * @param {{ state: string }} props - The decision filter from the URL
 * @returns {Markup} The view
 */
export const HistoryView = ({ state }) => {
  const [search, setSearch] = useState('');
  const history = useResource(signal => loadHistory(state, signal), [state], {
    events: ['approval.*'],
  });
  /** @type {any[]} */
  const loaded = history.data?.items ?? [];
  const shown = loaded.filter(item => matchesSearch(item, search));
  /** Clears both filters. */
  const clear = () => {
    setSearch('');
    setQuery({ state: null });
  };

  return html`<${FilterBar}
      label="Filter decisions"
      summary=${html`<${Count}
        shown=${shown.length}
        loaded=${loaded.length}
        full=${history.data?.full ?? false}
      />`}
    >
      <${SelectField}
        label="Decision"
        value=${state}
        onChange=${(/** @type {string} */ value) => setQuery({ state: value })}
        options=${DECISION_OPTIONS}
      />
      <${TextField}
        label="Search"
        type="search"
        value=${search}
        onInput=${setSearch}
        placeholder="Ref, kind, summary or person"
      />
    <//>
    <${ErrorNotice} error=${history.error} retry=${history.reload} />
    <${Loaded}
      loading=${history.loading}
      empty=${shown.length === 0}
      fallback=${html`<${NoDecisions}
        filtered=${Boolean(state || search.trim())}
        onClear=${clear}
      />`}
    >
      <${DataTable}
        card=${true}
        caption="Decided approvals, newest first"
        columns=${COLUMNS}
      >
        ${shown.map(approval => html`<${HistoryRow} key=${approval.id} approval=${approval} />`)}
      <//>
    <//>
    <${CliHint} cli="vespiary approvals ls --all" />`;
};
