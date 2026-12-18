import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons.mjs';
import {
  Fieldset,
  FormActions,
  SelectField,
  TextField,
} from '../../components/fields.mjs';
import { FormError } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { platformLabel } from '../../lib/format.mjs';
import { useDraft, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { navigate } from '../../lib/router.mjs';
import {
  describePasskeyError,
  deviceLabel,
  passkeySupportProblem,
  registerPasskey,
} from '../../lib/session.mjs';
import { AuthCard, keyIcon, SupportNotice } from '../auth.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @typedef {object} SetupCheck
 * @property {{ id: string, name: string }[]} owners - The owners there are
 * @property {string[]} platforms - Platforms with a chat channel
 */

/** The select's value for an owner who is not listed yet. */
const NEW_OWNER = '';

/** What a user id looks like on each platform. */
const ID_PLACEHOLDERS = /** @type {Record<string, string>} */ ({
  whatsapp: '4915112345678',
  telegram: '123456789',
  discord: '80351110224678912',
  slack: 'U0123ABCD',
});

/**
 * Asks for the setup code and checks it.
 *
 * @param
 * {{ code: string, setCode: (code: string) => void, onChecked: (check: SetupCheck) => void }}
 * props - The code typed, its setter, and what to do with a right code's
 * answer
 * @returns {Markup} The form
 */
const CodeStep = ({ code, setCode, onChecked }) => {
  const form = useSubmit(async () => {
    const check = await api.post('/auth/setup/check', { code });
    onChecked(check);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${TextField}
      label="Setup code"
      value=${code}
      onInput=${setCode}
      required=${true}
      autocomplete="one-time-code"
      placeholder="ABCD-EFGH"
      mono=${true}
      hint=${html`Printed once in the daemon log at startup. Get a fresh one with <code>vespiary setup-code</code>. It is valid for 30 minutes.`}
    />
    <${FormError} message=${form.error} />
    <${SubmitButton} busy=${form.busy} disabled=${!code.trim()}>Continue<//>
  </form>`;
};

/**
 * The owner's chat identity, on a platform that has a channel: optional, and
 * left out when no channel is set up yet.
 *
 * @param
 * {{ platforms: string[], platform: string, setPlatform: (id: string) => void, id: string, setId: (id: string) => void, error?: string }}
 * props - The platforms with a channel, the one picked, the id typed, their
 * setters and the inline error
 * @returns {Markup} The fields, or a note
 */
const ChatIdentity = ({
  platforms,
  platform,
  setPlatform,
  id,
  setId,
  error,
}) => {
  if (platforms.length === 0) {
    return html`<p class="muted small">
      Once a chat channel is set up, link your chat account from the People page
      with a link code.
    </p>`;
  }

  return html`<${Fieldset} legend="Your chat account (optional)">
    <${SelectField}
      label="Platform"
      value=${platform}
      onChange=${setPlatform}
      options=${platforms.map(item => ({ value: item, label: platformLabel(item) }))}
    />
    <${TextField}
      label="Your user id there"
      value=${id}
      onInput=${setId}
      placeholder=${ID_PLACEHOLDERS[platform]}
      error=${error}
      hint="So Vespiary knows your messages. Or leave it, and send a link code from the People page later."
    />
  <//>`;
};

/**
 * @typedef {object} OwnerDraft
 * @property {string} who - An owner's id, or empty for a new one
 * @property {string} name - A new owner's name
 * @property {string} platform - The platform of their chat account
 * @property {string} platformId - Their id there, if given
 * @property {string} label - The passkey's name
 */

/**
 * Who the owner is: one of the owners there are, or a new one with a name and
 * maybe a chat account.
 *
 * @param
 * {{ check: SetupCheck, draft: OwnerDraft, set: (key: keyof OwnerDraft) => (value: string) => void, errors: Record<string, string> }}
 * props - What checking the code told, the form's values, their setters, and
 * the inline errors
 * @returns {Markup} The fields
 */
const OwnerFields = ({ check, draft, set, errors }) =>
  html`${
    check.owners.length > 0
      ? html`<${SelectField}
          label="You are"
          value=${draft.who}
          onChange=${set('who')}
          options=${[...check.owners.map(owner => ({ value: owner.id, label: owner.name })), { value: NEW_OWNER, label: 'Someone else' }]}
          hint="The owners set up with vespiary init."
        />`
      : null
  }
  ${
    draft.who === NEW_OWNER
      ? html`<${TextField}
            label="Your name"
            value=${draft.name}
            onInput=${set('name')}
            required=${true}
            autocomplete="name"
            error=${errors['person.name'] ?? errors.person}
            hint="You are added to People as the owner."
          />
          <${ChatIdentity}
            platforms=${check.platforms}
            platform=${draft.platform}
            setPlatform=${set('platform')}
            id=${draft.platformId}
            setId=${set('platformId')}
            error=${errors[`person.identities.${draft.platform}.0`]}
          />`
      : null
  }`;

/**
 * What the passkey's registration says about its owner: an owner's id, or
 * the new owner with their chat account if given.
 *
 * @param {OwnerDraft} draft - The form's values
 * @returns {string | { name: string, identities: Record<string, string[]> }}
 * The owner
 */
const ownerOf = draft => {
  if (draft.who !== NEW_OWNER) {
    return draft.who;
  }

  const id = draft.platformId.trim();

  return {
    name: draft.name.trim(),
    identities: draft.platform && id ? { [draft.platform]: [id] } : {},
  };
};

/**
 * Who the owner is, the passkey's name, and the passkey itself.
 *
 * @param
 * {{ code: string, check: SetupCheck, onBack: () => void }}
 * props - The checked setup code, what checking it told, and the way back
 * @returns {Markup} The form
 */
const OwnerStep = ({ code, check, onBack }) => {
  const [draft, set] = useDraft(
    /** @type {OwnerDraft} */ ({
      who: check.owners[0]?.id ?? NEW_OWNER,
      name: '',
      platform: check.platforms[0] ?? '',
      platformId: '',
      label: deviceLabel(),
    })
  );
  const unsupported = passkeySupportProblem() !== null;
  const form = useSubmit(
    async () => {
      await registerPasskey({
        setupCode: code,
        label: draft.label.trim() || deviceLabel(),
        person: ownerOf(draft),
      });
      navigate('/setup/providers');
    },
    { describe: describePasskeyError }
  );

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <p>
      The first passkey is the owner's: it signs in to this dashboard with full
      admin rights, and the owner has full control from chat.
    </p>
    <${OwnerFields}
      check=${check}
      draft=${draft}
      set=${set}
      errors=${form.errors}
    />
    <${TextField}
      label="Name for this passkey"
      value=${draft.label}
      onInput=${set('label')}
      hint="So you can tell your passkeys apart later, e.g. “work laptop”."
    />
    <${FormError} message=${form.error} />
    <${FormActions}>
      <button type="button" onClick=${onBack}>Back</button>
      <${SubmitButton}
        busy=${form.busy}
        disabled=${unsupported || (draft.who === NEW_OWNER && !draft.name.trim())}
        icon=${keyIcon()}
        >Create passkey and continue<//
      >
    <//>
  </form>`;
};

/**
 * First run: proves possession of the setup code, then registers the first
 * passkey for the owner, an existing one or one added now, which closes setup.
 *
 * @returns {Markup} The page
 */
export const FirstPasskeyPage = () => {
  const [code, setCode] = useState('');
  const [check, setCheck] = useState(/** @type {SetupCheck | null} */ (null));

  return html`<${AuthCard} title="Welcome to Vespiary">
    <p>
      Let's secure the dashboard first. You'll create a
      <strong>passkey</strong> (Touch ID, Windows Hello, a phone or a security
      key): it is the only way to sign in here.
    </p>
    <${SupportNotice} />
    ${
      check
        ? html`<${OwnerStep}
            code=${code}
            check=${check}
            onBack=${() => setCheck(null)}
          />`
        : html`<${CodeStep}
            code=${code}
            setCode=${setCode}
            onChecked=${setCheck}
          />`
    }
  <//>`;
};
