import { useState } from 'preact/hooks';

import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { html } from '../../lib/html.mjs';
import {
  ATTENTION_REMINDER_MINUTES,
  ATTENTION_WARNING_INTERVAL,
  DAILY_NOTIFICATION_TIME,
  LEGACY_REMINDER_MINUTES,
  REMINDER_BACKOFF_CAP_MINUTES,
} from '../../lib/notification-defaults.mjs';
import { href } from '../../lib/router.mjs';

/** @import { DraftForm } from '../../components/draft-status.mjs' */
/** @import { Markup } from '../../types.d.ts' */

const categories = {
  approvals: 'Approvals and decisions',
  questions: 'Questions and blockers',
  errors: 'Errors and critical alerts',
  warnings: 'Warnings',
  info: 'Informational alerts',
  usage: 'Usage limits',
  failed: 'Failed or parked jobs',
  finished: 'Finished jobs',
  progress: 'Other progress',
  brief: 'Daily brief',
  messages: 'Messages and mentions',
};

/** @param {{label:string,value:string,set:(next:string)=>void,inherit:string}} props - Category and its delivery rule
 * @returns {Markup} Frequency and optional interval
 */
const Rule = ({ label, value, set, inherit }) => {
  const digest = /^\d*m$/.test(value);
  return html`<div class="stack">
    <${SelectField}
      label=${label}
      value=${digest ? 'digest' : value}
      options=${[
        { value: 'inherit', label: inherit },
        { value: 'immediate', label: 'Immediately' },
        { value: 'digest', label: 'Digest every…' },
        { value: 'daily', label: 'Once a day' },
        { value: 'never', label: 'Never' },
      ]}
      onChange=${(/** @type {string} */ next) => set(next === 'digest' ? '30m' : next)}
    />
    ${digest && html`<${TextField} label=${`${label} · minutes`} type="number" min="1" max="1440" required value=${value.slice(0, -1)} onInput=${(/** @type {string} */ next) => set(`${next}m`)} />`}
  </div>`;
};

/** @param {{draft:DraftForm}} props - Shared messaging draft
 * @returns {Markup} Chat notification settings
 */
export const NotificationFields = ({ draft }) => {
  const [target, pick] = useState('');
  const { channels, notifications = {}, progress } = draft.values;
  const [id, route] = target.split(':');
  const rules = id
    ? notifications.channels?.[id]?.[route]
    : notifications.defaults;
  /** @param {string} category - Rule to change
   * @param {string} next - Frequency
   */
  const change = (category, next) => {
    if (!id) {
      draft.set(`notifications.defaults.${category}`)(next);
      return;
    }
    const all = notifications.channels ?? {};
    draft.set('notifications.channels')({
      ...all,
      [id]: { ...all[id], [route]: { ...rules, [category]: next } },
    });
  };
  return html`<div class="form">
    <div class="form-grid">
      <${SelectField}
        label="Send to"
        options=${destinations(channels)}
        value=${target}
        onChange=${pick}
      />
      <${SelectField}
        label="Base schedule for all channels"
        value=${progress.level}
        options=${[{ value: 'attention', label: 'Needs attention only' }, 'quiet', 'normal', 'verbose']}
        onChange=${draft.set('progress.level')}
      />
    </div>
    <p class="muted">
      ${route === 'group' ? html`Only summaries enabled in <a href=${href('/people')}>channel settings</a> can go to the group. Everyone there can see them.` : 'Channel rules override the base schedule. Delayed approvals may expire before you see them.'}
    </p>
    ${
      progress.level === 'attention' &&
      html`<p class="muted">
        By default, warnings arrive in a digest. Repeats of the same warning
        share one line.
      </p>`
    }
    <div class="form-grid">
      ${Object.entries(categories).map(([key, label]) => html`<${Rule} key=${key} label=${label} value=${rules?.[key] ?? 'inherit'} inherit=${inherited(key, id, notifications, progress.level)} set=${(/** @type {string} */ next) => change(key, next)} />`)}
    </div>
    <${Timing} draft=${draft} />
  </div>`;
};

/** @param {any[]} channels - Configured chats
 * @returns {{label:string,value:string}[]} Enabled delivery routes
 */
const destinations = channels => {
  const options = [
    { value: '', label: 'All channels' },
    ...channels.flatMap((/** @type {any} */ channel) => {
      const name = channel.label || channel.id;
      return [
        ...(channel.dm
          ? [{ value: `${channel.id}:dm`, label: `${name} · Direct messages` }]
          : []),
        ...(channel.group
          ? [{ value: `${channel.id}:group`, label: `${name} · Group` }]
          : []),
      ];
    }),
  ];
  return options;
};

/** @param {{draft:DraftForm}} props - Global timing fields
 * @returns {Markup} Timing settings
 */
const Timing = ({ draft }) => {
  const { notifications = {}, progress } = draft.values;
  const attention = progress.level === 'attention';
  const base = attention ? ATTENTION_REMINDER_MINUTES : LEGACY_REMINDER_MINUTES;
  const gap = notifications.reminderMinutes ?? base;
  return html`<div class="form">
    <h3>Timing for all channels</h3>
    <p class="muted">
      Times use the instance time zone. All scheduled notices wait during quiet
      hours. Set equal times to turn quiet hours off.
    </p>
    <div class="form-grid">
      <${TextField}
        type="time"
        label="Quiet from"
        required
        value=${notifications.quietStart ?? '00:00'}
        onInput=${draft.set('notifications.quietStart')}
      />
      <${TextField}
        type="time"
        label="Quiet until"
        required
        value=${notifications.quietEnd ?? '00:00'}
        onInput=${draft.set('notifications.quietEnd')}
      />
      <${TextField}
        type="time"
        label="Daily brief at"
        value=${progress.dailyBrief ?? ''}
        hint=${`Clear to turn off the overview. Once-a-day rules then use ${DAILY_NOTIFICATION_TIME}.`}
        onInput=${(/** @type {string} */ next) => draft.set('progress.dailyBrief')(next || null)}
      />
      <${TextField}
        type="number"
        label="First decision reminder gap (minutes)"
        min="1"
        max="43200"
        required
        value=${gap}
        hint=${
          attention
            ? `Default ${base} minutes. The gap doubles after each reminder, up to ${Math.max(gap, REMINDER_BACKOFF_CAP_MINUTES)} minutes.`
            : `Default ${base} minutes. The same gap applies after every reminder.`
        }
        onInput=${(/** @type {string} */ next) => draft.set('notifications.reminderMinutes')(Number(next))}
      />
    </div>
  </div>`;
};
/** @param {string} key - Category
 * @param {string} id - Channel id or empty
 * @param {any} notifications - Shared rules
 * @param {string} level - Base preset
 * @returns {string} Inherited frequency
 */
const inherited = (key, id, notifications, level) => {
  if (id) {
    const common = notifications.defaults?.[key];
    if (common && common !== 'inherit') {
      return /^\d+m$/.test(common)
        ? `Default · Every ${common}`
        : `Default · ${common}`;
    }
  }
  if (level !== 'attention') {
    return `Use ${level} preset`;
  }
  if (key === 'warnings') {
    return `Default · Digest after ${Number.parseInt(ATTENTION_WARNING_INTERVAL, 10)} minutes`;
  }
  return ['approvals', 'questions', 'errors', 'failed', 'messages'].includes(
    key
  )
    ? 'Default · Immediately'
    : 'Default · Never';
};
