import { AdvisoryCheckFailed } from '../../components/advisories.mjs';
import { ActionButton } from '../../components/buttons.mjs';
import { Icon } from '../../components/icons.mjs';
import { Notice } from '../../components/notice.mjs';
import { RowCards } from '../../components/row-cards.mjs';
import { Badge, Card, Time } from '../../components/ui.mjs';
import {
  advisoryError,
  onlyDetailsMissing,
  securityFirst,
  securityItems,
} from '../../lib/advisories.mjs';
import { api } from '../../lib/api.mjs';
import { approvalPath } from '../../lib/approvals.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';
import {
  hasSystemPackages,
  listedItems,
  SYSTEM_PACKAGES_TARGET,
  uncheckedItems,
} from '../../lib/updates.mjs';
import { SystemSection } from './system-updates.mjs';
import {
  sharedPackageNotes,
  UPDATE_COLUMNS,
  UpdateRow,
} from './update-rows.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @type {Record<string, string>} */
const REQUEST_STATES = {
  approval: 'waiting for approval',
  queued: 'queued',
  draining: 'waiting for the node to drain',
  waiting: 'waiting for jobs to finish',
  running: 'installing',
};

/**
 * What an update installs, by the name its row has.
 *
 * @param {any} node - The node row of GET /updates
 * @param {string} target - The component, e.g. `agent:claude`
 * @returns {string} e.g. `Claude Code`, or the id when it is not listed
 */
const targetName = (node, target) =>
  node.report?.items.find((/** @type {any} */ item) => item.id === target)
    ?.label ?? target;

/**
 * The pending update of a node, with a cancel button until it installs.
 * Another node's request is only marked when cancelled, and shows as
 * cancelling until that node lets go of it.
 *
 * @param {{ node: any, reload: () => Promise<void> }} props - The node and a
 * reload
 * @returns {Markup} The notice, or nothing
 */
const PendingRequest = ({ node, reload }) => {
  const request = node.request;
  if (!request) {
    return null;
  }

  /** Cancels the request and reloads. */
  const cancel = async () => {
    const result = await api.del(
      `/updates/requests/${encodeURIComponent(node.id)}`
    );
    toast(
      result?.cancelling
        ? `Asked ${node.name} to cancel. It stays drained until it confirms.`
        : `Update on ${node.name} cancelled.`,
      'ok'
    );
    await reload();
  };
  // A request that waits for its approval names it in its detail, and the
  // link below opens it.
  const detail = request.state === 'approval' ? null : request.detail;
  const state = request.cancelling
    ? 'cancelling, waiting for the node to confirm'
    : `${REQUEST_STATES[request.state] ?? request.state}${detail ? ` (${detail})` : ''}`;
  const cancellable = request.state !== 'running' && !request.cancelling;
  const what = request.packages
    ? `System packages (${request.packages.map((/** @type {any} */ entry) => entry.name).join(', ')})`
    : `${targetName(node, request.target)} ${request.version}`;

  // Not a live region: the detail changes while it waits and the page
  // reloads every few seconds, so screen readers would repeat it; the toasts
  // announce what the owner did.
  return html`<${Notice} tone="warn" class="row between">
    <span>
      <strong>${what}:</strong> ${state}${
        request.state === 'approval' && request.approval
          ? html`.
              <a href=${href(approvalPath(request.approval.ref))}
                >Open the approval</a
              >`
          : null
      }
    </span>
    ${cancellable ? html`<${ActionButton} class="small" onClick=${cancel}><${Icon} name="stop" />Cancel<//>` : null}
  <//>`;
};

/**
 * The outcome of the last update on a node.
 *
 * @param {{ node: any }} props - The node row of GET /updates
 * @returns {Markup} The notice, or nothing
 */
const LastResult = ({ node }) => {
  const last = node.report?.last;
  if (!last) {
    return null;
  }

  const text =
    last.target === SYSTEM_PACKAGES_TARGET
      ? `system packages: ${last.note ?? 'no change'}`
      : `${targetName(node, last.target)} ${last.from ?? '?'} → ${last.to ?? '?'}`;
  const note = last.target === SYSTEM_PACKAGES_TARGET ? null : last.note;

  // Not a live region: its relative time changes on every reload, and screen
  // readers would read it out again each time.
  return html`<${Notice}
    tone=${last.ok ? 'ok' : 'danger'}
    class="last-update-notice"
  >
    <strong>Last update ${last.ok ? 'done' : 'failed'}</strong> (<${Time}
      at=${last.at}
    />):
    ${text}${last.error ? html`<p class="small">${last.error}</p>` : null}${note ? html`<p class="small">${note}</p>` : null}
  <//>`;
};

/**
 * Asks a node to check now (this one) or on its next round (another).
 *
 * @param {any} node - The node row of GET /updates
 * @returns {Promise<{ queued: boolean }>} Whether it checks later
 */
