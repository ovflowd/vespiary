import { useState } from 'preact/hooks';

import {
  ApprovalKind,
  ApprovalState,
} from '../../components/approval-card.mjs';
import { SearchField, SelectField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import {
  Card,
  DataTable,
  Empty,
  ErrorNotice,
  Loaded,
  Spinner,
  Time,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import {
  actorOf,
  approvalPath,
  decidedWhere,
  headline,
  kindsLabelled,
  stateLabel,
} from '../../lib/approvals.mjs';
import { DECIDED_APPROVAL_STATES } from '../../lib/constants.mjs';
import { plural } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href, setQuery } from '../../lib/router.mjs';
import { toastError } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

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

/** How many decided approvals a page of the history holds. */
const PAGE = 50;

/**
 * Asks for a page of decided approvals, newest first.
 *
 * @param {{ state: string, search: string, before?: string }} query - The
 * decision filter (empty for any), the search text and the id of the last
 * approval already shown
 * @param {AbortSignal} [signal] - Cancels the request
 * @returns {Promise<any[]>} The page
 */
const fetchPage = async ({ state, search, before }, signal) => {
  const params = new URLSearchParams({
    state: state || 'decided',
    limit: String(PAGE),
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

  return approvals;
};

/**
 * Decided approvals: the newest page, kept fresh, and the older pages read
 * with "Load older". A change of filters starts over.
 *
 * @param {string} state - The decision filter, empty for any
 * @param {string} search - The search text, as of the last pause in typing
 * @returns {{ history: ReturnType<typeof useResource<any[]>>, items: any[], more: boolean, older: boolean, loadOlder: () => Promise<void> }}
 * The first page's resource, every approval shown, whether older ones may
 * exist, whether they are loading, and what loads them
 */
const useHistory = (state, search) => {
  const history = useResource(
    signal => fetchPage({ state, search }, signal),
    [state, search],
    { events: ['approval.*'] }
  );
  const [pages, setPages] = useState(
    /** @type {{ key: string, items: any[], more: boolean }} */ ({
      key: '',
      items: [],
      more: true,
    })
  );
  const [older, setOlder] = useState(false);
  const key = `${state}\n${search}`;
  const first = history.data ?? [];
  const extra = pages.key === key ? pages : { key, items: [], more: true };
  const seen = new Set(first.map(item => item.id));
  const items = [...first, ...extra.items.filter(item => !seen.has(item.id))];
  const more = extra.items.length > 0 ? extra.more : first.length >= PAGE;

  /** Reads the page after the last approval shown. */
  const loadOlder = async () => {
    setOlder(true);

    try {
      const page = await fetchPage({ state, search, before: items.at(-1)?.id });
      setPages({
        key,
        items: [...extra.items, ...page],
        more: page.length >= PAGE,
      });
    } catch (error) {
      toastError(error);
    } finally {
      setOlder(false);
    }
  };

  return { history, items, more, older, loadOlder };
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
 * The button that reads the next page of older decisions.
 *
 * @param {{ busy: boolean, onClick: () => void }} props - Whether it is
 * reading, and what reads
 * @returns {Markup} The button in its row
 */
const LoadOlder = ({ busy, onClick }) =>
  html`<div class="row">
    <button type="button" class="small" disabled=${busy} onClick=${onClick}>
      ${busy ? html`<${Spinner} />` : html`<${Icon} name="down" />`} Load older
    </button>
  </div>`;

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
  const { history, items, more, older, loadOlder } = useHistory(
    state,
    search.trim()
  );
  /** Clears both filters. */
  const clear = () => {
    setSearch('');
    setQuery({ state: null });
  };

  return html`<${FilterBar}
      label="Filter decisions"
      summary=${html`<${Count} shown=${items.length} more=${more} />`}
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
        onChange=${setSearch}
        placeholder="Ref, kind, summary or person"
        maxLength=${200}
      />
    <//>
    <${ErrorNotice} error=${history.error} retry=${history.reload} />
    <${Loaded}
      loading=${history.loading}
      empty=${items.length === 0}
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
        ${items.map(approval => html`<${HistoryRow} key=${approval.id} approval=${approval} />`)}
      <//>
      ${more ? html`<${LoadOlder} busy=${older} onClick=${loadOlder} />` : null}
    <//>`;
};
