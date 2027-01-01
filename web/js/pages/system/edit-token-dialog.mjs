import { useState } from 'preact/hooks';

import { DialogActions, Modal } from '../../components/dialog.mjs';
import { Notice } from '../../components/notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import {
  offeredBoxes,
  passkeyText,
  sameAccess,
  sentAccess,
  switchesInWords,
} from '../../lib/token-access.mjs';
import { SwitchesField } from './allows-field.mjs';

/** @import { Markup, Resource } from '../../types.d.ts' */
/** @import { TokenSwitches } from '../../lib/token-types.d.ts' */

/**
 * What a token starts the dialog with: what it shows, less what its person no
 * longer holds. Under the owner's switch lie the reads a new token has, for
 * when it is turned off.
 *
 * @param {string[]} shown - The switches of the token
 * @param {TokenSwitches | undefined} data - The catalogue, once loaded
 * @returns {string[]} The switches
 */
const startOf = (shown, data) => {
  if (!data) {
    return shown;
  }

  if (shown.includes('owner')) {
    return ['owner', ...data.defaults];
  }

  const offered = offeredBoxes(data.rows, data.held);

  return shown.filter(box => offered.includes(box));
};

/**
 * What saving does that the switches do not show by themselves.
 *
 * @param {{ token: any, data: TokenSwitches, value: string[] }} props - The
 * token, the catalogue and the switches chosen
 * @returns {Markup} The sentences
 */
const Effects = ({ token, data, value }) => {
  const shown = /** @type {string[]} */ (token.switches);
  const offered = offeredBoxes(data.rows, data.held);
  const dropped = shown.filter(
    box => box !== 'owner' && !offered.includes(box)
  );
  const landings =
    token.losesLandings && !sentAccess(value).includes('landings:write');

  return html`${
      landings &&
      html`<${Notice} tone="warn" title="Saving ends its approving of landings">
        <p>
          That now takes the Landings switch, which needs Jobs and Approvals
          Write.
        </p>
      <//>`
    }
    ${
      dropped.length > 0 &&
      html`<p class="small">
        Saving drops what you no longer hold:
        ${' '}${switchesInWords(data.rows, dropped)}.
      </p>`
    }
    <p class="small" role="status">${passkeyText(data.rows, shown, value)}</p>`;
};

/**
 * Other switches for a token of one's own, which keeps its value.
 *
 * @param {{ token: any, switches: Resource<TokenSwitches>, onClose: () => void, onSaved: () => Promise<void> }}
 * props - The token, the catalogue, the close handler, and what to do once it
 * is saved
 * @returns {Markup} The dialog
 */
export const EditTokenDialog = ({ token, switches, onClose, onSaved }) => {
  const [chosen, setChosen] = useState(/** @type {string[] | null} */ (null));
  const { data } = switches;
  const start = startOf(token.switches, data);
  const value = chosen ?? start;
  const sent = sentAccess(value);
  /** Saves them, after the passkey the server asks for when it reaches more. */
  const submit = async () => {
    try {
      await api.patch(`/tokens/${encodeURIComponent(token.id)}`, {
        access: sent,
      });
      toast('Token saved.', 'ok');
      onClose();
      await onSaved();
    } catch (error) {
      toastError(error);
    }
  };

  return html`<${Modal}
    open
    wide
    title=${`Edit “${token.label}”`}
    onClose=${onClose}
    onSubmit=${submit}
  >
    <${SwitchesField}
      switches=${switches}
      offered=${data?.held ?? []}
      value=${value}
      owner=${Boolean(data?.owner)}
      onChange=${setChosen}
    />
    ${data && html`<${Effects} token=${token} data=${data} value=${value} />`}
    <${DialogActions}
      onCancel=${onClose}
      label="Save"
      disabled=${!data || sent.length === 0 || sameAccess(start, value)}
    />
  <//>`;
};
