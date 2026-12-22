import {
  ApprovalKind,
  ApprovalState,
} from '../../components/approval-card.mjs';
import { SearchField, SelectField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import { useCursorList } from '../../components/paging.mjs';
import {
  Card,
  DataTable,
  Empty,
  ErrorNotice,
  Loaded,
  Time,
} from '../../components/ui.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import {
  approvalPath,
  kindsLabelled,
  stateLabel,
} from '../../lib/approvals.mjs';
import { DECIDED_APPROVAL_STATES } from '../../lib/constants.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { href, location, setQuery } from '../../lib/router.mjs';
import { HistoryExport, historySummary } from './history-export.mjs';

/** @import { Markup } from '../../types.d.ts' */

const COLUMNS = [
  'Decision',
  'Approval',
  'Summary',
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
 * One decided approval in the history table.
 *
 * @param {{ approval: any }} props - The approval
 * @returns {Markup} The row
 */
const HistoryRow = ({ approval }) => {
  return html`<tr>
    <td><${ApprovalState} state=${approval.state} /></td>
    <th scope="row">
      <a href=${href(approvalPath(approval.ref))}
        ><${ApprovalKind} kind=${approval.kind} /></a
      >${' '}<code class="small">${approval.ref}</code>
    </th>
    <td class="small">${historySummary(approval)}</td>
    <td>
      <${UserLink}
        at=${approval.createdAt}
        copyName
        actor=${approval.requestedBy}
        displayOnly=${approval.kind === 'request'}
        personId=${approval.requesterPersonId}
      />
    </td>
    <td>
      ${
        approval.state === 'expired'
          ? html`<span class="muted">nobody</span>`
          : html`<${UserLink}
              at=${approval.decidedAt}
              copyName
              actor=${approval.decidedBy}
              personId=${approval.deciderPersonId}
              via=${approval.decidedVia}
            />`
      }
    </td>
    <td class="nowrap">
      <${Time} at=${approval.decidedAt} />
      ${approval.decidedVia === 'standing-rule' && html`<div class="small">Approved by standing rule</div>`}
    </td>
  </tr>`;
};

/** How many decided approvals a page of the history holds. */
const PAGE = 50;

/**
 * Asks for a page of decided approvals, newest first.
 *
 * @param {{ state: string, search: string, before?: string|null }} query - The
 * decision filter (empty for any), the search text and the id of the last
 * approval already shown
 * @param {AbortSignal} [signal] - Cancels the request
 * @returns {Promise<{items:any[],next:string|null}>} The page
 */
const fetchPage = async ({ state, search, before }, signal) => {
  const params = new URLSearchParams({
    state: state || 'decided',
    limit: String(PAGE),
    view: 'summary',
  });
  if (search) {
    params.set('q', search);
    const kinds = kindsLabelled(search);
    if (kinds.length > 0) {
      params.set('kinds', kinds.join(','));
    }
  }

  if (before) {
    params.set('before', before);
  }

  const { approvals } = await api.get(`/approvals?${params}`, { signal });

  return {
    items: approvals,
    next: approvals.length >= PAGE ? approvals.at(-1).id : null,
  };
};

/**
 * How many decisions the history shows, at the end of the filter row.
 *
 * @param {{ shown: number, more: boolean }} props - How many are shown, and
 * whether older ones may exist
 * @returns {Markup} The count
 */
const Count = ({ shown, more }) =>
  html`<span class="muted small" aria-live="polite"
    >${plural(shown, 'decision')}${more ? ' so far' : ''}</span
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
  const search = location.value.query.get('q') ?? '';
  const key = JSON.stringify([state, search]);
  /** @param {string|null} before - Last approval on the previous page
   * @param {AbortSignal} signal - Cancels the request */
  const read = (before, signal) => fetchPage({ state, search, before }, signal);
  const history = useCursorList(key, read, ['approval.*']);
  const { items, paging } = history;
  return html`<${FilterBar}
      label="Filter decisions"
      summary=${html`<${Count} shown=${items.length} more=${Boolean(paging.next)} />`}
    >
      <${SelectField}
        label="Decision"
        value=${state}
        onChange=${(/** @type {string} */ value) => setQuery({ state: value })}
        options=${DECISION_OPTIONS}
      />
      <${SearchField}
        label="Search"
        value=${search}
        onChange=${(/** @type {string} */ q) => setQuery({ q })}
        placeholder="Ref, kind, summary or person"
        maxLength=${200}
      />
      <${HistoryExport}
        key=${key}
        disabled=${history.loading || items.length === 0}
        read=${read}
      />
    <//>
    <${ErrorNotice} error=${history.error} retry=${history.reload} />
    <${Loaded}
      empty=${!history.loading && items.length === 0}
      fallback=${html`<${NoDecisions}
        filtered=${Boolean(state || search.trim())}
        onClear=${() => setQuery({ state: null, q: null })}
      />`}
    >
      <${DataTable}
        busy=${history.loading}
        paging=${history.loading ? null : paging}
        card=${true}
        caption="Decided approvals, newest first"
        columns=${COLUMNS}
      >
        ${items.map(approval => html`<${HistoryRow} key=${approval.id} approval=${approval} />`)}
      <//>
    <//>`;
};
