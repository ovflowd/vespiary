import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import {
  describePasskeyError,
  deviceLabel,
  passkeySupportProblem,
  refreshAuth,
  registerPasskey,
} from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';
import { useRecords } from '../../lib/use-pagination.mjs';
import { usePrefixedId } from '../../lib/use-prefixed-id.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { ActionButton } from '../buttons/action-button.mjs';
import { confirmAction } from '../dialog.mjs';
import { SelectField } from '../fields/select-field.mjs';
import { TextField } from '../fields/text-field.mjs';
import { FormFooter } from '../forms/form-footer.mjs';
import { Icon } from '../icons.mjs';
import { PasskeyDetails } from '../sessions-table.mjs';
import { Tooltip } from '../tooltip.mjs';
import { Time } from '../ui/time.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {{ passkeys: any[], invites: any[] }} Access */

/**
 * Every passkey and open invite, each with the person it belongs to.
 *
 * @param {AbortSignal} signal - Cancels the requests
 * @returns {Promise<Access>} The passkeys and invites
 */
const loadAccess = async signal => {
  const passkeys = await api.get('/auth/passkeys', { signal });
  const invites = await api.get('/auth/invites', { signal });

  return { passkeys: passkeys.passkeys, invites: invites.invites };
};

/**
 * A person's share of the passkeys and invites.
 *
 * @param {Access | null | undefined} access - Everyone's
 * @param {any} person - The person
 * @returns {Access} Theirs
 */
export const accessOf = (access, person) => {
  /**
   * Whether a passkey or invite is the person's.
   *
   * @param {any} item - The passkey or invite
   * @returns {boolean} True for theirs
   */
  const own = item => item.person?.id === person.id;

  return {
    passkeys: access?.passkeys.filter(own) ?? [],
    invites: access?.invites.filter(own) ?? [],
  };
};

/**
 * Everyone's passkeys and invites, which only an owner reads, and a reload of
 * them with the people.
 *
 * @param {{ reload: () => Promise<void> }} people - The people's resource
 * @param {boolean} [owner] - Whether the viewer is an owner
 * @returns
 * {{ access: ReturnType<typeof useResource<Access>>, reload: () => Promise<void> }}
 * The passkeys and invites, and the reload
 */
export const useAccess = (people, owner = true) => {
  const access = useResource(
    signal => (owner ? loadAccess(signal) : Promise.resolve(undefined)),
    [owner],
    { events: ['changed.person', 'changed.auth'], intervalMs: 60_000 }
  );
  /** Reloads the people, their passkeys and invites. */
  const reload = async () => {
    await people.reload();
    await access.reload();
  };

  return { access, reload };
};

/**
 * Removes a passkey after a confirmation; removing the one this browser signed
 * in with signs it out.
 *
 * @param {any} passkey - The passkey, from GET /auth/passkeys
 * @param {() => Promise<void>} reload - Reloads the people and passkeys
 * @returns {Promise<void>}
 */
