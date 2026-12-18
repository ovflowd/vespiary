import { html } from '../../lib/html.mjs';
import { Modal } from '../dialog.mjs';
import { InviteForm, InviteLink } from './invites.mjs';
import { PasskeyForm } from './passkeys.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Inviting someone (a listed person, or someone new), the new invite link,
 * or a passkey being edited.
 *
 * @typedef {{ kind: 'invite', person?: any } | { kind: 'link', invite: any } | { kind: 'passkey', passkey: any }} AccessDialog
 */

/**
 * @typedef {object} DialogProps
 * @property {AccessDialog | null} dialog - The open dialog, and what it is
 * about
 * @property {any[]} people - Everyone listed
 * @property {(dialog: AccessDialog) => void} show - Opens a dialog
 * @property {() => void} close - Closes it
 * @property {() => void} saved - Closes it and reloads the panel
 */

/**
 * Invites a person, listed or new.
 *
 * @param {DialogProps} props - The dialogs' state and handlers
 * @returns {Markup} The dialog
 */
const InviteDialog = ({ dialog, people, show, close }) => {
  const inviting = dialog?.kind === 'invite' ? dialog : null;

  return html`<${Modal}
    open=${Boolean(inviting)}
    title=${inviting?.person ? `Invite ${inviting.person.name}` : 'Invite a person'}
    onClose=${close}
  >
    <${InviteForm}
      people=${people}
      person=${inviting?.person}
      onCreated=${(/** @type {any} */ invite) => show({ kind: 'link', invite })}
      onCancel=${close}
    />
  <//>`;
};

/**
 * The new invite link, shown once.
 *
 * @param {DialogProps} props - The dialogs' state and handlers
 * @returns {Markup} The dialog
 */
const LinkDialog = ({ dialog, saved }) => {
  const invite = dialog?.kind === 'link' ? dialog.invite : null;

  return html`<${Modal}
    open=${Boolean(invite)}
    title=${`Invite link for ${invite?.person.name ?? ''}`}
    onClose=${saved}
  >
    ${invite ? html`<${InviteLink} invite=${invite} onClose=${saved} />` : null}
  <//>`;
};

/**
 * A passkey's name and person.
 *
 * @param {DialogProps} props - The dialogs' state and handlers
 * @returns {Markup} The dialog
 */
const PasskeyDialog = ({ dialog, people, close, saved }) => {
  const passkey = dialog?.kind === 'passkey' ? dialog.passkey : null;

  return html`<${Modal}
    open=${Boolean(passkey)}
    title=${`Passkey “${passkey?.label ?? ''}”`}
    onClose=${close}
  >
    ${passkey ? html`<${PasskeyForm} passkey=${passkey} people=${people} onDone=${saved} onCancel=${close} />` : null}
  <//>`;
};

/**
 * The people panel's dialogs for dashboard access: invite a person, the
 * invite link shown once, and a passkey's name and person.
 *
 * @param {DialogProps} props - The open dialog, everyone listed, an opener, a
 * close handler, and what to do after a save
 * @returns {Markup} The dialogs
 */
export const AccessDialogs = props =>
  html`<${InviteDialog} ...${props} />
    <${LinkDialog} ...${props} />
    <${PasskeyDialog} ...${props} />`;
