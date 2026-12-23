import { useEffect, useRef, useState } from 'preact/hooks';

import { ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';

const groups = /** @type {Record<string,string>} */ ({
  models: 'models',
  account: 'agent',
  'source.remote': 'file',
  'git.account': 'git',
  'runner.pool': 'ci',
  'messaging.channel': 'chat',
});

/** @param {any} row - Redacted audit entry
 * @param {any[]} receipts - Verified legacy pins */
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
 * @param {any} [pin] - Legacy pin */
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

/** @param {{rows:any[]}} props - Visible actions */
export const Timeline = ({ rows }) =>
  html`<div class="stack">
    ${rows.map(
      row =>
        html`<details>
          <summary>
            ${new Date(row.at).toLocaleString()} · ${row.actor} ·
            ${row.category} · <strong>${row.event} ${row.name}</strong> ·
            ${row.before ?? '—'} → ${row.after ?? '—'} · ${row.node}
          </summary>
          <pre>${JSON.stringify(row, null, 2)}</pre>
        </details>`
    )}
  </div>`;

/** @param {{receipts:any[],category:string,q:string,names?:string[],hub?:string}} props - Owner history */
export const Activity = ({ receipts, category, q, names, hub }) => {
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
      [row.name, row.actor, row.event, row.node]
        .join(' ')
        .toLowerCase()
        .includes(q.toLowerCase())
  );
  return html`<section class="stack">
    <h2>Activity</h2>
    <${ErrorNotice} error=${error} retry=${more} />
    <${Timeline} rows=${visible} />
    ${cursor !== null ? html`<button ref=${button} onClick=${more}>Load older activity</button>` : null}
    ${cursor === null && !visible.length ? 'No matching activity.' : null}
  </section>`;
};

/** @param {string} verb - Recorded action
 * @param {any} data - Version context */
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

/** @param {any} row - Node updater or login installer audit */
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
 * @param {boolean} complete - No older history rows remain */
export function mergeActivity(rows, receipts, complete) {
  const remaining = receipts.toReversed();
  const entries = rows.flatMap(row => {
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
    for (const pin of remaining) {
      entries.push({
        ...pin,
        actor: 'Legacy receipt',
        category: `${pin.kind}s`,
        event: 'install',
        after: pin.version,
        node: 'Installation',
      });
    }
  }
  return entries.toSorted((a, b) => b.at - a.at);
}

/** @param {string} category - Filter
 * @param {any} row - Action */
function activityNode(category, row) {
  if (category === 'models') {
    return row.target;
  }
  return row.data.nodeId ?? row.data.node ?? 'Installation';
}

/** @param {string} verb - Recorded operation
 * @param {any} data - Model outcome */
function installedModel(verb, data) {
  return verb === 'finished' && data.state === 'done' ? data.model : null;
}
