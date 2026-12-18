import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { PLATFORMS } from '../../lib/constants.mjs';
import { useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { isSecretRef } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';
import { CheckField, Fieldset, SelectField, TextField } from '../fields.mjs';
import { FormFooter } from '../forms/form-footer.mjs';
import { Notice } from '../notice.mjs';

/** @import { Markup, PlatformInfo } from '../../types.d.ts' */

/** Longest channel id the server accepts. */
const MAX_CHANNEL_ID = 63;

const PLATFORM_OPTIONS = PLATFORMS.map(item => ({
  value: item.id,
  label: item.label,
}));

/**
 * A channel id derived from free text: lower case, `-` between words.
 *
 * @param {string} value - Any text, e.g. the label
 * @returns {string} A valid channel id, possibly empty
 */
const slugify = value =>
  value
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, MAX_CHANNEL_ID);

/**
 * The secrets typed into the form; a missing secret that is not stored yet is
 * an error.
 *
 * @param {PlatformInfo | undefined} info - The platform
 * @param {Record<string, string>} typed - Values typed per secret key
 * @param {any} [channel] - The channel being edited, whose stored secrets may
 * stay
 * @returns {Record<string, string>} The non-empty typed secrets
 */
const secretsToSend = (info, typed, channel) => {
  /** @type {Record<string, string>} */
  const secrets = {};
  for (const field of info?.secrets ?? []) {
    const value = typed[field.key]?.trim();
    if (value) {
      secrets[field.key] = value;
    } else if (!channel?.secrets?.[field.key]) {
      throw new Error(`${field.label} is required.`);
    }
  }

  return secrets;
};

/**
 * The guided setup steps of a platform.
 *
 * @param {{ platform: string }} props - Platform id
 * @returns {Markup} The steps, or nothing for an unknown platform
 */
const PlatformGuide = ({ platform }) => {
  const info = PLATFORMS.find(item => item.id === platform);
  if (!info) {
    return null;
  }

  return html`<${Notice} title=${`Set up ${info.label}`}>
    <ol class="guide">
      ${info.steps.map(step => html`<li>${step}</li>`)}
    </ol>
  <//>`;
};

/**
 * A password field per secret of the platform; stored ones may be left empty.
 *
 * @param
 * {{ info: PlatformInfo | undefined, channel?: any, values: Record<string, string>, onChange: (values: Record<string, string>) => void }}
 * props - Platform, edited channel, typed values and change handler
 * @returns {Markup} The fields
 */
const SecretFields = ({ info, channel, values, onChange }) =>
  info?.secrets.map(
    field =>
      html`<${TextField}
        label=${field.label}
        type="password"
        value=${values[field.key] ?? ''}
        onInput=${(/** @type {string} */ value) => onChange({ ...values, [field.key]: value })}
        placeholder=${isSecretRef(channel?.secrets?.[field.key]) ? 'stored (leave empty to keep)' : field.placeholder}
        autocomplete="new-password"
        mono=${true}
      />`
  ) ?? null;

/** The switches of a channel, in the order they show. */
const BEHAVIOURS = [
  { key: 'enabled', label: 'Enabled' },
  { key: 'progress', label: 'Post progress (job and approval updates)' },
  { key: 'commands', label: 'Accept commands (/status, /queue, …)' },
  { key: 'dm', label: 'Allow direct messages' },
];

/**
 * The on/off switches of a channel.
 *
 * @param
 * {{ values: Record<string, boolean>, onChange: (values: Record<string, boolean>) => void }}
 * props - Switch states and change handler
 * @returns {Markup} The fieldset
 */
const BehaviourFields = ({ values, onChange }) =>
  html`<${Fieldset} legend="Behaviour">
    ${BEHAVIOURS.map(
      item =>
        html`<${CheckField}
          label=${item.label}
          checked=${values[item.key]}
          onChange=${(/** @type {boolean} */ on) => onChange({ ...values, [item.key]: on })}
        />`
    )}
  <//>`;

/**
 * Saves the channel: PATCH for an existing one (secrets only when typed), POST
 * for a new one.
 *
 * @param
 * {{ channel?: any, platform: string, id: string, existingIds: string[], common: Record<string, unknown>, secrets: Record<string, string> }}
 * input - What the form holds
 * @returns {Promise<any>} The saved channel
 */
