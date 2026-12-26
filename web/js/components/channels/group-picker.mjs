import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { PLATFORMS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { ActionButton } from '../buttons/action-button.mjs';
import { FormActions } from '../fields/form-actions.mjs';
import { SelectField } from '../fields/select-field.mjs';
import { TextField } from '../fields/text-field.mjs';
import { Icon } from '../icons.mjs';
import { SkeletonRow } from '../skeleton.mjs';
import { ErrorNotice } from '../ui/error-notice.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {{ id: string, name?: string, size?: number | null }} Group */

/**
 * How a group reads in the list.
 *
 * @param {Group} group - A group the bot sees
 * @returns {string} Its name and member count
 */
const groupLabel = group =>
  `${group.name ?? group.id}${group.size ? ` (${group.size} members)` : ''}`;

/**
 * The group of a channel: picked from the list, or typed as an id.
 *
 * @param
 * {{ list: Group[], manual: boolean, value: string, onChange: (value: string) => void, hint?: string }}
 * props - Groups the bot sees, whether to type an id, the value, its change
 * handler and what an id looks like
 * @returns {Markup} The field
 */
const GroupField = ({ list, manual, value, onChange, hint }) => {
  if (list.length > 0 && !manual) {
    return html`<${SelectField}
      label="Group for commands and mentions"
      value=${value}
      onChange=${onChange}
      options=${[
        { value: '', label: 'None' },
        ...list.map(group => ({ value: group.id, label: groupLabel(group) })),
      ]}
    />`;
  }

  return html`<${TextField}
    label="Group id"
    value=${value}
    onInput=${onChange}
    hint=${hint ? `Enter ${hint}.` : undefined}
    mono=${true}
  />`;
};

/**
 * Lists the groups or channels the bot can see and saves the chosen one as the
 * channel's group.
 *
 * @param {{ channel: any, onDone: () => void }} props - The channel, and what
 * to do once saved
 * @returns {Markup} The picker
 */
export const GroupPicker = ({ channel, onDone }) => {
  const path = encodeURIComponent(channel.id);
  const groups = useResource(
    signal => api.get(`/messaging/channels/${path}/groups`, { signal }),
    [channel.id]
  );
  const [value, setValue] = useState(channel.group ?? '');
  const [manual, setManual] = useState(false);
  /** @type {Group[]} */
  const list = groups.data?.groups ?? [];
  const hint = PLATFORMS.find(item => item.id === channel.platform)?.groupHint;

  /** Saves the chosen group, none when empty. */
  const save = async () => {
    await api.post(`/messaging/channels/${path}/group`, {
      group: value.trim() || null,
    });
    toast('Group saved.', 'ok');
    onDone();
  };

  if (groups.loading) {
    return html`<${SkeletonRow} label="Loading groups…" />`;
  }

  return html`<div class="stack">
    <${ErrorNotice}
      error=${groups.error}
      retry=${groups.reload}
      title="Couldn’t load the groups"
    />
    ${
      list.length === 0 && !groups.error
        ? html`<p class="muted">
            No groups yet. Add the bot (or the linked WhatsApp number) to a
            group, then refresh.
          </p>`
        : null
    }
    <${GroupField}
      list=${list}
      manual=${manual}
      value=${value}
      onChange=${setValue}
      hint=${hint}
    />
    <${FormActions}>
      ${
        list.length > 0
          ? html`<button
              type="button"
              class="ghost"
              onClick=${() => setManual(!manual)}
            >
              ${manual ? 'Pick from the list' : 'Enter an id'}
            </button>`
          : null
      }
      <${ActionButton} onClick=${groups.reload}
        ><${Icon} name="refresh" />Refresh<//
      >
      <${ActionButton} class="primary" onClick=${save}>Save group<//>
    <//>
  </div>`;
};