export const requestCheck = async node => {
  const result = await api.post('/updates/check', { node: node.id });

  return { queued: Boolean(result.queued) };
};

/**
 * Checks a node now (this one) or on its next round (another), and says so.
 *
 * @param {any} node - The node row of GET /updates
 * @returns {Promise<void>}
 */
export const checkNode = async node => {
  const { queued } = await requestCheck(node);

  toast(
    queued
      ? `${node.name} checks on its next round.`
      : `Checked ${node.name} for updates.`,
    'ok'
  );
};

/**
 * The components whose latest version could not be told, which may be out of
 * date, so no node with one is called up to date.
 *
 * @param {{ nodes: any[], where?: Markup }} props - The rows of GET /updates,
 * and where to read why
 * @returns {Markup} The line, or nothing
 */
export const UncheckedLine = ({ nodes, where = 'See Info for the reason' }) => {
  const names = nodes.flatMap(node =>
    uncheckedItems(node).map(item =>
      nodes.length > 1 ? `${item.label} on ${node.name}` : item.label
    )
  );

  return names.length > 0
    ? html`<p class="muted small">
        Could not check the latest version of ${names.join(', ')}. ${where}.
      </p>`
    : null;
};

/**
 * When a node last checked, and how often a satellite reports.
 *
 * @param {{ node: any }} props - The node row of GET /updates
 * @returns {Markup} The line
 */
export const CheckedLine = ({ node }) =>
  html`<p class="muted small">
    ${node.report ? html`Checked <${Time} at=${node.report.checkedAt} />.` : 'Not checked yet.'}
    ${node.role === 'satellite' ? ' Satellites report every 30 seconds.' : ''}
  </p>`;

/**
 * What can be updated on one node: its pending and last update, and each
 * component with a newer version or a security advisory, those with an
 * advisory first, with the update Vespiary applies itself or the command to
 * run, then what could not be checked. With `security`, only the components
 * with an advisory.
 *
 * @param {{ node: any, reload: () => Promise<void>, where?: Markup, security?: boolean, notes?: boolean }}
 * props - The node row of GET /updates, a reload, where to read why a check
 * failed, whether to list only security advisories, and whether to say below
 * what could not be checked (the Updates page says it in the card's header)
 * @returns {Markup} The notices and the table
 */
export const AvailableUpdates = ({
  node,
  reload,
  where,
  security = false,
  notes = true,
}) => {
  const items = securityFirst(
    security ? securityItems(node) : listedItems(node)
  );
  const nothing = items.length === 0 && (security || !hasSystemPackages(node));

  return html`<${PendingRequest} node=${node} reload=${reload} />
    <${LastResult} node=${node} />
    ${items.length > 0 ? html`<${UpdatesTable} node=${node} items=${items} reload=${reload} security=${security} />` : null}
    ${nothing ? html`<p>${security ? 'No known security advisories.' : upToDate(node)}</p>` : null}
    ${security ? null : html`<${SystemSection} node=${node} reload=${reload} />`}
    ${notes ? html`<${AdvisoryCheckFailed} error=${advisoryError(node)} /><${UncheckedLine} nodes=${[node]} where=${where} />` : null}`;
};

/**
 * The components of a node with an update, and what to do about each.
 *
 * @param
 * {{ node: any, items: any[], reload: () => Promise<void>, security?: boolean }}
 * props - The node row of GET /updates, its listed components, a reload,
 * and whether their advisories start shown
 * @returns {Markup} The table
 */
const UpdatesTable = ({ node, items, reload, security }) => {
  const shared = sharedPackageNotes(items);
  return html`<${RowCards}
      caption=${`Updates for ${node.name}`}
      columns=${UPDATE_COLUMNS}
    >
      ${items.map(
        item =>
          html`<${UpdateRow}
            key=${item.id}
            node=${node}
            item=${item}
            busy=${Boolean(node.request)}
            reload=${reload}
            open=${security}
            shared=${shared}
          />`
      )} <//
    ><${PackageFootnote} shared=${shared} />`;
};

/**
 * Shared package-manager requirements for this table.
 * @param {{ shared: Map<string, string> }} props - Managers and guidance
 * @returns {Markup} The footnote
 */
const PackageFootnote = ({ shared }) =>
  shared.size
    ? html`<p class="muted small">
        ${Array.from(
          shared,
          ([manager, guidance]) => `${manager} packages · ${guidance}`
        ).join(' ')}
      </p>`
    : null;

/**
 * What a node with nothing listed is: up to date only when every component
 * could be checked.
 *
 * @param {any} node - The node row of GET /updates
 * @returns {string} The sentence
 */
