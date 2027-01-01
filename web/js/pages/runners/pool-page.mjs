import { CopyValue } from '../../components/buttons/copy-value.mjs';
import { InlineCode } from '../../components/markdown.mjs';
import { Notice } from '../../components/notice.mjs';
import { TabPanel, Tabs } from '../../components/tabs.mjs';
import { Card } from '../../components/ui/card.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { StateBadge } from '../../components/ui/state-badge.mjs';
import { html } from '../../lib/html.mjs';
import { integrationStatus } from '../../lib/integration-kinds.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { kindView } from './kinds/index.mjs';
import { PoolCard } from './pool-card.mjs';
import { PoolForm } from './pool-form.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { RunnerKind } from './types.d.ts' */

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'logs', label: 'Logs' },
  { id: 'settings', label: 'Settings' },
];

/**
 * @param {string} tab - The tab picked
 * @returns {void} No value
 */
const selectTab = tab => setQuery({ tab: tab === 'overview' ? null : tab });

/**
 * What keeps a pool from working: what Installed says about a GitHub pool, and
 * slots its node does not have yet, with the command that adds them.
 *
 * @param
 * {{ pool: any, node?: string, kind: RunnerKind, item: any }}
 * props - The pool, its node's name, its kind, and a GitHub pool as an
 * integration
 * @returns {Markup} The notices, or nothing for a pool that works
 */
const PoolProblems = ({ pool, node, kind, item }) =>
  html`${
    item?.status === 'failing'
      ? html`<${Notice}
          tone="danger"
          title=${integrationStatus(item.status).label}
        >
          <p><${InlineCode} text=${item.detail} /></p>
        <//>`
      : null
  }
  ${
    pool.status?.state === 'not-installed'
      ? html`<${Notice}
          title=${`Install the ${kind.unit}s on ${node ?? 'its node'} first`}
        >
          <p>Run this there as root:</p>
          <div class="copy-command">
            <${CopyValue}
              value=${`sudo vespiary install runners --kind ${pool.kind}`}
            />
          </div>
        <//>`
      : null
  }`;

/**
 * The job history of a kind that keeps one, else where its log is read.
 *
 * @param {{ pool: any, node?: string }} props - The pool and its node's name
 * @returns {Markup} The history, or the command
 */
const PoolLogs = ({ pool, node }) => {
  const { History, logTarget } = kindView(pool.kind);
  if (History) {
    return html`<${History} pool=${pool} />`;
  }

  return html`<${Card}>
    <${Empty}
      title=${logTarget ? 'Read the log in a terminal' : 'No logs here'}
    >
      ${
        logTarget
          ? html`<p>
              On ${node ?? 'its node'}, run${' '}
              <code>vespiary runners logs ${logTarget(pool)}</code>
            </p>`
          : null
      }
    <//>
  <//>`;
};

/**
 * The pool's own settings, and the link to those every pool shares.
 *
 * @param
 * {{ pool: any, kind: RunnerKind, kinds: RunnerKind[], reload: () =>
 * Promise<void>, shared: Markup }} props - The pool, its kind and all kinds,
 * what reloads it, and the link
 * @returns {Markup} The tab's content
 */
const PoolSettings = ({ pool, kind, kinds, reload, shared }) =>
  html`<${TabPanel} id="settings" class="stack">
    ${
      kind.unknown
        ? null
        : html`<${Card} title="Settings">
            <${PoolForm} pool=${pool} kinds=${kinds} onDone=${reload} />
          <//>`
    }
    ${shared}
  <//>`;

/**
 * A pool's own page below the back link: its name and state, then one tab
 * each for what it is doing, what it ran and, for an owner, its settings.
 * The settings stay in the page while another tab shows, so what was typed
 * there stays.
 *
 * @param
 * {{ pool: any, node?: string, kind: RunnerKind, kinds: RunnerKind[], item:
 * any, reload: () => Promise<void>, onTest?: () => Promise<void>, onRemoved:
 * () => unknown, shared: Markup }} props - The pool, its node's name, its
 * kind and all kinds, it as an integration, what reloads and tests it, what to
 * do once it is removed, and the link to the settings all pools share
 * @returns {Markup} The tabs and the selected one
 */
export const PoolPage = props => {
  const { pool, node } = props;
  const owner = isAdmin();
  const tabs = owner ? TABS : TABS.filter(({ id }) => id !== 'settings');
  const asked = location.value.query.get('tab');
  const tab = tabs.find(({ id }) => id === asked)?.id ?? 'overview';

  return html`<div class="row between">
      <h2>${pool.name} (${kindView(pool.kind).label})</h2>
      <${StateBadge}
        state=${pool.status?.state}
        startedAt=${pool.status?.startedAt}
      />
    </div>
    <${Tabs}
      label="Pool sections"
      tabs=${tabs}
      value=${tab}
      onChange=${selectTab}
    />
    ${
      tab === 'overview' &&
      html`<${TabPanel} id="overview" class="stack">
        <${PoolProblems} ...${props} />
        <${PoolCard} ...${props} bare=${true} />
      <//>`
    }
    ${
      tab === 'logs' &&
      html`<${TabPanel} id="logs" class="stack">
        <${PoolLogs} pool=${pool} node=${node} />
      <//>`
    }
    ${
      owner &&
      html`<div hidden=${tab !== 'settings'}>
        <${PoolSettings} ...${props} />
      </div>`
    }`;
};
