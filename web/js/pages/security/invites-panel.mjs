import { useState } from 'preact/hooks';

import { SecretOnce } from '../../components/buttons.mjs';
import { Modal } from '../../components/dialog.mjs';
import {
  FormActions,
  SelectField,
  TextField,
} from '../../components/fields.mjs';
import { Card, CliHint, ErrorNotice, Time } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { dateTime, numberInput } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Default lifetime of an invite. */
const DEFAULT_TTL_HOURS = 24;

const TTL_OPTIONS = [
  { value: '1', label: '1 hour' },
  { value: '24', label: '24 hours' },
  { value: '168', label: '7 days' },
];

/**
 * Creates an invite link for another device or person.
 *
 * @param {{ onCreated: (invite: any) => Promise<void> }} props - Called with
 * the new invite
 * @returns {Markup} The card
 */
const CreateInvite = ({ onCreated }) => {
  const [label, setLabel] = useState('');
  const [ttlHours, setTtlHours] = useState(String(DEFAULT_TTL_HOURS));

  /** @param {SubmitEvent} event - The form's submit */
  const create = async event => {
    event.preventDefault();

    try {
      const invite = await api.post('/auth/invites', {
        label: label.trim(),
        ttlHours: numberInput(ttlHours, DEFAULT_TTL_HOURS),
      });
      setLabel('');
      await onCreated(invite);
    } catch (error) {
      toastError(error);
    }
  };

  return html`<${Card} title="Invite another device or person">
    <form class="form" onSubmit=${create}>
      <div class="form-grid">
        <${TextField}
          label="Name for the new passkey"
          value=${label}
          onInput=${setLabel}
          required=${true}
          placeholder="Alice's laptop"
        />
        <${SelectField}
          label="Valid for"
          value=${ttlHours}
          onChange=${setTtlHours}
          options=${TTL_OPTIONS}
        />
      </div>
      <${FormActions}>
        <button type="submit" class="primary" disabled=${!label.trim()}>
          Create invite link
        </button>
      <//>
    </form>
    <p class="muted small">
      Whoever opens the link can add a passkey with full admin rights, once.
      Send it privately.
    </p>
  <//>`;
};

/**
 * The open invites, each with a withdraw button.
 *
 * @param {{ list: any[], onWithdraw: (invite: any) => Promise<void> }} props
 * - The invites and the withdraw action
 * @returns {Markup} The list, or a note when there is none
 */
const OpenInvites = ({ list, onWithdraw }) => {
  if (list.length === 0) {
    return html`<p class="muted">No open invites.</p>`;
  }

  return html`<ul class="bar-list">
    ${list.map(
      invite =>
        html`<li class="row between">
          <span>${invite.label}</span>
          <span class="row">
            <span class="muted small"
              >expires <${Time} at=${invite.expiresAt}
            /></span>
            <button
              type="button"
              class="small"
              onClick=${() => onWithdraw(invite)}
            >
              Withdraw
            </button>
          </span>
        </li>`
    )}
  </ul>`;
};

/**
 * Shows a new invite link once.
 *
 * @param {{ invite: any, onClose: () => void }} props - The created invite, and
 * the close handler
 * @returns {Markup} The dialog
 */
const InviteLinkDialog = ({ invite, onClose }) =>
  html`<${Modal} open=${Boolean(invite)} title="Invite link" onClose=${onClose}>
    ${
      invite
        ? html`<${SecretOnce}
              value=${invite.url}
              note=${`Works once, until ${dateTime(invite.expiresAt)}. It is not shown again.`}
            />
            <${FormActions}>
              <button type="button" class="primary" onClick=${onClose}>
                Done
              </button>
            <//>`
        : null
    }
  <//>`;

/**
 * Invite links that let another device or person add a passkey.
 *
 * @returns {Markup} The panel
 */
export const InvitesPanel = () => {
  const invites = useResource(
    signal => api.get('/auth/invites', { signal }),
    []
  );
  const [created, setCreated] = useState(/** @type {any} */ (null));

  /** @param {any} invite - The invite just created */
  const onCreated = async invite => {
    setCreated(invite);
    await invites.reload();
  };
  /** @param {{ idHash: string }} invite - The invite to withdraw */
  const withdraw = async invite => {
    try {
      await api.del(`/auth/invites/${encodeURIComponent(invite.idHash)}`);
      toast('Invite withdrawn.', 'ok');
      await invites.reload();
    } catch (error) {
      toastError(error);
    }
  };

  return html`<div class="stack">
    <${CreateInvite} onCreated=${onCreated} />
    <${ErrorNotice} error=${invites.error} retry=${invites.reload} />
    <${OpenInvites}
      list=${invites.data?.invites ?? []}
      onWithdraw=${withdraw}
    />
    <${CliHint}
      cli=${'vespiary auth invite --label "my phone" · vespiary auth uninvite <id>'}
    />
    <${InviteLinkDialog} invite=${created} onClose=${() => setCreated(null)} />
  </div>`;
};