const upToDate = node => {
  if (!node.report) {
    return 'Not checked yet.';
  }

  return uncheckedItems(node).length > 0
    ? 'Nothing to update.'
    : 'Everything is up to date.';
};

/**
 * Every component of a node with its installed and latest version, where
 * the latest came from and its status: the node's Info, where up-to-date
 * components are listed too.
 *
 * @param {{ node: any }} props - The node row of GET /updates
 * @returns {Markup} The table, or a note before the first check
 */
export const ComponentsTable = ({ node }) => {
  if (!node.report) {
    return html`<p class="muted small">Not checked yet.</p>`;
  }

  const shared = sharedPackageNotes(node.report.items);
  return html`<${RowCards}
      caption=${`Components of ${node.name}`}
      columns=${UPDATE_COLUMNS}
    >
      ${node.report.items.map(
        (/** @type {any} */ item) =>
          html`<${UpdateRow} key=${item.id} item=${item} shared=${shared} />`
      )} <//
    ><${PackageFootnote} shared=${shared} />`;
};

/**
 * What could not be checked on a node, as a warning badge whose tooltip
 * lists it and says why: components whose latest version is unknown, and a
 * failed advisory lookup.
 *
 * @param {{ node: any }} props - The node row of GET /updates
 * @returns {Markup} The badge, or nothing
 */
const UncheckedBadge = ({ node }) => {
  const unknown = uncheckedItems(node).map(item => item.label);
  const error = advisoryError(node);
  const lines = [
    unknown.length > 0
      ? `Latest version unknown: ${unknown.join(', ')}. Its Info on the Nodes page says why.`
      : null,
    error && onlyDetailsMissing(error)
      ? 'Some security advisory details could not be read; the next check tries again.'
      : null,
    error && !onlyDetailsMissing(error)
      ? `Security advisories could not be checked (${error}); the next check tries again.`
      : null,
  ].filter(Boolean);

  return lines.length > 0
    ? html`<${Badge} tone="warn" detail=${lines.join(' ')}>Could not check<//>`
    : null;
};

/**
 * A node's name, said to be this node when it is.
 *
 * @param {{ node: any }} props - The node row of GET /updates
 * @returns {Markup} The name
 */
const NodeName = ({ node }) =>
  html`${node.name}${node.self ? html` <${Badge} plain=${true}>This node<//>` : null}`;

/**
 * When a node last checked, its warnings and Check now, for the right of a
 * node's header on the Updates page.
 *
 * @param {{ node: any, reload: () => Promise<void> }} props - The node row
 * of GET /updates, and a reload
 * @returns {Markup} The line
 */
const NodeCheck = ({ node, reload }) => {
  /** Checks the node and reloads. */
  const check = async () => {
    await checkNode(node);
    await reload();
  };

  return html`<span class="muted small"
      >${node.report ? html`Checked <${Time} at=${node.report.checkedAt} />` : 'Not checked yet'}</span
    >
    <${UncheckedBadge} node=${node} />
    <${ActionButton}
      class="small icon"
      label=${`Check ${node.name} now`}
      onClick=${check}
      ><${Icon} name="refresh"
    /><//>`;
};

/**
 * One node on the Updates page: when it last checked and what could not be
 * checked in its header, and what can be updated there, or with `security`
 * only its security advisories.
 *
 * @param {{ node: any, reload: () => Promise<void>, security?: boolean }}
 * props - The node row of GET /updates, a reload, and whether to list only
 * security advisories
 * @returns {Markup} The card
 */
export const NodeUpdatesCard = ({ node, reload, security = false }) =>
  html`<${Card}
    class="updates-card"
    title=${html`<${NodeName} node=${node} />`}
    actions=${html`<${NodeCheck} node=${node} reload=${reload} />`}
  >
    <div class="card-flow">
      <${AvailableUpdates}
        node=${node}
        reload=${reload}
        security=${security}
        notes=${false}
      />
    </div>
  <//>`;

/**
 * A node with nothing to update, as one slim line after the nodes that have
 * something: its name, that it is up to date, and its check.
 *
 * @param {{ node: any, reload: () => Promise<void> }} props - The node row
 * of GET /updates, and a reload
 * @returns {Markup} The line
 */
export const CurrentNode = ({ node, reload }) => {
  const sure = uncheckedItems(node).length === 0 && !advisoryError(node);

  return html`<section
    class="card slim-row"
    aria-label=${`${node.name}: ${sure ? 'up to date' : 'nothing to update'}`}
  >
    <span class="row"
      ><strong><${NodeName} node=${node} /></strong>
      <${Badge} tone=${sure ? 'ok' : 'neutral'}
        >${sure ? 'Up to date' : 'Nothing to update'}<//
      ></span
    >
    <span class="row"><${NodeCheck} node=${node} reload=${reload} /></span>
  </section>`;
};
