import { useLayoutEffect } from 'preact/hooks';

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
import { SubmitForm } from '../forms/submit-form.mjs';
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
 * The on/off switches of a channel. On its own page the card enables and
 * disables it, so the form does not offer that a second time.
 *
 * @param
 * {{ values: Record<string, any>, set: (key: string) => (on: boolean) => void, onPage: boolean }}
 * props - Switch states, their change handlers and whether the card is beside
 * the form
 * @returns {Markup} The fieldset
 */
const BehaviourFields = ({ values, set, onPage }) =>
  html`<${Fieldset} legend="Behaviour">
    ${BEHAVIOURS.filter(item => !onPage || item.key !== 'enabled').map(
      item =>
        html`<${CheckField}
          label=${item.label}
          checked=${values[item.key]}
          onChange=${set(item.key)}
        />`
    )}
  <//>`;

/**
 * A channel's own issue link base; the other options are set over the CLI.
 *
 * @param {any} channel - The channel
 * @returns {string} The address, empty when it uses the instance's
 */
const issueBaseOf = channel => {
  // The API stores whatever a channel's options are given.
  const issueBase = channel.options?.issueBase;

  return typeof issueBase === 'string' ? issueBase : '';
};

/**
 * The issue link base to send, only when it changed: any changed option makes
 * the channel's last test stale. Empty goes back to the instance's.
 *
 * @param {any} channel - The channel as stored
 * @param {string} typed - The address typed
 * @returns {{ options?: { issueBase: string | null } }} Its part of the body
 */
const issueBaseToSend = (channel, typed) => {
  const issueBase = typed.trim();
  if (issueBase === issueBaseOf(channel)) {
    return {};
  }
  // Messages ignore any other address without a word.
  if (issueBase && !issueBase.startsWith('https://')) {
    throw new Error('The issue link base must start with https://.');
  }

  return { options: { issueBase: issueBase || null } };
};

/**
 * Where `#123` in a channel's messages leads.
 *
 * @param {{ value: string, onChange: (value: string) => void }} props - The
 * address and its change handler
 * @returns {Markup} The field
 */
const IssueBaseField = ({ value, onChange }) =>
  html`<${TextField}
    label="Issue link base"
    value=${value}
    onInput=${onChange}
    placeholder="https://github.com/org/repo/issues/"
    hint="Where #123 in this channel leads. Empty uses the address in Settings → instance."
    mono=${true}
  />`;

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
 * Saves the channel: PATCH for an existing one (only what changed), POST for a
 * new one.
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
 * What an existing channel or the form does, or the defaults for a new one.
 *
 * @param {any} channel - The channel to edit, if any, or the form's values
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
 * The label, group summaries and switches to send for an existing channel. The
 * others may have changed since they were loaded, which saving must not undo.
 *
 * @param {Record<string, any>} edited - What was edited or proposed
 * @returns {Record<string, unknown>} Their part of the body
 */
