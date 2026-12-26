import { useEffect, useRef, useState } from 'preact/hooks';

import { FilteredEmpty } from '../../components/filtered-empty.mjs';
import { LogTable } from '../../components/log-table.mjs';
import { Card } from '../../components/ui/card.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { useActorText } from '../../lib/actor-names.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { useNodes } from '../../lib/provider-hosts.mjs';
import { targetId, useNames } from '../security/names.mjs';
import { toLogRow } from './activity-rows.mjs';

/** @import { Markup } from '../../types.d.ts' */
/**
 * @typedef {{at: number; actor: string; category: string; event: string; node:
 * string; name: string; action?: string; before?: string | null; after?: string
 * | null; data?: {kind?: string; provider?: string; hub?: string}; hub?: string; receipt?: object}}
 * ActivityRow
 */

/** @import { LogRow } from '../../components/log-table.mjs' */

const groups = /** @type {Record<string,string>} */ ({
  models: 'models',
  account: 'agent',
  'source.remote': 'file',
  'git.account': 'git',
  'runner.pool': 'ci',
  'messaging.channel': 'chat',
});

/**
 * @overload
 * @param {{action: 'models.pull' | 'mcp-server.install';
 * data: {kind?: 'server' | 'skill'; [key: string]: unknown}; target: string}}
 * row - Model pull or publication install
 * @param {object[]} receipts - Verified legacy pins
 * @returns {ActivityRow} The activity row for the known integration event
 */
/**
 * @overload
 * @param {object} row - Redacted audit entry
 * @param {object[]} receipts - Verified legacy pins
 * @returns {ActivityRow | undefined} An activity row if the event is shown
 */
/** @param {any} row - Redacted audit entry
 * @param {any[]} receipts - Verified legacy pins
 * @returns {ActivityRow | undefined} A normalized activity row, or undefined
 * for excluded events
 */
export function activityRow(row, receipts) {
  const { action, data } = row;
  if (action === 'updates.applied' || action === 'login-tool.install') {
    return toolActivity(row);
  }
  if (action === 'git.account.signin') {
    return describe(row, 'git', 'sign-in');
  }
  const prefix = action.slice(0, action.lastIndexOf('.'));
  const verb = action.slice(prefix.length + 1);
  if (
    ![
      'save',
      'scope',
      'install',
      'failure',
      'pull',
      'finished',
      'remove',
      'create',
      'update',
      'delete',
      'add',
      'set',
      'rm',
      'rollback',
    ].includes(verb)
  ) {
    return;
  }
  const pin =
    data.checksum && receipts.find(entry => entry.checksum === data.checksum);
  let category = groups[prefix];
  if (prefix === 'mcp-server') {
    if (data.kind === 'hubs') {
      return;
    }
    category = (data.kind ?? pin?.kind)?.startsWith('skill')
      ? 'skills'
      : 'servers';
  }
  if (!category) {
    return;
  }
  return describe(row, category, verb, pin);
}
/** @param {any} row - Action
 * @param {string} category - Filter
 * @param {string} verb - Operation
 * @param {any} [pin] - Legacy pin
 * @returns {ActivityRow} An activity row with display category, action, and
 * target
 */
function describe(row, category, verb, pin) {
  const { data, target } = row;
  const failed = data.error || verb === 'failure';
  const event = eventName(verb, data);
  const after = data.after ?? pin?.version ?? installedModel(verb, data);
  return {
    ...row,
    category,
    event: failed ? `failed ${data.attempt ?? verb}` : event,
    name: data.model ?? target,
    node: activityNode(category, row),
    before: data.before ?? (verb === 'remove' ? data.model : null),
    after: failed ? data.before : after,
  };
}

/**
 * @param {{rows:any[],names?:Map<string,string>}} props - Visible actions, and names by id
 * @returns {Markup} Installation history entries arranged as a log table
 */
export const Timeline = ({ rows, names = new Map() }) =>
  html`<${LogTable}
    caption="Installation history"
    rows=${rows.map(row => toLogRow(row, names))}
  />`;

/**
 * The names of what the rows are about and of the nodes they ran on.
 * @param {any[]} rows - Audit entries
 * @returns {Map<string,string>} Names by id
 */
const useActivityNames = rows => {
  const names = useNames(rows.map(row => targetId(row)));
  const nodes = useNodes();
  return new Map([
    ...names,
    ...(nodes ?? []).map(
      node => /** @type {[string, string]} */ ([node.id, node.name])
    ),
  ]);
};

/** @param {string[]} parts - Its recorded name and who did it, in words
 * @param {LogRow} row - Shown action
 * @param {string} q - Search
 * @returns {boolean} Whether the searchable row text contains the query
 */
const mentions = (parts, { event, description, node }, q) =>
  [...parts, event, description, node]
    .join(' ')
    .toLowerCase()
    .includes(q.toLowerCase());

/**
 * @param {{receipts:any[],category:string,q:string,names?:(string|undefined)[],hub?:string,onReset?:()=>void}} props - Owner history
 * @returns {Markup} Filtered activity entries with reset and paging controls
 */
