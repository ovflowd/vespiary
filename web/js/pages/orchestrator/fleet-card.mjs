import { useState } from 'preact/hooks';

import {
  confirmAction,
  DialogActions,
  Modal,
} from '../../components/dialog.mjs';
import { SelectField, TextField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import {
  ACTIONS_COLUMN,
  Badge,
  Card,
  DataTable,
  ErrorNotice,
  Loading,
  StateBadge,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { PROVIDERS } from '../../lib/constants.mjs';
import { compact, DASH, usd } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** The orchestrator the section's own fields configure; it is never removed. */
export const MAIN = 'main';

const PROVIDER_OPTIONS = PROVIDERS.map(item => ({
  value: item.id,
  label: item.label,
}));

const MODE_OPTIONS = [
  { value: 'tmux', label: 'tmux (long-lived session)' },
  { value: 'headless', label: 'headless (one turn per wake-up)' },
];

const COLUMNS = [
  { label: 'Orchestrator' },
  { label: 'State' },
  { label: 'Provider' },
  { label: 'Holds', class: 'num' },
  { label: 'Tokens today', class: 'num' },
  ACTIONS_COLUMN,
];

/**
 * Adds an orchestrator with its own provider, model and mode.
 *
 * @param {{ open: boolean, onClose: () => void, onAdded: (id: string) => void }}
 * props - Whether the dialog is open, and its handlers
 * @returns {Markup} The dialog
 */
const AddDialog = ({ open, onClose, onAdded }) => {
  const [draft, setDraft] = useState({
    id: '',
    provider: 'claude',
    model: '',
    mode: 'tmux',
  });
  /**
   * @param {string} key - The field
   * @param {string} value - Its new value
   */
  const set = (key, value) => setDraft({ ...draft, [key]: value });
  /** Sends the new orchestrator. */
  const add = async () => {
    try {
      await api.post('/orchestrators', {
        id: draft.id.trim(),
        provider: draft.provider,
        model: draft.model.trim() || null,
        mode: draft.mode,
      });
      toast(`Orchestrator ${draft.id} added.`, 'ok');
      onAdded(draft.id.trim());
      onClose();
    } catch (error) {
      toast(/** @type {Error} */ (error).message, 'danger');
    }
  };

  return html`<${Modal}
    open=${open}
    title="Add an orchestrator"
    onClose=${onClose}
    onSubmit=${add}
  >
    <${TextField}
      label="Name"
      value=${draft.id}
      onInput=${(/** @type {string} */ value) => set('id', value)}
      hint="Lowercase letters, digits and dashes, such as work or night."
      required=${true}
    />
    <${SelectField}
      label="Provider"
      value=${draft.provider}
      onChange=${(/** @type {string} */ value) => set('provider', value)}
      options=${PROVIDER_OPTIONS}
    />
    <${TextField}
      label="Model"
      value=${draft.model}
      onInput=${(/** @type {string} */ value) => set('model', value)}
      placeholder="provider default"
    />
    <${SelectField}
      label="Mode"
      value=${draft.mode}
      onChange=${(/** @type {string} */ value) => set('mode', value)}
      options=${MODE_OPTIONS}
    />
    <${DialogActions} onCancel=${onClose} label="Add" />
  <//>`;
};

/**
 * Removes an orchestrator after asking.
 *
 * @param {string} id - The orchestrator
 * @returns {Promise<boolean>} False when the user backed out
 */
const removeOrchestrator = async id => {
  const ok = await confirmAction({
    title: `Remove orchestrator ${id}?`,
    body: 'Its session ends and its token is revoked. The requests and jobs it held move to the others.',
    confirmLabel: 'Remove',
    danger: true,
  });
  if (!ok) {
    return false;
  }

  await api.del(`/orchestrators/${encodeURIComponent(id)}`);
  toast(`Orchestrator ${id} removed.`, 'ok');

  return true;
};

/**
 * One orchestrator's row.
 *
 * @param
 * {{ item: any, selected: boolean, onSelect: (id: string) => void, onRemove: (id: string) => void }}
 * props - Its status, whether it is shown below, and the handlers
 * @returns {Markup} The row
 */
const FleetRow = ({ item, selected, onSelect, onRemove }) => {
  const usage = item.usageToday;
  const tokens = usage ? usage.inputTokens + usage.outputTokens : null;

  return html`<tr class=${selected ? 'selected' : undefined}>
    <td>
      <button
        type="button"
        class="ghost small"
        aria-pressed=${selected ? 'true' : 'false'}
        onClick=${() => onSelect(item.id)}
      >
        ${item.id}
      </button>
    </td>
    <td>
      <${StateBadge} state=${item.state} />
      ${item.usageLimited ? html` <${Badge} tone="warn" plain=${true}>usage limit<//>` : null}
      ${item.enabled === false ? html` <${Badge} tone="warn" plain=${true}>disabled<//>` : null}
    </td>
    <td>${item.provider ?? DASH}${item.model ? ` · ${item.model}` : ''}</td>
    <td class="num">${item.claims ?? 0}</td>
    <td class="num">
      ${tokens === null ? DASH : compact(tokens)}${usage?.costUsd ? ` · ${usd(usage.costUsd)}` : ''}
    </td>
    <${ActionsCell}>
      ${
        item.id === MAIN
          ? null
          : html`<button
              type="button"
              class="small danger"
              onClick=${() => onRemove(item.id)}
            >
              <${Icon} name="trash" />Remove
            </button>`
      }
    <//>
  </tr>`;
};

/**
 * How new work is shared out.
 *
 * @param {{ routing?: string }} props - The routing setting
 * @returns {Markup} The note
 */
const RoutingNote = ({ routing }) =>
  routing
    ? html`<p class="muted small">
        New requests and finished jobs go to the
        ${
          routing === 'round-robin'
            ? 'next orchestrator in turn'
            : 'one holding the least'
        };
        one paused on a usage limit hands its share to the others.
      </p>`
    : null;

/**
 * Every orchestrator with its state, the work it holds and its usage today;
 * picking one shows it below.
 *
 * @param
 * {{ fleet: { data: any, error: Error | null, loading: boolean, reload: () => Promise<void> }, selected: string, onSelect: (id: string) => void }}
 * props - GET /orchestrators, the shown orchestrator and its setter
 * @returns {Markup} The card
 */
export const FleetCard = ({ fleet, selected, onSelect }) => {
  const [adding, setAdding] = useState(false);
  const items = fleet.data?.orchestrators ?? [];
  /** @param {string} id - The orchestrator to remove */
  const onRemove = async id => {
    try {
      const removed = await removeOrchestrator(id);
      if (removed && id === selected) {
        onSelect(MAIN);
      }

      await fleet.reload();
    } catch (error) {
      toast(/** @type {Error} */ (error).message, 'danger');
    }
  };

  return html`<${Card}
      title="Orchestrators"
      actions=${html`<button
        type="button"
        class="small"
        onClick=${() => setAdding(true)}
      >
        <${Icon} name="plus" />Add
      </button>`}
    >
      <${ErrorNotice} error=${fleet.error} retry=${fleet.reload} />
      ${
        fleet.loading && !fleet.data
          ? html`<${Loading} />`
          : html`<${DataTable} caption="Orchestrators" columns=${COLUMNS}>
              ${items.map(
                (/** @type {any} */ item) =>
                  html`<${FleetRow}
                    key=${item.id}
                    item=${item}
                    selected=${item.id === selected}
                    onSelect=${onSelect}
                    onRemove=${onRemove}
                  />`
              )}
            <//>`
      }
      <${RoutingNote} routing=${fleet.data?.routing} />
    <//>
    <${AddDialog}
      open=${adding}
      onClose=${() => setAdding(false)}
      onAdded=${(/** @type {string} */ id) => {
        void fleet.reload();
        onSelect(id);
      }}
    />`;
};
