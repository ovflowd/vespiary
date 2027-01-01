import { useState } from 'preact/hooks';

import { DialogActions, Modal } from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { authState } from '../../lib/session.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { offeredBoxes, sentAccess } from '../../lib/token-access.mjs';
import { LIFETIMES, SwitchesField, ttlSecOf } from './allows-field.mjs';

/** @import { Markup, Resource } from '../../types.d.ts' */
/** @import { TokenSwitches } from '../../lib/token-types.d.ts' */

/**
 * Who holds the value of an old token is not known: its maker did once.
 *
 * @param {string | null | undefined} createdBy - As the list says it
 * @returns {string} The sentence
 */
const madeText = createdBy => {
  if (!createdBy) {
    return 'Nobody recorded who made it.';
  }

  return createdBy === 'cli'
    ? 'It was made on the server.'
    : `${createdBy} made it.`;
};

/**
 * What converting gives, and what is new about it.
 *
 * @param {{ token: any }} props - The old token
 * @returns {Markup} The text
 */
const Effect = ({ token }) =>
  html`<p class="small">
      The program keeps the value it has, and from then on acts as you: it reads
      your private chats and, where its switches allow, counts as your approval,
      landings included. Join codes and file drops it left waiting end.
    </p>
    <p class="small">
      <strong>Whoever holds its value gets this.</strong> ${' '}
      ${madeText(token.createdBy)}
    </p>
    ${
      token.role === 'operator' &&
      html`<p class="small">
        This is more than before: an operator token could only read the API, and
        changed things over MCP alone.
      </p>`
    }`;

/**
 * Why somebody else's token is not for the person at the dashboard.
 *
 * @param {{ token: any, onClose: () => void }} props - The old token and the
 * close handler
 * @returns {Markup} The dialog
 */
const AnothersToken = ({ token, onClose }) =>
  html`<${Modal}
    open
    title=${`Convert “${token.label}”`}
    onClose=${onClose}
    onSubmit=${onClose}
  >
    <p class="small">
      ${token.person.name} made this token and has its value, so only
      ${' '}${token.person.name} can convert it. Ask them to, or make a new
      token and revoke this one.
    </p>
    <${DialogActions} onCancel=${onClose} label="Convert" disabled />
  <//>`;

/**
 * What an old token may get at most, and starts the dialog with: all its role
 * had, as switches.
 *
 * @param {any} token - The old token
 * @param {TokenSwitches | undefined} data - The catalogue, once loaded
 * @returns {{ offered: string[], owner: boolean, start: string[] }} The boxes
 * there are, whether everything is among them, and those on at first
 */
const ceilingOf = (token, data) => {
  if (!data) {
    return { offered: [], owner: false, start: [] };
  }

  if (!token.convertibleTo.includes('owner')) {
    const most = offeredBoxes(data.rows, token.convertibleSwitches ?? []);

    return { offered: most, owner: false, start: most };
  }

  return {
    offered: data.held,
    owner: data.owner,
    start: data.owner
      ? ['owner', ...data.defaults]
      : offeredBoxes(data.rows, data.held),
  };
};

/**
 * Turns an old token into one of the person at the dashboard, with their
 * passkey.
 *
 * @param {{ token: any, switches: Resource<TokenSwitches>, onClose: () => void, onConverted: () => Promise<void> }}
 * props - The token, the catalogue, the close handler, and what to do once it
 * is converted
 * @returns {Markup} The dialog
 */
const OwnToken = ({ token, switches, onClose, onConverted }) => {
  const [chosen, setChosen] = useState(/** @type {string[] | null} */ (null));
  const [days, setDays] = useState('90');
  const { offered, owner, start } = ceilingOf(token, switches.data);
  const value = chosen ?? start;
  const sent = sentAccess(value);
  /** Converts it, after the passkey the server asks for. */
  const submit = async () => {
    try {
      await api.post(`/tokens/${encodeURIComponent(token.id)}/convert`, {
        access: sent,
        ttlSec: ttlSecOf(days),
      });
      toast('Token converted. Its program works again.', 'ok');
      onClose();
      await onConverted();
    } catch (error) {
      toastError(error);
    }
  };
  const lifetimes = token.expiresAt
    ? LIFETIMES.map(item =>
        item.value === 'never' ? { ...item, label: 'As long as before' } : item
      )
    : LIFETIMES;

  return html`<${Modal}
    open
    wide
    title=${`Convert “${token.label}”`}
    onClose=${onClose}
    onSubmit=${submit}
  >
    <${Effect} token=${token} />
    <${SwitchesField}
      switches=${switches}
      offered=${offered}
      value=${value}
      owner=${owner}
      onChange=${setChosen}
    />
    <${SelectField}
      label="Ends after"
      value=${days}
      onChange=${setDays}
      options=${lifetimes}
    />
    ${
      token.expiresAt &&
      html`<p class="muted small">
        Never later than before: <${Time} at=${token.expiresAt} />.
      </p>`
    }
    <${DialogActions}
      onCancel=${onClose}
      label="Convert"
      disabled=${sent.length === 0}
    />
  <//>`;
};

/**
 * Converting an old token, which whoever made it alone may do.
 *
 * @param {{ token: any, switches: Resource<TokenSwitches>, onClose: () => void, onConverted: () => Promise<void> }}
 * props - The token, the catalogue, the close handler, and what to do once it
 * is converted
 * @returns {Markup} The dialog
 */
export const ConvertDialog = props => {
  const { person } = props.token;

  return person && person.id !== authState.value?.user?.person?.id
    ? html`<${AnothersToken} ...${props} />`
    : html`<${OwnToken} ...${props} />`;
};
