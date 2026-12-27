import { api } from '../../lib/api.mjs';
import { PLATFORMS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { isSecretRef } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { DraftStatus } from '../draft-status.mjs';
import { CheckField } from '../fields/check-field.mjs';
import { Fieldset } from '../fields/fieldset.mjs';
import { SelectField } from '../fields/select-field.mjs';
import { TextField } from '../fields/text-field.mjs';
import { FormFooter } from '../forms/form-footer.mjs';
import { Notice } from '../notice.mjs';

/** @import { Submission } from '../../types.d.ts' */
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
  { key: 'progress', label: 'Send progress and the daily brief' },
  { key: 'commands', label: 'Accept commands (/status, /queue, …)' },
  { key: 'dm', label: 'Direct messages' },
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
 * @param {{values:string[],onChange:(selected:string[])=>void}} props - Selected group summaries
 * @returns {Markup} Per-kind delivery choices
 */
const GroupFields = ({ values, onChange }) =>
  html`<${Fieldset} legend="Send to the group instead of privately">
    <p class="muted small">
      Everyone in the group will see these summaries, even people without
      Vespiary access. Pick a group to start sharing.
    </p>
    ${Object.entries({
      approvals: 'Approval requests',
      progress: 'Job progress',
      alerts: 'Alerts',
      brief: 'Daily brief',
    }).map(
      ([key, label]) =>
        html`<${CheckField}
          label=${label}
          checked=${values.includes(key)}
          onChange=${(/** @type {boolean} */ on) => onChange(on ? [...values, key] : values.filter(item => item !== key))}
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
  const edits = useChannelDraft(channel, initialPlatform);
  const { platform, label, id, secrets, behaviour } = edits.values;
  const info = PLATFORMS.find(item => item.id === platform);
  const suggestedId = slugify(label) || platform;
  const form = useChannelSubmit(edits, {
    channel,
    existingIds,
    info,
    suggestedId,
    onDone,
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    ${channel ? null : html`<${SelectField} label="Platform" value=${platform} onChange=${edits.set('platform')} options=${PLATFORM_OPTIONS} />`}
    <${PlatformGuide} platform=${platform} />
    <${ChannelNaming}
      editing=${Boolean(channel)}
      label=${label}
      onLabel=${edits.set('label')}
      id=${id}
      onId=${edits.set('id')}
      suggestedId=${suggestedId}
      placeholder=${`${info?.label ?? ''} team`}
    />
    <${SecretFields}
      info=${info}
      channel=${channel}
      values=${secrets}
      onChange=${edits.set('secrets')}
    />
    <${BehaviourFields}
      values=${behaviour}
      onChange=${edits.set('behaviour')}
    />
    <${GroupFields}
      values=${edits.values.groupMessages}
      onChange=${edits.set('groupMessages')}
    />
    <${DraftStatus} form=${edits} />
    <${FormFooter}
      busy=${form.busy}
      label=${channel ? 'Save channel' : 'Add channel'}
      onCancel=${onCancel}
      error=${form.error}
    />
  </form>`;
};

/** @param {any} channel - Edited channel
 * @param {string} [initialPlatform] - Creation default
 * @returns {ReturnType<typeof useDraftForm>} The new channel's draft values and edit and save controls.
 */
function useChannelDraft(channel, initialPlatform) {
  const initial = {
    platform: channel?.platform ?? initialPlatform ?? 'whatsapp',
    label: channel?.label ?? '',
    id: '',
    secrets: {},
    behaviour: behaviourOf(channel),
    groupMessages: channel?.groupMessages ?? [],
  };
  return useDraftForm({
    key: channel ? 'messaging-channel' : 'messaging-channel-create',
    entityId: channel?.id ?? initialPlatform,
    serverValue: initial,
    fields: draftFields(initial, ['secrets']),
  });
}

/** @param {ReturnType<typeof useDraftForm>} edits - Channel draft
 * @param {{channel:any,existingIds:string[],info:Parameters<typeof secretsToSend>[0],suggestedId:string,onDone:(channel:any)=>void}} options - Save options
 * @returns {Submission} The submission controls for the current form.
 */
function useChannelSubmit(
  edits,
  { channel, existingIds, info, suggestedId, onDone }
) {
  return useSubmit(async () => {
    let channelAfter;
    const saved = await edits.save(
      async ({ values }) => {
        channelAfter = await saveChannel({
          channel,
          platform: values.platform,
          id: values.id || suggestedId,
          existingIds,
          common: {
            label: values.label.trim(),
            ...values.behaviour,
            groupMessages: values.groupMessages,
          },
          secrets: secretsToSend(info, values.secrets, channel),
        });
        if (!channel) {
          return;
        }
        return {
          value: {
            ...values,
            secrets: {},
            label: channelAfter.label,
            behaviour: behaviourOf(channelAfter),
          },
        };
      },
      { unchanged: !channel, reset: !channel }
    );
    if (saved && !edits.isDirty()) {
      onDone(channelAfter);
    }
  });
}
