import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { SecretOnce } from '../buttons/secret-once.mjs';
import { Modal } from '../dialog.mjs';
import { PersonForm } from '../forms/person-form.mjs';
import { Time } from '../ui/time.mjs';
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

/** @typedef {{ person: any, code: string, expiresAt: number }} LinkCode */
/**
 * The message a person sends to link their chat account.
 *
 * @param {{ linkCode: LinkCode | null }} props - The created link code
 * @returns {Markup} The instructions, or nothing
 */
const LinkCodeBody = ({ linkCode }) => {
  if (!linkCode) {
    return null;
  }

  return html`<p>
      Ask ${linkCode.person.name} to send this in a private message to the bot
      from the chat account to link:
    </p>
    <${SecretOnce} value=${`/link ${linkCode.code}`} note="" />
    <p class="muted small">
      Works once, until <${Time} at=${linkCode.expiresAt} />.
    </p>`;
};

/**
 * The add, edit and link-code dialogs of the people panel.
 *
 * @param
 * {{ adding: boolean, editing: any, linkCode: LinkCode | null, platforms: string[] | null, chatSetup?: string, close: () => void, saved: () => void }}
 * props - Which dialog is open and with what, the platforms with a chat
 * channel (null when unknown), where to set one up, a close handler, and what
 * to do after a save
 * @returns {Markup} The dialogs
 */
export const PeopleDialogs = ({
  adding,
  editing,
  linkCode,
  platforms,
  chatSetup,
  close,
  saved,
}) =>
  html`<${Modal}
      open=${adding}
      title="Add a person"
      onClose=${close}
      wide=${true}
    >
      <${PersonForm}
        platforms=${platforms}
        chatSetup=${chatSetup}
        onDone=${saved}
        onCancel=${close}
      />
    <//>
    <${Modal}
      open=${Boolean(editing)}
      title=${`${isAdmin() ? 'Edit' : 'Roles of'} ${editing?.name ?? ''}`}
      onClose=${close}
      wide=${true}
    >
      <${PersonForm}
        person=${editing}
        platforms=${platforms}
        chatSetup=${chatSetup}
        onDone=${saved}
        onCancel=${close}
      />
    <//>
    <${Modal}
      open=${Boolean(linkCode)}
      title=${`Link code for ${linkCode?.person.name ?? ''}`}
      onClose=${saved}
    >
      <${LinkCodeBody} linkCode=${linkCode} />
    <//>`;
