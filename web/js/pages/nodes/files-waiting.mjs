import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { ACTIONS_COLUMN, DataTable } from '../../components/ui/data-table.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { bytes } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * What a drop became, for a toast: it landed, waits for the person on the
 * node, or waits for a node that is asleep.
 *
 * @param {any} node - The node
 * @param {any} landed - What the drop answered
 * @returns {string} The message
 */
export const dropMessage = (node, landed) => {
  if (landed.queued) {
    return `${node.name} is asleep. ${landed.name} is sent when it is back.`;
  }

  if (landed.held) {
    return `${landed.name} waits on ${node.name} until someone there accepts it.`;
  }

  return `Dropped ${landed.name} on ${node.name}.`;
};

/**
 * Drops the primary keeps for a satellite that is asleep, each to cancel.
 * They go to the node once its tunnel is back, for up to a week.
 *
 * @param {{ node: any }} props - The node
 * @returns {Markup} The list, why it did not load, or nothing while none
 * waits
 */
export const QueuedDrops = ({ node }) => {
  const queue = useResource(
    signal =>
      api.get(`/nodes/${encodeURIComponent(node.id)}/files/queue`, {
        signal,
      }),
    [node.id],
    { events: ['changed.node', 'approval.*'], intervalMs: 60_000 }
  );
  /** @type {any[]} */
  const drops = queue.data?.drops ?? [];
  const failed = html`<${ErrorNotice}
    error=${queue.error}
    retry=${queue.reload}
    title="Couldn’t load the queued drops"
  />`;

  if (drops.length === 0) {
    return queue.error ? failed : null;
  }

  /**
   * Cancels one queued drop and reloads.
   *
   * @param {any} drop - The drop
   * @returns {Promise<void>}
   */
  const cancel = async drop => {
    try {
      await api.del(
        `/nodes/${encodeURIComponent(node.id)}/files/queue/${encodeURIComponent(drop.id)}`
      );
      toast(`Cancelled ${drop.name}.`, 'ok');
      await queue.reload();
    } catch (error) {
      toastError(error);
    }
  };

  return html`<section class="stack">
    <h3>Waiting for ${node.name} to wake up</h3>
    ${failed}
    <${DataTable}
      class="table-wrap stacked-table"
      caption="Queued drops"
      columns=${['File', 'Root', 'Size', 'Expires', ACTIONS_COLUMN]}
    >
      ${drops.map(
        drop =>
          html`<tr key=${drop.id}>
            <td class="break-anywhere">${drop.name}</td>
            <td data-label="Root" class="break-anywhere">${drop.root}</td>
            <td data-label="Size" class="nowrap">${bytes(drop.size)}</td>
            <td data-label="Expires" class="nowrap">
              <${Time} at=${drop.expiresAt} />
            </td>
            <${ActionsCell}>
              <${ActionButton} class="small" onClick=${() => cancel(drop)}
                ><${Icon} name="stop" />Cancel<//
              >
            <//>
          </tr>`
      )}
    <//>
  </section>`;
};

/**
 * What a hold is, in a few words.
 *
 * @param {any} hold - The hold
 * @returns {string} The description
 */
const holdLabel = hold =>
  hold.kind === 'drop'
    ? `Drop ${hold.path} into ${hold.root}`
    : `Fetch ${hold.root}/${hold.path}${hold.allowedUntil ? ' (allowed)' : ''}`;

/**
 * Asks before a hold is accepted, with the file it is about: the row below
 * takes its place once it is decided, and accepting cannot be taken back.
 *
 * @param {any} node - This node
 * @param {any} hold - The hold
 * @returns {Promise<boolean>} True when confirmed
 */
const confirmAccept = (node, hold) => {
  const drop = hold.kind === 'drop';
  const file = html`<code class="break-anywhere"
    >${drop ? hold.path : `${hold.root}/${hold.path}`}</code
  >`;

  return confirmAction({
    title: drop ? 'Accept this drop?' : 'Accept this fetch?',
    body: drop
      ? html`<p>
          ${file} (${bytes(hold.size)}) lands in ${hold.root} on ${node.name}.
        </p>`
      : html`<p>${node.name} may send ${file} to its primary.</p>`,
    confirmLabel: 'Accept',
  });
};

/**
 * One held drop or fetch, with its buttons; one already allowed can only be
 * rejected.
 *
 * @param {{ hold: any, decide: (hold: any, decision: 'accept' | 'reject') => void }}
 * props - The hold and what the buttons do
 * @returns {Markup} The row
 */
const HoldRow = ({ hold, decide }) =>
  html`<tr>
    <td class="small break-anywhere">${holdLabel(hold)}</td>
    <td data-label="Size" class="nowrap">${bytes(hold.size)}</td>
    <td data-label="Asked" class="nowrap"><${Time} at=${hold.at} /></td>
    <${ActionsCell}>
      ${
        hold.allowedUntil
          ? null
          : html`<${ActionButton}
              class="small primary"
              opensDialog
              onClick=${() => decide(hold, 'accept')}
              ><${Icon} name="check" />Accept<//
            >`
      }
      <${ActionButton}
        class="small danger"
        onClick=${() => decide(hold, 'reject')}
        ><${Icon} name="close" />Reject<//
      >
    <//>
  </tr>`;

/**
 * Drops and fetches this node holds for the person at it, to accept or
 * reject. Only this node's own dashboard and CLI see them: its primary can't
 * answer for the person sitting here.
 *
 * @param {{ node: any }} props - This node
 * @returns {Markup} The list, why it did not load, or nothing while none
 * waits
 */
export const HeldFiles = ({ node }) => {
  const held = useResource(signal => api.get('/files/held', { signal }), [], {
    events: ['changed.node', 'approval.*'],
    intervalMs: 60_000,
  });
  /** @type {any[]} */
  const holds = held.data?.holds ?? [];
  const failed = html`<${ErrorNotice}
    error=${held.error}
    retry=${held.reload}
    title="Couldn’t load the held drops and fetches"
  />`;

  if (holds.length === 0) {
    return held.error ? failed : null;
  }

  /**
   * Accepts, once the person confirmed, or rejects one hold and reloads.
   *
   * @param {any} hold - The hold
   * @param {'accept' | 'reject'} decision - The decision
   * @returns {Promise<void>}
   */
  const decide = async (hold, decision) => {
    const id = encodeURIComponent(hold.id);
    if (decision === 'accept') {
      const sure = await confirmAccept(node, hold);
      if (!sure) {
        return;
      }
    }

    try {
      await (decision === 'accept'
        ? api.post(`/files/held/${id}/accept`, {})
        : api.post(`/files/held/${id}/reject`, {}));
      toast(decision === 'accept' ? 'Accepted.' : 'Rejected.', 'ok');
      await held.reload();
    } catch (error) {
      toastError(error);
    }
  };

  return html`<section class="stack">
    <h3>Waiting for you on ${node.name}</h3>
    ${failed}
    <p class="muted small">
      ${node.name} asks before it lands a drop, and before it serves a fetch
      from a read root if its config says so. Its primary can't answer these for
      you.
    </p>
    <${DataTable}
      class="table-wrap stacked-table"
      caption="Held drops and fetches"
      columns=${['What', 'Size', 'Asked', ACTIONS_COLUMN]}
    >
      ${holds.map(hold => html`<${HoldRow} key=${hold.id} hold=${hold} decide=${decide} />`)}
    <//>
  </section>`;
};
