import {
  ApprovalKind,
  ApprovalState,
} from '../../components/approval-card.mjs';
import { SearchField } from '../../components/fields/search-field.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { FilteredEmpty } from '../../components/filtered-empty.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import { useCursorList } from '../../components/paging.mjs';
import { Card } from '../../components/ui/card.mjs';
import { DataTable } from '../../components/ui/data-table.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import {
  approvalOutcome,
  approvalPath,
  kindsReading,
  stateLabel,
} from '../../lib/approvals.mjs';
import { DECIDED_APPROVAL_STATES } from '../../lib/constants.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { morePages } from '../../lib/paging.mjs';
import { href, location, setQuery } from '../../lib/router.mjs';
import { HistoryExport, historySummary } from './history-export.mjs';
import { PAGE } from './use-pending.mjs';

/** @import { Markup } from '../../types.d.ts' */

const COLUMNS = ['Decision', 'Approval', 'Asked by', 'Decided by', 'Decided'];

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
const HistoryRow = ({ approval }) =>
  html`<tr>
    <td>
      <${ApprovalState}
        state=${approval.state}
        dismissed=${approval.dismissed}
      />
    </td>
    <th scope="row">
      <a href=${href(approvalPath(approval.ref))}
        >${historySummary(approval)}</a
      >
      <span class="muted small"
        ><span><${ApprovalKind} kind=${approval.kind} /></span>
        <code class="nowrap">${approval.ref}</code></span
      >
    </th>
    <td>
      <${UserLink}
        actor=${approval.requestedBy}
        displayOnly=${approval.kind === 'request'}
        personId=${approval.requesterPersonId}
      />
    </td>
    <td><${Decider} approval=${approval} /></td>
    <td class="nowrap">
      <${Time} at=${approval.decidedAt} event=${approvalOutcome(approval)} />
    </td>
  </tr>`;

/** @param {{ approval: any }} props - The approval
 * @returns {Markup} The person who decided it, and whether by a rule of theirs */
const Decider = ({ approval }) => {
  if (approval.state === 'expired') {
    return html`<span class="muted">nobody</span>`;
  }
  return html`<${UserLink}
      actor=${approval.decidedBy}
      personId=${approval.deciderPersonId}
      via=${approval.decidedVia}
    />
    ${approval.decidedVia === 'standing-rule' && html`<span class="muted small">by standing approval</span>`}`;
};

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
    const kinds = kindsReading(search);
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
    ${
      filtered
        ? html`<${FilteredEmpty}
            title="No matching decisions"
            onReset=${onClear}
          />`
        : html`<${Empty} title="No decisions yet">
            <p class="muted">
              Approved, denied, withdrawn and expired approvals are listed here.
            </p>
          <//>`
    }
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
   * @param {AbortSignal} signal - Cancels the request
   * @returns {ReturnType<typeof fetchPage>} Approval history rows and their
   * next cursor
   */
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
        placeholder="Request or person"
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
        paging=${!history.loading && morePages(history, PAGE) ? paging : null}
        card=${history.loading}
        class="card flush table-wrap approval-history"
        caption="Decided approvals, newest first"
        columns=${COLUMNS}
      >
        ${items.map(approval => html`<${HistoryRow} key=${approval.id} approval=${approval} />`)}
      <//>
    <//>`;
};
