import { useEffect, useRef } from 'preact/hooks';

import { CliCommands } from '../components/cli-commands.mjs';
import { Tabs } from '../components/tabs.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { DECIDED_APPROVAL_STATES } from '../lib/constants.mjs';
import { html } from '../lib/html.mjs';
import { focusPageTitle } from '../lib/page-focus.mjs';
import { isProjectLimited, may, QUEUE_OPERATORS } from '../lib/rights.mjs';
import { location, setQuery } from '../lib/router.mjs';
import { status } from '../lib/status.mjs';
import { HistoryView } from './approvals/history.mjs';
import { PendingView } from './approvals/pending.mjs';
import { SingleView } from './approvals/single.mjs';
import { MergeQueue } from './queue/merge-panel.mjs';

/** @import { Tab } from '../components/tabs.mjs' */
/** @import { Markup } from '../types.d.ts' */

/**
 * The tabs, the pending one with how many wait.
 *
 * @param {number | undefined} pending - Approvals waiting, when known
 * @returns {Tab[]} The tabs
 */
const tabsOf = pending => [
  { id: 'pending', label: 'Pending', count: pending },
  ...(may(QUEUE_OPERATORS)
    ? [{ id: 'merge', label: 'Merge queue', icon: 'git-merge' }]
    : []),
  { id: 'history', label: 'History', icon: 'history' },
];

/**
 * Moves focus to the page heading when one approval opens or closes: the
 * link that did it is gone, and the path, which moves focus on other
 * navigation, stays `/approvals`. A tab change keeps focus on its tab.
 *
 * @param {string | null} ref - The approval shown on its own, if any
 * @returns {void}
 */
const useFocusOnRef = ref => {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;

      return;
    }

    requestAnimationFrame(focusPageTitle);
  }, [ref]);
};

/**
 * Actions agents, MCP clients and Vespiary itself may take only once a person
 * agrees: the pending ones to decide, the decided history, or one approval on
 * its own (`?ref=`).
 *
 * @returns {Markup} The page
 */
export const ApprovalsPage = () => {
  const { query } = location.value;
  const ref = query.get('ref');
  useFocusOnRef(ref);
  let view = query.get('view') === 'history' ? 'history' : 'pending';
  if (may(QUEUE_OPERATORS) && query.get('view') === 'merge') {
    view = 'merge';
  }
  const state = query.get('state') ?? '';
  const header = html`<${PageHeader}
    title="Approvals"
    description=${
      isProjectLimited()
        ? 'Actions your projects’ jobs are waiting on someone to approve. Approve or deny them here, or reply in chat with the ref.'
        : 'Actions waiting for someone to approve them. Approve or deny them here, or reply in chat with the ref. Some can only be approved here.'
    }
  >
    <${CliCommands}
      commands=${['vespiary approvals ls', 'vespiary approvals ls --all', 'vespiary approvals show <ref>']}
    />
  <//>`;

  if (ref) {
    return html`${header}
      <div class="stack"><${SingleView} reference=${ref} /></div>`;
  }

  return html`${header}
    <${Tabs}
      label="Approval views"
      value=${view}
      onChange=${(/** @type {string} */ next) => setQuery({ view: next === 'pending' ? null : next, state: null })}
      tabs=${tabsOf(status.value?.approvals.pending)}
    />
    <div
      role="tabpanel"
      id=${`panel-${view}`}
      aria-labelledby=${`tab-${view}`}
      class="stack"
    >
      ${
        view === 'history'
          ? html`<${HistoryView}
              state=${DECIDED_APPROVAL_STATES.includes(state) ? state : ''}
            />`
          : view === 'pending' && html`<${PendingView} />`
      }
      ${view === 'merge' && html`<${MergeQueue} approvals />`}
    </div>`;
};
