import { useState } from 'preact/hooks';

import { AdvisoryRow, AdvisoryToggle } from '../../components/advisories.mjs';
import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { ReleaseButton } from '../../components/release-history.mjs';
import { Snippet } from '../../components/snippet.mjs';
import { Toggletip } from '../../components/tooltip.mjs';
import { Badge, usePrefixedId } from '../../components/ui.mjs';
import { hasFixableAdvisories, pendingFixNote } from '../../lib/advisories.mjs';
import { api } from '../../lib/api.mjs';
import { DASH, sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import {
  aheadOfRelease,
  INSTALL_HELPER,
  SYSTEM_NODE_TARGET,
} from '../../lib/updates.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */

/** @type {Record<string, Tone>} */
const STATE_TONES = {
  current: 'ok',
  outdated: 'warn',
  waiting: 'info',
  missing: 'danger',
  unknown: 'neutral',
};

/** @type {Record<string, string>} */
const STATE_LABELS = {
  current: 'up to date',
  outdated: 'update available',
  waiting: 'waiting for the distro package',
  missing: 'not installed',
  unknown: 'latest unknown',
};

/**
 * Asks a node to update an agent CLI, or Node.js once approved, after the
 * owner typed its id. The dashboard always waits for jobs that use it
 * (after-drain), so an update never breaks a running job.
 *
 * @param {any} node - The node row
 * @param {any} item - The CLI
 * @returns {Promise<boolean>} False when the owner backed out
 */
export const requestUpdate = async (node, item) => {
  const helper = item.id === SYSTEM_NODE_TARGET;
  const ok = await confirmAction({
    title: `Update ${item.label} on ${node.name}?`,
    body: helper
      ? `Vespiary files an approval for Node.js ${item.latest}. Once someone approves it, ${node.name} stops taking new jobs, waits for its jobs to finish, installs the release from nodejs.org and takes jobs again. The daemon runs it after a restart.`
      : `${node.name} stops taking new jobs, waits for jobs that use ${item.label} to finish, installs ${item.latest ?? 'the latest version'} and takes jobs again.`,
    confirmLabel: helper ? 'Ask for approval' : 'Update',
    danger: true,
    typed: item.id,
  });
  if (!ok) {
    return false;
  }

  const result = await api.post('/updates/apply', {
    node: node.id,
    target: item.id,
    version: item.latest ?? undefined,
    mode: 'after-drain',
    confirm: item.id,
  });
  const approval = result.request.approval;
  toast(
    approval
      ? `Approve ${approval.ref} on Approvals to update ${item.label} on ${node.name}.`
      : `${item.label} will update on ${node.name}.`,
    'ok'
  );

  return true;
};

const PACKAGE_NOTE =
  /^(\S+) owns (.+?)\. (Upgrading requires root\.|Run Homebrew as its owner\.)/;
const SERVICE_NOTE = 'Before restarting,';
const UPDATE_DOCS =
  'https://github.com/ovflowd/vespiary/blob/main/docs/updates.md';

/**
 * Group shared ownership instructions while retaining each package's name
 * and candidate in its own details.
 * @param {any[]} items - Components in this table
 * @returns {Map<string, string>} Shared guidance keyed by manager
 */
export const sharedPackageNotes = items => {
  const seen = new Set();
  const shared = new Map();
  for (const item of items) {
    const owner = item.note?.match(PACKAGE_NOTE);
    if (owner) {
      const [, manager, , guidance] = owner;
      if (seen.has(manager)) {
        shared.set(manager, guidance);
      }
      seen.add(manager);
    }
  }
  return shared;
};

/**
 * A short first line for the update details panel.
 * @param {any} item - The component
 * @param {RegExpMatchArray | null | undefined} owner - Package ownership from the report
 * @returns {string} The summary
 */
const guidanceSummary = (item, owner) => {
  if (owner) {
    return `${owner[1]} manages ${owner[2]}.`;
  }
  if (item.command?.startsWith(INSTALL_HELPER)) {
    return 'Install the Node.js update helper.';
  }
  if (item.install === 'npm') {
    return 'Installed with npm.';
  }
  if (item.note?.startsWith('unpacked straight into ')) {
    return 'Installed from an unpacked archive.';
  }
  if (item.restartPending) {
    return 'Restart the daemon to run the installed version.';
  }
  if (aheadOfRelease(item)) {
    return 'Running a pre-release.';
  }
  return item.source ? `Version source: ${item.source}.` : '';
};

/**
 * Whether a component's command brings anything newer. The latest version is
 * cached, so a current component can be ahead of it and its command would
 * install the older one. A checkout only pulls.
 * @param {any} item - The component
 * @param {string | null} pending - A fix the cached version does not have yet
 * @returns {boolean} True when it helps
 */
const helpfulCommand = (item, pending) =>
  item.state === 'outdated' ||
  item.restartPending ||
  (!pending &&
    (item.state !== 'current' ||
      item.install === 'checkout' ||
      hasFixableAdvisories(item)));

/**
 * Present older reports' prose alongside newer structured install fields.
 * @param {any} item - The component
 * @param {Map<string, string>} shared - Guidance repeated below the table
 * @returns {{ summary: string, detail: string, restart: string, command: string | null, root: boolean }} Update guidance
 */
const guidanceFor = (item, shared) => {
  const note = item.note ?? '';
  const owner = note.match(PACKAGE_NOTE);
  const root =
    /^sudo\s/.test(item.command ?? '') ||
    owner?.[3] === 'Upgrading requires root.';
  const pending = pendingFixNote(item);
  const command = helpfulCommand(item, pending) ? item.command : null;
  const start = note.indexOf(SERVICE_NOTE);
  const restart = start === -1 ? '' : note.slice(start);
  const detail = (start === -1 ? note : note.slice(0, start)).trim();
  const packageDetail = owner
    ? [
        shared.has(owner[1]) ? '' : owner[3],
        detail.slice(owner[0].length).trim(),
      ]
        .filter(Boolean)
        .join(' ')
    : detail;

  return {
    summary: guidanceSummary(item, owner),
    detail: [
      packageDetail,
      pending,
      root && !owner ? 'This command needs root.' : '',
    ]
      .filter(Boolean)
      .join(' '),
    restart,
    command: command ?? null,
    root,
  };
};

/**
 * Update instructions kept in the overlay, including the report's exact command.
 * @param {{ item: any, guidance: ReturnType<typeof guidanceFor>, docs?: boolean }} props - Component, instructions and docs link
 * @returns {Markup} The overlay content
 */
const Instructions = ({ item, guidance, docs }) => {
  const { summary, detail, restart, command } = guidance;
  const href = item.docsUrl?.startsWith('https://')
    ? item.docsUrl
    : UPDATE_DOCS;
  return html`
    ${summary ? html`<p><strong>${summary}</strong></p>` : null}
    ${detail ? html`<p>${detail}</p>` : null}
    ${restart ? html`<p>${restart}</p>` : null}
    ${command ? html`<${Snippet} text=${command} label="Copy command" caption=${`Command for ${item.label}`} />` : null}
    ${docs ? html`<p><a href=${href}>${item.label} update docs</a></p>` : null}
  `;
};

/**
 * How to update one component: Update, when the daemon does it itself, or a
 * panel with the manual instructions.
 *
 * @param {{ node: any, item: any, busy: boolean, reload?: () => Promise<void>, guidance: ReturnType<typeof guidanceFor> }}
 * props - The node, the component, whether an update is pending there, and a
 * reload
 * @returns {Markup} The cell's content
 */
const ItemAction = ({ node, item, busy, reload, guidance }) => {
  // A current system package with a fixable advisory still shows its
  // command: apt's lists may only be stale.
  if (
    item.state === 'current' &&
    !item.restartPending &&
    !hasFixableAdvisories(item) &&
    !pendingFixNote(item) &&
    !guidance.restart &&
    !aheadOfRelease(item)
  ) {
    return null;
  }

  if (
    reload &&
    item.applicable &&
    item.state === 'outdated' &&
    !item.restartPending
  ) {
    /** Asks for the update and reloads once it is queued. */
    const update = async () => {
      const done = await requestUpdate(node, item);
      if (done) {
        await reload();
      }
    };

    return html`<${ActionButton}
      class="small primary"
      disabled=${busy}
      title=${busy ? 'An update is already pending on this node' : undefined}
      onClick=${update}
      ><${Icon} name="updates" />Update<//
    >`;
  }

  if (!reload && !(guidance.command || guidance.restart)) {
    return null;
  }

  return html`<${Toggletip}
    label=${`How to update ${item.label}`}
    icon=${'How to update'}
    triggerClass="small ghost"
    class="update-guidance"
    ><${Instructions}
      item=${item}
      guidance=${guidance}
      docs=${!guidance.command}
  /><//>`;
};

/**
 * A component's name and the button that shows its advisories.
 *
 * @param
 * {{ item: any, open: boolean, controls: string, onToggle: () => void }}
 * props - The component, whether its advisories show, their row's id, and
 * the toggle
 * @returns {Markup} The header cell
 */
const ComponentName = ({ item, open, controls, onToggle }) =>
  html`<th scope="row">
    ${item.label}
    <${AdvisoryToggle}
      item=${item}
      open=${open}
      controls=${controls}
      onToggle=${onToggle}
    />
  </th>`;

/**
 * Report status and optional guidance alongside the installed version.
 * @param {{ item: any, guidance: ReturnType<typeof guidanceFor> }} props - The component and its guidance
 * @returns {Markup} The status and its description
 */
const ItemStatus = ({ item, guidance }) => {
  const ahead = aheadOfRelease(item);
  const root =
    guidance.root && item.state === 'outdated' && !item.restartPending;
  let text = STATE_LABELS[item.state] ?? item.state;
  if (ahead) {
    text = 'pre-release';
  } else if (item.restartPending) {
    text = 'restart pending';
  } else if (root) {
    text = 'needs root';
  }
  const tone =
    ahead || item.restartPending
      ? 'info'
      : (STATE_TONES[item.state] ?? 'neutral');
  const description = [guidance.summary, guidance.detail, guidance.restart]
    .filter(Boolean)
    .join(' ');

  return html`<${Badge} tone=${tone}>${sentenceCase(text)}<//>${
      description || guidance.command
        ? html`<${Toggletip}
            label=${`${item.label} update details`}
            preview=${description || 'Command for this component.'}
            icon=${html`<${Icon} name="info" />`}
            triggerClass="small icon ghost update-info"
            class="update-guidance"
            ><${Instructions} item=${item} guidance=${guidance}
          /><//>`
        : null
    }`;
};

/**
 * One component with optional advisories below it.
 * @param {{ node?: any, item: any, busy?: boolean, reload?: () => Promise<void>, open?: boolean, shared: Map<string, string> }} props - Component, actions and shared guidance
 * @returns {Markup} The component and advisory rows
 */
export const UpdateRow = ({
  node,
  item,
  busy = false,
  reload,
  open: shown = false,
  shared,
}) => {
  const [open, setOpen] = useState(shown);
  const id = usePrefixedId('advisories');
  const guidance = guidanceFor(item, shared);

  return html`<tr class="component-update-row">
      <${ComponentName}
        item=${item}
        open=${open}
        controls=${id}
        onToggle=${() => setOpen(!open)}
      />
      <td class="version-cell">
        <div class="update-versions">
          <span class="version">${item.installed ?? DASH}</span>
          <${ItemStatus} item=${item} guidance=${guidance} />
          ${
            (item.state !== 'current' || item.restartPending) &&
            item.latest &&
            item.latest !== item.installed
              ? html`<span class="version">→ ${item.latest}</span>`
              : null
          }
        </div>
      </td>
      <td>
        <div class="update-actions control-row" data-size="small">
          <${ItemAction}
            node=${node}
            item=${item}
            busy=${busy}
            reload=${reload}
            guidance=${guidance}
          />
          <${ReleaseButton} item=${item} />
        </div>
      </td>
    </tr>
    ${open ? html`<${AdvisoryRow} item=${item} id=${id} columns=${3} />` : null}`;
};
