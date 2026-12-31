import { useState } from 'preact/hooks';

import { DialogActions, Modal } from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { authState } from '../../lib/session.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import {
  AllowsField,
  LIFETIMES,
  offeredToNew,
  ttlSecOf,
} from './allows-field.mjs';

/** @import { Markup } from '../../types.d.ts' */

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
      your private chats and, where the list allows, counts as your approval,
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
 * Turns an old token into one of the person at the dashboard, with their
 * passkey.
 *
 * @param {{ token: any, onClose: () => void, onConverted: () => Promise<void> }}
 * props - The token, the close handler, and what to do once it is converted
 * @returns {Markup} The dialog
 */
const OwnToken = ({ token, onClose, onConverted }) => {
  const ceiling = /** @type {string[]} */ (token.convertibleTo);
  const [permissions, setPermissions] = useState(ceiling);
  const [days, setDays] = useState('90');
  /** Converts it, after the passkey the server asks for. */
  const submit = async () => {
    try {
      await api.post(`/tokens/${encodeURIComponent(token.id)}/convert`, {
        permissions: permissions.includes('owner') ? ['owner'] : permissions,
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
    title=${`Convert “${token.label}”`}
    onClose=${onClose}
    onSubmit=${submit}
  >
    <${Effect} token=${token} />
    <${AllowsField}
      offered=${ceiling.includes('owner') ? offeredToNew() : ceiling}
      value=${permissions}
      onChange=${setPermissions}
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
    <${DialogActions} onCancel=${onClose} label="Convert" />
  <//>`;
};

/**
 * Converting an old token, which whoever made it alone may do.
 *
 * @param {{ token: any, onClose: () => void, onConverted: () => Promise<void> }}
 * props - The token, the close handler, and what to do once it is converted
 * @returns {Markup} The dialog
 */
export const ConvertDialog = props => {
  const { person } = props.token;

  return person && person.id !== authState.value?.user?.person?.id
    ? html`<${AnothersToken} ...${props} />`
    : html`<${OwnToken} ...${props} />`;
};