export const Activity = ({ receipts, category, q, names, hub, onReset }) => {
  const [rows, set] = useState(/** @type {any[]} */ ([]));
  const [cursor, next] = useState(/** @type {string|null} */ (''));
  const [error, fail] = useState(/** @type {Error|null} */ (null));
  const button = useRef(/** @type {HTMLButtonElement|null} */ (null));
  const busy = useRef(false);
  /** Advance the installation history cursor. */
  const more = async () => {
    if (busy.current || cursor === null) {
      return;
    }
    busy.current = true;
    try {
      const page = await api.get(
        `/audit?area=integrations&limit=100${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`
      );
      set(old => [...old, ...page.entries]);
      next(page.next);
      fail(null);
    } catch (e) {
      fail(/** @type {Error} */ (e));
    } finally {
      busy.current = false;
    }
  };
  useEffect(() => {
    if (!button.current || error) {
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (entries[0].isIntersecting) {
        void more();
      }
    });
    observer.observe(button.current);
    return () => observer.disconnect();
  }, [cursor, error, q, category]);
  const labels = useActivityNames(rows);
  const nameOf = useActorText(rows.map(row => row.actor));
  const visible = mergeActivity(rows, receipts, cursor === null).filter(
    row =>
      row &&
      (!category || row.category === category) &&
      (!names ||
        [row.name, row.data?.kind, row.data?.provider].some(name =>
          names.includes(name)
        )) &&
      (!hub ||
        !(row.data?.hub ?? row.hub) ||
        (row.data?.hub ?? row.hub) === hub) &&
      mentions([row.name, nameOf(row.actor)], toLogRow(row, labels), q)
  );
  return html`<section class="stack">
    <${ErrorNotice} error=${error} retry=${more} />
    ${visible.length > 0 && html`<${Timeline} rows=${visible} names=${labels} />`}
    ${cursor !== null ? html`<button type="button" class="small" ref=${button} onClick=${more}>Load older activity</button>` : null}
    ${cursor === null && !visible.length ? html`<${Card}>${onReset && (q || category) ? html`<${FilteredEmpty} title="No matching activity" onReset=${onReset} />` : html`<${Empty} title="No activity yet" />`}<//>` : null}
  </section>`;
};

/** @param {string} verb - Recorded action
 * @param {any} data - Version context
 * @returns {string} The display label for an installation event
 */
function eventName(verb, data) {
  if (data.rollback) {
    return 'rollback';
  }
  if (verb === 'finished') {
    return data.state === 'done' ? 'installed' : 'download failed';
  }
  if (verb === 'pull') {
    return 'pull requested';
  }
  return verb === 'install' && data.before ? 'update' : verb;
}

/**
 * @param {any} row - Node updater or login installer audit
 * @returns {ActivityRow | undefined} An agent tooling activity row for a
 * recognized event, or undefined
 */
function toolActivity(row) {
  const { data, target } = row;
  if (row.action === 'updates.applied') {
    const [node, name] = String(target).split(':agent:');
    if (!name) {
      return;
    }
    return {
      ...row,
      node,
      name,
      category: 'agent',
      before: data.from,
      after: data.to,
      event: data.ok ? 'update' : 'failed update',
    };
  }
  const category = ['gh', 'glab'].includes(data.tool) ? 'git' : 'agent';
  return {
    ...row,
    node: data.node,
    name: data.tool,
    category,
    event: `install · ${data.outcome}`,
  };
}

/** Attach each verified receipt once, retaining pins older than audit retention.
 * @param {any[]} rows - Newest first
 * @param {any[]} receipts - Verified chain
 * @param {boolean} complete - No older history rows remain
 * @returns {ActivityRow[]} Activity and receipt rows ordered newest first
 */
export function mergeActivity(rows, receipts, complete) {
  const remaining = receipts.toReversed();
  let entries = rows.flatMap(row => {
    const item = activityRow(row, remaining);
    if (!item) {
      return [];
    }
    if (row.action === 'mcp-server.install') {
      const index = remaining.findIndex(
        pin => pin.checksum === row.data.checksum && pin.hub === row.data.hub
      );
      if (index >= 0) {
        [item.receipt] = remaining.splice(index, 1);
      }
    }
    return [item];
  });
  if (complete) {
    const legacy = remaining.map(pin => ({
      ...pin,
      actor: 'Legacy receipt',
      category: `${pin.kind}s`,
      event: 'install',
      after: pin.version,
      node: 'Installation',
    }));

    entries = entries.concat(legacy);
  }
  return entries.toSorted((a, b) => b.at - a.at);
}

/** @param {string} category - Filter
 * @param {any} row - Action
 * @returns {string} The activity's node label or installation target
 */
function activityNode(category, row) {
  if (category === 'models') {
    return row.target;
  }
  return row.data.nodeId ?? row.data.node ?? 'Installation';
}

/** @param {string} verb - Recorded operation
 * @param {any} data - Model outcome
 * @returns {string | null} The model name for a completed download, or null
 */
function installedModel(verb, data) {
  return verb === 'finished' && data.state === 'done' ? data.model : null;
}