const saveChannel = async ({
  channel,
  platform,
  id,
  existingIds,
  common,
  secrets,
}) => {
  if (channel) {
    const saved = await api.patch(
      `/messaging/channels/${encodeURIComponent(channel.id)}`,
      { ...common, ...(Object.keys(secrets).length > 0 ? { secrets } : {}) }
    );
    toast('Channel saved.', 'ok');

    return saved;
  }

  const saved = await api.post('/messaging/channels', {
    ...common,
    platform,
    secrets,
    ...(existingIds.includes(id) ? {} : { id }),
  });
  const label = PLATFORMS.find(item => item.id === platform)?.label;
  toast(`${label ?? platform} channel added.`, 'ok');

  return saved;
};

/**
 * What an existing channel does, or the defaults for a new one.
 *
 * @param {any} channel - The channel to edit, if any
 * @returns
 * {{ enabled: boolean, progress: boolean, commands: boolean, dm: boolean }} The
 * behaviour switches
 */
const behaviourOf = channel => ({
  enabled: channel?.enabled ?? true,
  progress: channel?.progress ?? true,
  commands: channel?.commands ?? true,
  dm: channel?.dm ?? true,
});

/**
 * The label of a channel and, for a new one, its id.
 *
 * @param
 * {{ editing: boolean, label: string, onLabel: (label: string) => void, id: string, onId: (id: string) => void, suggestedId: string, placeholder: string }}
 * props - Whether an existing channel is edited, the label and id with their
 * change handlers, the id used when none is typed, and the label placeholder
 * @returns {Markup} The fields
 */
const ChannelNaming = ({
  editing,
  label,
  onLabel,
  id,
  onId,
  suggestedId,
  placeholder,
}) =>
  html`<div class="form-grid">
    <${TextField}
      label="Label"
      value=${label}
      onInput=${onLabel}
      placeholder=${placeholder}
    />
    ${
      editing
        ? null
        : html`<${TextField}
            label="Channel id"
            value=${id}
            onInput=${(/** @type {string} */ value) => onId(slugify(value))}
            placeholder=${suggestedId}
            hint=${'The CLI uses it, for example in vespiary messaging test <id>.'}
            mono=${true}
          />`
    }
  </div>`;

/**
 * Adds or edits a messaging channel. Tokens go in as plaintext and are stored
 * encrypted; stored ones show as “stored” and are kept unless replaced.
 *
 * @param
 * {{ channel?: any, existingIds: string[], onDone: (channel: any) => void, onCancel?: () => void, platform?: string }}
 * props - The channel to edit (none adds one), ids in use, called with the
 * saved channel, cancel handler and the platform picked first
 * @returns {Markup} The form
 */
export const ChannelForm = ({
  channel,
  existingIds,
  onDone,
  onCancel,
  platform: initialPlatform,
}) => {
  const [platform, setPlatform] = useState(
    channel?.platform ?? initialPlatform ?? 'whatsapp'
  );
  const [label, setLabel] = useState(channel?.label ?? '');
  const [id, setId] = useState('');
  const [secrets, setSecrets] = useState(
    /** @type {Record<string, string>} */ ({})
  );
  const [behaviour, setBehaviour] = useState(() => behaviourOf(channel));
  const info = PLATFORMS.find(item => item.id === platform);
  const suggestedId = slugify(label) || platform;

  const form = useSubmit(async () => {
    const saved = await saveChannel({
      channel,
      platform,
      id: id || suggestedId,
      existingIds,
      common: { label: label.trim(), ...behaviour },
      secrets: secretsToSend(info, secrets, channel),
    });
    onDone(saved);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    ${channel ? null : html`<${SelectField} label="Platform" value=${platform} onChange=${setPlatform} options=${PLATFORM_OPTIONS} />`}
    <${PlatformGuide} platform=${platform} />
    <${ChannelNaming}
      editing=${Boolean(channel)}
      label=${label}
      onLabel=${setLabel}
      id=${id}
      onId=${setId}
      suggestedId=${suggestedId}
      placeholder=${`${info?.label ?? ''} team`}
    />
    <${SecretFields}
      info=${info}
      channel=${channel}
      values=${secrets}
      onChange=${setSecrets}
    />
    <${BehaviourFields} values=${behaviour} onChange=${setBehaviour} />
    <${FormFooter}
      busy=${form.busy}
      label=${channel ? 'Save channel' : 'Add channel'}
      onCancel=${onCancel}
      error=${form.error}
    />
  </form>`;
};
