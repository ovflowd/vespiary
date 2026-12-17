import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { TextField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { Notice } from '../../components/notice.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import {
  ACTIONS_COLUMN,
  Badge,
  Card,
  CliHint,
  DataTable,
  Empty,
  ErrorNotice,
  Loaded,
  Time,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { DASH } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import {
  describePasskeyError,
  passkeySupportProblem,
  refreshAuth,
  registerPasskey,
} from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Registers a passkey on this device for the signed-in user.
 *
 * @param {{ onAdded: () => Promise<void> }} props - Called after a passkey was
 * added
 * @returns {Markup} The card
 */
const AddPasskey = ({ onAdded }) => {
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const problem = passkeySupportProblem();

  /** @param {SubmitEvent} event - The form's submit */
  const add = async event => {
    event.preventDefault();
    setBusy(true);

    try {
      await registerPasskey({ label: label.trim() || 'passkey' });
      toast('Passkey added.', 'ok');
      setLabel('');
      await onAdded();
    } catch (error) {
      toast(describePasskeyError(error), 'danger');
    } finally {
      setBusy(false);
    }
  };

  return html`<${Card} title="Add a passkey on this device">
    ${problem ? html`<${Notice} tone="warn"><p>${problem}</p><//>` : null}
    <form class="row" onSubmit=${add}>
      <div class="spacer">
        <${TextField}
          label="Name"
          value=${label}
          onInput=${setLabel}
          placeholder="e.g. phone, YubiKey"
        />
      </div>
      <button
        type="submit"
        class="primary"
        disabled=${busy || Boolean(problem)}
        aria-busy=${busy ? 'true' : undefined}
      >
        <${Icon} name="key" />Add passkey
      </button>
    </form>
    <p class="muted small">
      For another device, create an invite link instead.
    </p>
  <//>`;
};

/**
 * One passkey row, with a remove button.
 *
 * @param {{ passkey: any, onRemove: (passkey: any) => Promise<void> }} props
 * - The passkey and the remove action
 * @returns {Markup} The table row
 */
const PasskeyRow = ({ passkey, onRemove }) =>
  html`<tr>
    <th scope="row">
      ${passkey.label}
      ${passkey.current ? html` <${Badge} tone="info" plain=${true}>this session<//>` : null}
    </th>
    <td><${Time} at=${passkey.createdAt} /></td>
    <td><${Time} at=${passkey.lastUsedAt} /></td>
    <td class="small">${passkey.transports.join(', ') || DASH}</td>
    <${ActionsCell}>
      <${ActionButton}
        class="small icon danger"
        onClick=${() => onRemove(passkey)}
        label=${`Remove passkey ${passkey.label}`}
      >
        <${Icon} name="trash" />
      <//>
    <//>
  </tr>`;

/**
 * The passkeys of this dashboard: add one here, remove any.
 *
 * @returns {Markup} The panel
 */
export const PasskeysPanel = () => {
  const passkeys = useResource(
    signal => api.get('/auth/passkeys', { signal }),
    []
  );
  /** @type {any[]} */
  const list = passkeys.data?.passkeys ?? [];

  /** @param {any} passkey - The passkey to remove after a confirmation */
  const remove = async passkey => {
    const ok = await confirmAction({
      title: `Remove passkey “${passkey.label}”?`,
      body: passkey.current
        ? 'This is the passkey you signed in with: you are signed out.'
        : 'Its sessions end and it can no longer sign in.',
      confirmLabel: 'Remove passkey',
      danger: true,
    });
    if (!ok) {
      return;
    }

    await api.del(`/auth/passkeys/${encodeURIComponent(passkey.id)}`);
    toast('Passkey removed.', 'ok');

    if (passkey.current) {
      await refreshAuth();
    } else {
      await passkeys.reload();
    }
  };

  return html`<div class="stack">
    <${AddPasskey} onAdded=${passkeys.reload} />
    <${ErrorNotice} error=${passkeys.error} retry=${passkeys.reload} />
    <${Loaded}
      loading=${passkeys.loading}
      empty=${!passkeys.error && list.length === 0}
      fallback=${html`<${Card}><${Empty} title="No passkeys">Add one above to sign in from this device.<//><//>`}
    >
      <${DataTable}
        card=${true}
        caption="Passkeys"
        columns=${['Name', 'Added', 'Last used', 'Transports', ACTIONS_COLUMN]}
      >
        ${list.map(passkey => html`<${PasskeyRow} passkey=${passkey} onRemove=${remove} />`)}
      <//>
    <//>
    <${CliHint} cli=${'vespiary auth passkeys · vespiary auth revoke <id>'} />
  </div>`;
};
