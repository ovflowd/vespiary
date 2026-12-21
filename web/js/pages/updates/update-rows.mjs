import { useState } from 'preact/hooks';

import { AdvisoryRow, AdvisoryToggle } from '../../components/advisories.mjs';
import { ActionButton, CopyCommand } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { ReleaseButton } from '../../components/release-history.mjs';
import { Badge, usePrefixedId } from '../../components/ui.mjs';
import { hasFixableAdvisories, pendingFixNote } from '../../lib/advisories.mjs';
import { api } from '../../lib/api.mjs';
import { DASH } from '../../lib/format.mjs';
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

/**
 * How to update a component that Vespiary does not update itself, as a short
 * badge with the whole sentence in its tooltip, and its command to copy.
 *
 * @param {any} item - The component
 * @returns {{ text: string, tone: Tone, detail: string } | null} The badge,
 * or null when there is nothing to do
 */
const manualStep = item => {
  if (item.state === 'waiting') {
    return { text: STATE_LABELS.waiting, tone: 'info', detail: item.note };
  }
  const pending = pendingFixNote(item);
  if (pending) {
    return { text: 'check again', tone: 'info', detail: pending };
  }

  if (item.restartPending) {
    return {
      text: 'restart pending',
      tone: 'info',
      detail:
        item.note ?? 'Installed; restart the daemon to run the new version.',
    };
  }

  if (!item.command) {
    return null;
  }

  return item.id === SYSTEM_NODE_TARGET &&
    item.command.startsWith(INSTALL_HELPER)
    ? {
        text: 'helper needed',
        tone: 'warn',
        detail:
          item.note ??
          `Install the update helper on the node once, as root, then Vespiary updates ${item.label} itself.`,
      }
    : {
        text: 'manual',
        tone: 'neutral',
        detail:
          item.note ?? `Run the command on the node to update ${item.label}.`,
      };
};

/**
 * How to update one component: Update, when the daemon does it itself, or a
 * short badge saying what is left to do (see `manualStep`) with its command
 * to copy; nothing when it is up to date.
 *
 * @param {{ node: any, item: any, busy: boolean, reload: () => Promise<void> }}
 * props - The node, the component, whether an update is pending there, and a
 * reload
 * @returns {Markup} The cell's content
 */
const ItemAction = ({ node, item, busy, reload }) => {
  // A current system package with a fixable advisory still shows its
  // command: apt's lists may only be stale.
  if (
    item.state === 'current' &&
    !item.restartPending &&
    !hasFixableAdvisories(item) &&
    !pendingFixNote(item)
  ) {
    return null;
  }

  if (item.applicable && item.state === 'outdated' && !item.restartPending) {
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

  return manualAction(item);
};

/**
 * Render the manual instructions, including reports from older nodes.
 *
 * @param {any} item - The component
 * @returns {Markup} The command or documentation
 */
const manualAction = item => {
  const step = manualStep(item);
  if (!step || (item.state === 'outdated' && !item.command)) {
    const href = item.docsUrl?.startsWith('https://')
      ? item.docsUrl
      : 'https://github.com/ovflowd/vespiary/blob/main/docs/updates.md';
    return html`<span class="muted small"
      >No automatic way to update: see
      <a href=${href}>${item.label} update docs</a></span
    >`;
  }

  return html`<span class="row nowrap">
    <${Badge} tone=${step.tone} detail=${step.detail}>${step.text}<//>
    ${item.command && (item.state === 'outdated' || (!pendingFixNote(item) && !item.restartPending)) ? html`<${CopyCommand} command=${item.command} name=${`Copy the command that updates ${item.label}`} />` : null}
  </span>`;
};

/**
 * A component's versions on one line: installed, then latest when it
 * differs. Long ones, such as Ubuntu's, wrap.
 *
 * @param {{ item: any }} props - The component
 * @returns {Markup} The versions
 */
const Versions = ({ item }) => {
  const installed =
    item.state === 'missing' ? STATE_LABELS.missing : (item.installed ?? DASH);

  return item.state !== 'waiting' &&
    item.latest &&
    item.latest !== item.installed
    ? html`<span class="version">${installed}</span> →
        <span class="version">${item.latest}</span>`
    : html`<span class="version">${installed}</span>`;
};

/**
 * A component's name, with where its latest version comes from, muted, and
 * the button that shows its advisories.
 *
 * @param
 * {{ item: any, open: boolean, controls: string, onToggle: () => void }}
 * props - The component, whether its advisories show, their row's id, and
 * the toggle
 * @returns {Markup} The header cell
 */
const ComponentName = ({ item, open, controls, onToggle }) =>
  html`<th scope="row">
    ${item.label}${item.source ? html` <span class="muted small">${item.source}</span>` : null}
    <${AdvisoryToggle}
      item=${item}
      open=${open}
      controls=${controls}
      onToggle=${onToggle}
    />
  </th>`;

/**
 * The status badge of a component, a Vespiary prerelease ahead of every
 * release included, with its note below.
 *
 * @param {{ item: any }} props - The component
 * @returns {Markup} The badge and note
 */
const ItemStatus = ({ item }) => {
  const ahead = aheadOfRelease(item);

  return html`<${Badge}
      tone=${ahead ? 'info' : (STATE_TONES[item.state] ?? 'neutral')}
      >${ahead ? 'pre-release' : (STATE_LABELS[item.state] ?? item.state)}<//
    >
    ${item.restartPending ? html` <${Badge} tone="info">restart pending<//>` : null}
    ${item.note ? html`<div class="muted small">${item.note}</div>` : null}`;
};

/**
 * One component with an update, and what to do about it, with its
 * advisories in a row of their own under it once shown.
 *
 * @param {{ node: any, item: any, busy: boolean, reload: () => Promise<void>, open?: boolean }}
 * props - The node, the component, whether an update is pending, a reload,
 * and whether its advisories start shown
 * @returns {Markup} The rows
 */
export const UpdateRow = ({
  node,
  item,
  busy,
  reload,
  open: shown = false,
}) => {
  const [open, setOpen] = useState(shown);
  const id = usePrefixedId('advisories');

  return html`<tr>
      <${ComponentName}
        item=${item}
        open=${open}
        controls=${id}
        onToggle=${() => setOpen(!open)}
      />
      <td class="version-cell">
        <${Versions} item=${item} /><${ReleaseButton} item=${item} />
        ${item.install === 'package' && item.kind !== 'system' ? html`<div class="muted small">${item.note}</div>` : null}
      </td>
      <td>
        <${ItemAction}
          node=${node}
          item=${item}
          busy=${busy}
          reload=${reload}
        />
      </td>
    </tr>
    ${open ? html`<${AdvisoryRow} item=${item} id=${id} columns=${3} />` : null}`;
};

/**
 * One component with its versions, where the latest came from and its
 * status, and its advisories in a row of their own under it once shown.
 *
 * @param {{ item: any }} props - The component
 * @returns {Markup} The rows
 */
export const InfoRow = ({ item }) => {
  const [open, setOpen] = useState(false);
  const id = usePrefixedId('advisories');

  return html`<tr>
      <${ComponentName}
        item=${item}
        open=${open}
        controls=${id}
        onToggle=${() => setOpen(!open)}
      />
      <td class="version-cell">
        <${Versions} item=${item} /><${ReleaseButton} item=${item} />
      </td>
      <td><${ItemStatus} item=${item} /></td>
    </tr>
    ${open ? html`<${AdvisoryRow} item=${item} id=${id} columns=${3} />` : null}`;
};
