import { useEffect, useRef, useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons.mjs';
import {
  Fieldset,
  FormActions,
  SelectField,
  TextField,
} from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { FormError } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { platformLabel } from '../../lib/format.mjs';
import { useDraft, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { identityPlaceholder, isPhonePlatform } from '../../lib/identities.mjs';
import { navigate } from '../../lib/router.mjs';
import {
  authState,
  describePasskeyError,
  deviceLabel,
  passkeySupportProblem,
  registerPasskey,
} from '../../lib/session.mjs';
import { keyIcon, SupportNotice } from '../auth.mjs';
import { SetupFrame } from './frame.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @typedef {object} SetupCheck
 * @property {{ id: string, name: string }[]} owners - The owners there are
 * @property {string[]} platforms - Platforms with a chat channel
 */

/** The select's value for an owner who is not listed yet. */
const NEW_OWNER = '';

/**
 * Asks for the setup code and checks it.
 *
 * @param
 * {{ code: string, setCode: (code: string) => void, onChecked: (check: SetupCheck) => void, onBack: () => void }}
 * props - The code typed, its setter, what to do with a right code's answer,
 * and the way back
 * @returns {Markup} The form
 */
const CodeStep = ({ code, setCode, onChecked, onBack }) => {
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
    <div class="setup-footer">
      <${FormActions}>
        <button type="button" class="ghost setup-back" onClick=${onBack}>
          <${Icon} name="back" />Back
        </button>
        <${SubmitButton} busy=${form.busy}>Continue<//>
      <//>
    </div>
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
      label=${isPhonePlatform(platform) ? 'Your number there' : 'Your user ID there'}
      value=${id}
      onInput=${setId}
      placeholder=${identityPlaceholder(platform)}
      error=${error}
      hint="Lets Vespiary recognize your messages. You can leave it empty and link your account from the People page later."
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
      A passkey can be Touch ID, Windows Hello, a phone or a security key. The
      first one belongs to an owner, who can do everything, here and in chat.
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
      hint="Helps you tell your passkeys apart, like “work laptop”."
    />
    <${FormError} message=${form.error} />
    <div class="setup-footer">
      <${FormActions}>
        <button type="button" class="ghost setup-back" onClick=${onBack}>
          <${Icon} name="back" />Back
        </button>
        <${SubmitButton}
          busy=${form.busy}
          disabled=${unsupported}
          icon=${keyIcon()}
          >Create passkey and continue<//
        >
      <//>
    </div>
  </form>`;
};

/** @typedef {'welcome' | 'code' | 'owner'} Phase - A part of the first step */

/** Heading, line and drawing of each part of the first step. */
const PHASE_TEXT =
  /** @type {Record<Phase, { title: string, why: string, scene: string }>} */ ({
    welcome: {
      title: 'Welcome to Vespiary',
      why: 'Set up your hive: a few short steps, most of them optional.',
      scene: 'welcome',
    },
    code: {
      title: 'Enter the setup code',
      why: 'It proves you run this server.',
      scene: 'code',
    },
    owner: {
      title: 'Create your passkey',
      why: 'It is how you sign in here. There are no passwords.',
      scene: 'passkey',
    },
  });

/** The steps the welcome screen lists, after the passkey. */
const COVERS = /** @type {[string, string, string][]} */ ([
  ['orchestrator', 'Agents', 'which agent coordinates, and which do the work'],
  ['accounts', 'Accounts', 'a login or key for each provider'],
  ['projects', 'A project', 'the repository jobs run in'],
  ['messaging', 'Chat', 'progress and questions in your chat app'],
  ['people', 'People', 'who may talk to Vespiary'],
]);

/**
 * What Vespiary is and what setup covers, before the setup code.
 *
 * @param {{ onStart: () => void }} props - Starts setup
 * @returns {Markup} The screen
 */
export const Welcome = ({ onStart }) =>
  html`<div class="stack">
    <p>
      Vespiary runs coding agents on your own machines. One orchestrator talks
      to you and plans; a swarm of agents does the work in parallel.
    </p>
    <p>
      First you create a passkey to secure the dashboard. Then you can set up:
    </p>
    <ul class="setup-covers">
      ${COVERS.map(
        ([icon, name, what]) =>
          html`<li>
            <${Icon} name=${icon} /><span
              ><strong>${name}</strong>: ${what}</span
            >
          </li>`
      )}
    </ul>
    <p class="muted small">
      About 10 minutes. You need the setup code from the daemon log, or from
      <code>vespiary setup-code</code>. Everything after the passkey can be
      skipped and done later.
    </p>
    <${SupportNotice} />
    <div class="setup-footer">
      <${FormActions}>
        <button type="button" class="primary" onClick=${onStart}>
          Get started
        </button>
      <//>
    </div>
  </div>`;

/**
 * Moves focus to the heading when the part of the step changes, as the shell
 * does between pages, but not on first load.
 *
 * @param {string} key - Changes with the part shown
 * @returns {void}
 */
const useHeadingFocus = key => {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;

      return;
    }

    document.getElementById('page-title')?.focus();
  }, [key]);
};

/**
 * First run: says what setup covers, proves possession of the setup code,
 * then registers the first passkey for the owner, an existing one or one
 * added now, which closes setup. It has the wizard's layout, before the
 * dashboard's shell exists.
 *
 * @param {{ start?: Phase }} props - The part to open on, for the stories
 * @returns {Markup} The page
 */
export const FirstPasskeyPage = ({ start = 'welcome' }) => {
  const [phase, setPhase] = useState(/** @type {Phase} */ (start));
  const [code, setCode] = useState('');
  const [check, setCheck] = useState(/** @type {SetupCheck | null} */ (null));
  const shown = phase === 'owner' && !check ? 'code' : phase;
  const text = PHASE_TEXT[shown];
  const instance = authState.value?.instance.name;
  useHeadingFocus(shown);
  useEffect(() => {
    document.title = `${text.title} · Vespiary`;
  }, [text.title]);

  /** @param {SetupCheck} checked - What checking the code told */
  const onChecked = checked => {
    setCheck(checked);
    setPhase('owner');
  };

  return html`<main class="setup-page" id="main">
    <span class="brand"
      ><img
        src="/ui/favicon.svg"
        alt=""
      />Vespiary${instance && instance !== 'vespiary' ? html` <small>${instance}</small>` : null}</span
    >
    <${SetupFrame}
      current="passkey"
      states=${{ passkey: 'current' }}
      scene=${text.scene}
      title=${text.title}
      why=${text.why}
      eyebrow=${shown === 'welcome' ? 'First run' : undefined}
      linked=${false}
    >
      ${shown === 'welcome' ? html`<${Welcome} onStart=${() => setPhase('code')} />` : null}
      ${
        shown === 'code'
          ? html`<${CodeStep}
              code=${code}
              setCode=${setCode}
              onChecked=${onChecked}
              onBack=${() => setPhase('welcome')}
            />`
          : null
      }
      ${
        shown === 'owner' && check
          ? html`<${SupportNotice} />
              <${OwnerStep}
                code=${code}
                check=${check}
                onBack=${() => setPhase('code')}
              />`
          : null
      }
    <//>
  </main>`;
};