const removePasskey = async (passkey, reload) => {
  const ok = await confirmAction({
    title: `Remove passkey “${passkey.label}”?`,
    body: passkey.current
      ? 'You signed in with this passkey, so removing it signs you out. Invite links you made for yourself stop working.'
      : `Its sessions end and it can no longer sign in as ${passkey.person?.name ?? 'anyone'}. Invite links they made for themselves stop working.`,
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
    await reload();
  }
};

/**
 * Withdraws an open invite.
 *
 * @param {any} invite - The invite, from GET /auth/invites
 * @param {() => Promise<void>} reload - Reloads the people and passkeys
 * @returns {Promise<void>}
 */
const withdrawInvite = async (invite, reload) => {
  await api.del(`/auth/invites/${encodeURIComponent(invite.idHash)}`);
  toast('Invite withdrawn.', 'ok');
  await reload();
};

/**
 * One passkey: its name, when it was last used, edit and remove.
 *
 * @param
 * {{ passkey: any, onEdit: (passkey: any) => void, reload: () => Promise<void> }}
 * props - The passkey, the edit dialog's opener and the reload
 * @returns {Markup} The list item
 */
const PasskeyItem = ({ passkey, onEdit, reload }) =>
  html`<li class="access-item">
    <div class="access-passkey">
      <${PasskeyDetails} passkey=${passkey} />
    </div>
    <span class="row-actions control-row" data-size="small">
      <${Tooltip} content="Rename or move passkey" toggleOnClick=${false}
        ><button
          type="button"
          class="small icon"
          aria-label=${`Rename or move passkey ${passkey.label}`}
          onClick=${() => onEdit(passkey)}
        >
          <${Icon} name="edit" /></button
      ><//>
      <${ActionButton}
        class="small icon danger"
        label=${`Remove passkey ${passkey.label}`}
        onClick=${() => removePasskey(passkey, reload)}
        ><${Icon} name="trash"
      /><//>
    </span>
  </li>`;

/**
 * One open invite: when it expires, and withdraw.
 *
 * @param {{ invite: any, reload: () => Promise<void> }} props - The invite and
 * the reload
 * @returns {Markup} The list item
 */
const InviteItem = ({ invite, reload }) =>
  html`<li class="access-item">
    <${Icon} name="plus" />
    <span class="access-name">
      <span>Invite link, not used yet</span>
      <span class="muted small"
        >Expires <${Time} at=${invite.expiresAt}
      /></span>
    </span>
    <span class="row-actions control-row" data-size="small">
      <${ActionButton}
        class="small"
        label=${`Withdraw the invite for ${invite.person?.name ?? 'this person'}`}
        onClick=${() => withdrawInvite(invite, reload)}
        >Withdraw<//
      >
    </span>
  </li>`;

/**
 * A person's dashboard passkeys and open invites, an invite button, and, on
 * the signed-in person's own card, a passkey for this device. The person's
 * roles decide what each passkey may do.
 *
 * @param
 * {{ person: any, access: { passkeys: any[], invites: any[] }, me: boolean, onEdit: (passkey: any) => void, onInvite: (person: any) => void, reload: () => Promise<void> }}
 * props - The person, their passkeys and invites, whether it is the
 * signed-in person, the passkey and invite dialogs' openers, and the reload
 * @returns {Markup} The section
 */
export const PersonPasskeys = ({
  person,
  access,
  me,
  onEdit,
  onInvite,
  reload,
}) => {
  const titleId = usePrefixedId('access');
  const { passkeys, invites } = access;
  const { items, anchor, footer } = useRecords(passkeys, `keys-${person.id}-`);
  const empty = passkeys.length === 0 && invites.length === 0;

  return html`<section class="access" aria-labelledby=${titleId}>
    <div class="row between">
      <h4 class="access-title" id=${titleId}>
        Dashboard passkeys<span class="sr-only"> for ${person.name}</span>
      </h4>
      <div class="row control-row" data-size="small">
        ${me ? html`<${AddPasskeyHere} onAdded=${reload} />` : null}
        <button
          type="button"
          class="small"
          aria-label=${`Invite ${person.name} to add a passkey`}
          onClick=${() => onInvite(person)}
        >
          <${Icon} name="key" />Invite
        </button>
      </div>
    </div>
    ${
      empty
        ? html`<p class="muted small">
            No passkeys yet. ${person.name} can’t sign in to the dashboard.
          </p>`
        : html`${anchor}
            <ul class="access-list">
              ${items.map(passkey => html`<${PasskeyItem} passkey=${passkey} onEdit=${onEdit} reload=${reload} />`)}
              ${invites.map(invite => html`<${InviteItem} invite=${invite} reload=${reload} />`)}
            </ul>
            ${footer}`
    }
  </section>`;
};

/**
 * Registers a passkey on this device for the signed-in person.
 *
 * @param {{ onAdded: () => Promise<void> }} props - Called once it is added
 * @returns {Markup} The button
 */
const AddPasskeyHere = ({ onAdded }) => {
  const problem = passkeySupportProblem();
  const [busy, setBusy] = useState(false);
  /** Asks the browser for a new passkey, named after this kind of device. */
  const add = async () => {
    setBusy(true);

    try {
      const added = await registerPasskey({ label: deviceLabel() });
      toast(`Passkey “${added.passkey.label}” added.`, 'ok');
      await onAdded();
    } catch (error) {
      toast(describePasskeyError(error), 'danger');
    } finally {
      setBusy(false);
    }
  };

  return html`<${Tooltip}
    content=${problem ?? 'Add a passkey for yourself on this device'}
    toggleOnClick=${false}
    ><button
      type="button"
      class="small"
      disabled=${busy || Boolean(problem)}
      aria-busy=${busy ? 'true' : undefined}
      onClick=${add}
    >
      <${Icon} name="key" />Add a passkey here
    </button><//
  >`;
};

/**
 * Renames a passkey or gives it to another person.
 * PATCH /auth/passkeys/:id.
 *
 * @param
 * {{ passkey: any, people: any[], onDone: () => void, onCancel: () => void }}
 * props - The passkey, everyone it may go to, and what to do after a save or
 * on cancel
 * @returns {Markup} The form
 */
export const PasskeyForm = ({ passkey, people, onDone, onCancel }) => {
  const [label, setLabel] = useState(passkey.label);
  const [person, setPerson] = useState(passkey.person?.id ?? '');
  const form = useSubmit(async () => {
    /** @type {Record<string, string>} */
    const body = {};
    if (label.trim() !== passkey.label) {
      body.label = label.trim();
    }

    if (person && person !== passkey.person?.id) {
      body.person = person;
    }

    if (Object.keys(body).length > 0) {
      await api.patch(`/auth/passkeys/${encodeURIComponent(passkey.id)}`, body);
      toast('Passkey saved.', 'ok');
    }

    onDone();
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${TextField}
      label="Name"
      value=${label}
      onInput=${setLabel}
      required=${true}
      error=${form.errors.label}
      hint="Helps you tell passkeys apart, like “work laptop” or “YubiKey”."
    />
    <${SelectField}
      label="Belongs to"
      value=${person}
      onChange=${setPerson}
      options=${people.map(item => ({ value: item.id, label: item.name }))}
      error=${form.errors.person}
      hint="Changing this moves the passkey to that person, so it can do what their roles allow. It also removes the Git accounts they connected for themselves."
    />
    <${FormFooter}
      busy=${form.busy}
      label="Save"
      onCancel=${onCancel}
      error=${form.error}
    />
  </form>`;
};
