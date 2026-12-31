import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { authState } from '../../lib/session.mjs';
import { SecretOnce } from '../buttons/secret-once.mjs';
import { Modal } from '../dialog.mjs';
import { Time } from '../ui/time.mjs';
import { ProfileIdentities } from './identities.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { CardActions } from '../people.mjs' */

/** @typedef {{ person: any, code: string, expiresAt: number }} LinkCode */

/**
 * Whether the viewer may make a person's link code: their own, or, for an
 * owner, that of somebody who has no passkey to sign in and make it.
 *
 * @param {{ me?: boolean, passkeys?: number }} of - Whether the card is the
 * viewer's, and how many passkeys its person has when the viewer may know
 * @returns {boolean} True when they may
 */
export const mayLink = ({ me, passkeys }) =>
  Boolean(me) || (isAdmin() && passkeys === 0);

/**
 * Makes a code whose sender is linked to a person.
 *
 * @param {any} person - A person from GET /people
 * @returns {Promise<LinkCode>} The code, shown once
 */
export const makeLinkCode = async person => {
  const { code, expiresAt } = await api.post(
    `/people/${encodeURIComponent(person.id)}/link-code`,
    {}
  );

  return { person, code, expiresAt };
};

/**
 * The message to send from the chat account to link.
 *
 * @param {{ linkCode: LinkCode }} props - The created link code
 * @returns {Markup} The instructions
 */
const LinkCodeBody = ({ linkCode }) => {
  const own = authState.value?.user?.person?.id === linkCode.person.id;

  return html`<p>
      ${own ? 'Send this' : `Ask ${linkCode.person.name} to send this`} in a
      private message to the bot from the chat account to link:
    </p>
    <${SecretOnce} value=${`/link ${linkCode.code}`} note="" />
    <p class="muted small">
      Works once, until <${Time} at=${linkCode.expiresAt} />.
    </p>`;
};

/**
 * A new link code, shown once.
 *
 * @param {{ linkCode: LinkCode | null, onClose: () => void }} props - The code,
 * none while closed, and the close handler
 * @returns {Markup} The dialog
 */
export const LinkCodeDialog = ({ linkCode, onClose }) =>
  html`<${Modal}
    open=${Boolean(linkCode)}
    title=${`Link code for ${linkCode?.person.name ?? ''}`}
    onClose=${onClose}
  >
    ${linkCode && html`<${LinkCodeBody} linkCode=${linkCode} />`}
  <//>`;

/**
 * A person's chat accounts, with what the viewer may do about them: unlink as
 * an owner, and make a link code where `mayLink` says so. A card of one's own
 * with no buttons also makes one for a platform that already has an account: a
 * new number, or one linked without a private chat.
 *
 * @param
 * {{ person: any, passkeys: number, me: boolean, directory?: boolean, platforms?: string[] | null, onLinkCode?: (code: LinkCode) => void, actions?: CardActions }}
 * props - The person, how many passkeys they have, whether the card is the
 * viewer's, where it is shown, what shows a code and the card's actions
 * @returns {Markup} The chat accounts
 */
export const PersonChat = ({
  person,
  passkeys,
  me,
  directory,
  platforms,
  onLinkCode,
  actions,
}) => {
  const show = actions?.onLinkCode ?? onLinkCode;
  const links = !directory && show;
  const linkable = mayLink({ me, passkeys });
  const another =
    me && !actions && platforms?.some(platform => platform !== 'web');

  /** Makes a code and shows it. */
  const link = async () => {
    const code = await makeLinkCode(person);
    show?.(code);
  };

  const makes = links && linkable ? link : undefined;

  return html`<${ProfileIdentities}
    person=${person}
    platforms=${platforms}
    editable=${!directory && isAdmin()}
    onLink=${makes}
    theirs=${Boolean(links) && isAdmin() && !linkable}
    onAnother=${links && another ? link : undefined}
    onProve=${makes}
    reload=${actions?.reload}
  />`;
};