const changedFields = edited =>
  Object.fromEntries(
    ['label', 'groupMessages', ...BEHAVIOURS.map(item => item.key)]
      .filter(key => Object.hasOwn(edited, key))
      .map(key => [key, key === 'label' ? edited.label.trim() : edited[key]])
  );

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
  html`<div class=${editing ? undefined : 'form-grid'}>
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
 * {{ channel?: any, existingIds: string[], onDone: (channel: any) => void, onCancel?: () => void, platform?: string, proposal?: Record<string, string | boolean> }}
 * props - The channel to edit (none adds one), ids in use, called with the
 * saved channel, cancel handler, the platform picked first and the values an
 * agent filled in
 * @returns {Markup} The form
 */
export const ChannelForm = ({
  channel,
  existingIds,
  onDone,
  onCancel,
  platform: initialPlatform,
  proposal,
}) => {
  const edits = useChannelDraft(channel, initialPlatform, proposal);
  const { platform, label, id, secrets } = edits.values;
  const info = PLATFORMS.find(item => item.id === platform);
  const suggestedId = slugify(label) || platform;
  const form = useChannelSubmit(edits, {
    channel,
    existingIds,
    info,
    suggestedId,
    proposal,
    onDone,
  });
  const adding = proposal ? 'Connect' : 'Add channel';
  const onPage = Boolean(channel) && !proposal;

  return html`<${SubmitForm} submission=${form}>
    ${channel || proposal ? null : html`<${SelectField} label="Platform" value=${platform} onChange=${edits.set('platform')} options=${PLATFORM_OPTIONS} />`}
    ${channel ? null : html`<${PlatformGuide} platform=${platform} />`}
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
    ${channel ? html`<${IssueBaseField} value=${edits.values.issueBase} onChange=${edits.set('issueBase')} />` : null}
    <${BehaviourFields}
      values=${edits.values}
      set=${edits.set}
      onPage=${onPage}
    />
    <${GroupFields}
      values=${edits.values.groupMessages}
      onChange=${edits.set('groupMessages')}
    />
    <${DraftStatus} form=${edits} />
    <${FormFooter}
      busy=${form.busy}
      disabled=${onPage && !edits.dirty}
      label=${channel ? 'Save channel' : adding}
      onCancel=${onCancel}
      error=${form.error}
    />
  <//>`;
};

/** @param {any} channel - Edited channel
 * @param {string} [initialPlatform] - Creation default
 * @param {Record<string,string|boolean>} [proposal] - Values an agent filled in
 * @returns {ReturnType<typeof useDraftForm>} The new channel's draft values and edit and save controls.
 */
export function useChannelDraft(channel, initialPlatform, proposal) {
  const start = { ...channel, ...proposal };
  const initial = {
    platform: channel?.platform ?? initialPlatform ?? 'whatsapp',
    label: start.label ?? '',
    id: '',
    secrets: {},
    ...behaviourOf(start),
    ...(channel ? { issueBase: issueBaseOf(channel) } : {}),
    groupMessages: channel?.groupMessages ?? [],
  };
  const edits = useDraftForm({
    key: channel ? 'messaging-channel' : 'messaging-channel-create',
    entityId: channel?.id ?? initialPlatform,
    serverValue: initial,
    fields: draftFields(initial, ['secrets']),
  });
  useLayoutEffect(() => {
    // The form of 0.3.0 had this switch too. Saving would send an edit of it
    // that the tab still holds, although no switch shows it.
    if (channel && !proposal) {
      edits.useTheirs('enabled');
    }
  }, []);

  return edits;
}

/** @param {ReturnType<typeof useDraftForm>} edits - Channel draft
 * @param {{channel:any,existingIds:string[],info:Parameters<typeof secretsToSend>[0],suggestedId:string,proposal?:Record<string,string|boolean>,onDone:(channel:any)=>void}} options - Save options
 * @returns {Submission} The submission controls for the current form.
 */
function useChannelSubmit(
  edits,
  { channel, existingIds, info, suggestedId, proposal, onDone }
) {
  return useSubmit(async () => {
    let channelAfter;
    const saved = await edits.save(
      async ({ values, patch }) => {
        channelAfter = await saveChannel({
          channel,
          platform: values.platform,
          id: values.id || suggestedId,
          existingIds,
          common: channel
            ? {
                ...changedFields({ ...proposal, ...patch }),
                ...issueBaseToSend(channel, values.issueBase),
              }
            : {
                label: values.label.trim(),
                ...behaviourOf(values),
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
            ...behaviourOf(channelAfter),
            groupMessages: channelAfter.groupMessages ?? [],
            issueBase: issueBaseOf(channelAfter),
          },
        };
      },
      { unchanged: !channel || Boolean(proposal), reset: !channel }
    );
    if (saved && !edits.isDirty()) {
      onDone(channelAfter);
    }
  });
}
