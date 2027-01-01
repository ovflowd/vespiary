import { useState } from 'preact/hooks';

import { SecretOnce } from '../../components/buttons/secret-once.mjs';
import { DialogActions, Modal } from '../../components/dialog.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { Snippet } from '../../components/snippet.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toastError } from '../../lib/toast.mjs';
import { offeredBoxes, sentAccess } from '../../lib/token-access.mjs';
import {
  createWithDraft,
  draftFields,
  useDraftForm,
} from '../../lib/use-draft-form.mjs';
import { LIFETIMES, SwitchesField, ttlSecOf } from './allows-field.mjs';

/** @import { Markup, Resource } from '../../types.d.ts' */
/** @import { TokenSwitches } from '../../lib/token-types.d.ts' */

/**
 * The CLI takes plain HTTP from 127.0.0.1 and not from the name `localhost`,
 * which can resolve elsewhere.
 *
 * @param {string} origin - Where the dashboard is open
 * @returns {string} The address a command on this machine uses
 */
export const cliAddress = origin => {
  const url = new URL(origin);
  if (url.hostname !== 'localhost') {
    return origin;
  }
  url.hostname = '127.0.0.1';
  return url.origin;
};

/**
 * A just created token, with how to use it.
 *
 * @param {{ token: string, status: boolean }} props - The token value, and
 * whether it may read what `vespiary status` shows
 * @returns {Markup} The token and usage
 */
const CreatedToken = ({ token, status }) =>
  html`<${SecretOnce} value=${token} />
    <p class="small">
      Programs send it as <code>Authorization: Bearer …</code>. For the CLI on
      another machine, save it there in <code>~/.config/vespiary-token</code>,
      then:
    </p>
    <${Snippet}
      text=${`export VESPIARY_URL=${cliAddress(window.location.origin)}\nexport VESPIARY_TOKEN="$(cat ~/.config/vespiary-token)"${status ? '\nvespiary status' : ''}`}
      label="Copy commands"
      compact
      caption="How the CLI uses the token"
    />
    <${FormActions}>
      <button type="submit" class="primary">Done</button>
    <//>`;

/**
 * @typedef {{ label: string, access: string[] | null, days: string }}
 * TokenDraft - With `access` null until a switch is flipped
 */

/**
 * The switches of a new token, less what its person lost since a retained
 * draft was written.
 *
 * @param {string[] | null} chosen - The draft's
 * @param {TokenSwitches | undefined} data - The catalogue, once loaded
 * @returns {string[]} The switches
 */
const newAccess = (chosen, data) => {
  if (!data) {
    return [];
  }

  const offered = offeredBoxes(data.rows, data.held);

  return (chosen ?? data.defaults).filter(box =>
    box === 'owner' ? data.owner : offered.includes(box)
  );
};

/**
 * Label, switches and lifetime of a new token.
 *
 * @param
 * {{ draft: TokenDraft, set: (key: keyof TokenDraft) => (value: any) => void, switches: Resource<TokenSwitches>, onCancel: () => void }}
 * props - Field values, a setter factory, the catalogue and the cancel handler
 * @returns {Markup} The fields and dialog buttons
 */
const TokenFields = ({ draft, set, switches, onCancel }) => {
  const { data } = switches;
  const access = newAccess(draft.access, data);

  return html`<${TextField}
      label="What is it for?"
      value=${draft.label}
      onInput=${set('label')}
      required=${true}
      maxLength=${100}
      placeholder="home-assistant"
    />
    <${SwitchesField}
      switches=${switches}
      offered=${data?.held ?? []}
      value=${access}
      owner=${Boolean(data?.owner)}
      onChange=${set('access')}
    />
    <${SelectField}
      label="Ends after"
      value=${draft.days}
      onChange=${set('days')}
      options=${LIFETIMES}
      hint=${draft.days === 'never' ? 'Revoke it yourself once nothing uses it.' : 'You are told a week before.'}
    />
    <${DialogActions}
      onCancel=${onCancel}
      label="Create"
      disabled=${!draft.label.trim() || access.length === 0}
    />`;
};

/**
 * Creates an API token, then shows it once.
 *
 * @param
 * {{ open: boolean, switches: Resource<TokenSwitches>, onClose: () => void, onCreated: () => Promise<void> }}
 * props - Whether the dialog is open, the catalogue, its close handler, and
 * what to do after a token was created
 * @returns {Markup} The dialog
 */
export const CreateTokenDialog = ({ open, switches, onClose, onCreated }) => {
  /** @type {TokenDraft} */
  const initial = { label: '', access: null, days: '90' };
  const edits = useDraftForm({
    key: 'token-create',
    serverValue: initial,
    fields: draftFields(initial),
  });
  const { values: draft, set } = edits;
  const [created, setCreated] = useState(
    /** @type {{ token: string, status: boolean } | null} */ (null)
  );
  /** Closes the dialog and forgets the shown token. */
  const close = () => {
    onClose();
    setCreated(null);
  };
  /** Creates the token, or closes once it is shown. */
  const submit = async () => {
    if (created) {
      close();

      return;
    }

    const access = sentAccess(newAccess(draft.access, switches.data));

    try {
      const result = await createWithDraft(edits, values =>
        api.post('/tokens', {
          label: values.label.trim(),
          access,
          ttlSec: ttlSecOf(values.days),
        })
      );
      if (result) {
        setCreated({
          token: result.token,
          status: access.some(box => ['owner', 'activity:read'].includes(box)),
        });
        await onCreated();
      }
    } catch (error) {
      toastError(error);
    }
  };

  return html`<${Modal}
    open=${open}
    wide=${!created}
    title=${created ? 'Token created' : 'Create a token'}
    onClose=${close}
    onSubmit=${submit}
  >
    ${
      created
        ? html`<${CreatedToken} ...${created} />`
        : html`<${TokenFields}
            draft=${draft}
            set=${set}
            switches=${switches}
            onCancel=${onClose}
          />`
    }
  <//>`;
};
