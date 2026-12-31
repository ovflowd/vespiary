import { useState } from 'preact/hooks';

import { plural } from '../lib/format.mjs';
import { classes, html } from '../lib/html.mjs';
import {
  confirmPasskey,
  describePasskeyError,
  passkeySupportProblem,
} from '../lib/session.mjs';
import { settleConfirmation, waitingConfirmation } from '../lib/sudo.mjs';
import { CancelButton, Modal } from './dialog.mjs';
import { FormActions } from './fields/form-actions.mjs';
import { Icon } from './icons.mjs';
import { FormError } from './ui/form-error.mjs';
import { Spinner } from './ui/spinner.mjs';

/** @import { Markup } from '../types.d.ts' */

/** The longest text that still reads well in large, bold letters. */
const HEADLINE_CHARS = 90;

/**
 * What confirming does: a sentence, or a list when several requests wait.
 *
 * @param {{ sentences: string[] }} props - What would happen
 * @returns {Markup} The text
 */
const Actions = ({ sentences }) => {
  const [first = '', ...rest] = sentences;

  if (rest.length > 0) {
    return html`<ul class="sudo-action">
      ${sentences.map(text => html`<li key=${text}>${text}</li>`)}
    </ul>`;
  }

  return html`<p
    class=${classes('sudo-action', first.length <= HEADLINE_CHARS && 'headline')}
  >
    ${first}
  </p>`;
};

/**
 * The prompt of sudo mode: what a sensitive action would do, and the button
 * that asks for the passkey. The browser's own passkey window cannot say it.
 *
 * @param {{ sentences: string[], minutes?: number, confirm: () => Promise<void>, problem: string | null, settle: (confirmed: boolean) => void }} props
 * - What would happen, how long the confirmation counts, what asks for the
 * passkey, why this browser cannot, and where the answer goes
 * @returns {Markup} The dialog
 */
export const SudoDialog = ({
  sentences,
  minutes,
  confirm,
  problem,
  settle,
}) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(/** @type {string | null} */ (null));
  /**
   * Leaves everything as it is.
   *
   * @returns {void} Nothing; the prompt is settled as cancelled.
   */
  const cancel = () => settle(false);
  /** Asks for the passkey, and stays open to try again when it fails. */
  const submit = async () => {
    setBusy(true);
    setError(null);

    try {
      await confirm();
      settle(true);
    } catch (caught) {
      setError(describePasskeyError(caught));
      setBusy(false);
    }
  };

  return html`<${Modal}
    open=${true}
    class="sudo-dialog"
    title="Confirm with your passkey"
    onClose=${cancel}
    onSubmit=${submit}
  >
    <${Actions} sentences=${sentences} />
    <${FormError} message=${problem ?? error} />
    <p class="small muted">
      Once confirmed, this browser does not ask again for
      ${' '}${minutes ? plural(minutes, 'minute') : 'a while'}.
    </p>
    <${FormActions}>
      <${CancelButton} onCancel=${cancel}>Cancel<//>
      <button
        type="submit"
        class="primary"
        autofocus
        disabled=${busy || problem !== null}
        aria-busy=${busy ? 'true' : undefined}
      >
        ${busy ? html`<${Spinner} />` : html`<${Icon} name="key" />`} Use
        passkey
      </button>
    <//>
  <//>`;
};

/**
 * Shows the prompt whenever the server refuses a request until the person
 * confirms it. Mounted once: no page needs code of its own.
 *
 * @returns {Markup} The open prompt, or nothing
 */
export const SudoHost = () => {
  const open = waitingConfirmation.value;

  return open
    ? html`<${SudoDialog}
        sentences=${open.sentences}
        minutes=${open.minutes}
        confirm=${confirmPasskey}
        problem=${passkeySupportProblem()}
        settle=${settleConfirmation}
      />`
    : null;
};
