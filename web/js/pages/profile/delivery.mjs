import { useRef, useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { Icon } from '../../components/icons.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import {
  PreferenceCard,
  PreferenceRow,
} from '../../components/preference-card.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { DataTable } from '../../components/ui/data-table.mjs';
import { api } from '../../lib/api.mjs';
import {
  categories,
  categoryEdit,
  localDelivery,
  utcDelivery,
} from '../../lib/delivery.mjs';
import { useMedia } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin, pageAllowed } from '../../lib/rights.mjs';
import { href, location } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';

/** @import {Preferences,Stored,Subscription} from '../../lib/delivery.mjs' */
/** @import {Markup} from '../../types.d.ts' */

const channels = {
  web: 'Dashboard chat',
  telegram: 'Telegram',
  discord: 'Discord',
  whatsapp: 'WhatsApp',
  slack: 'Slack',
};

/** Serialize writes and restore the last confirmed draft on failure.
 * @param {Stored|null} [delivery] - Existing personal settings
 * @returns {{
 * draft: Preferences;
 * status: string;
 * toggle: (key:string) => () => void;
 * edit: (patch: Partial<Preferences>) => void
 * }} The delivery preferences draft, status, and editing controls
 */
const usePreferences = delivery => {
  const [draft, setDraft] = useState(() => localDelivery(delivery));
  const [status, setStatus] = useState('');
  const confirmed = useRef(draft);
  const latest = useRef(draft);
  const queue = useRef(Promise.resolve());

  /** @param {Partial<Preferences>} patch - One edit */
  const edit = patch => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setDraft(next);
    if (next.quiet && (!next.start || !next.end || next.start === next.end)) {
      setStatus('Choose two different times.');
      return;
    }
    setStatus('Saving…');
    const previous = queue.current;
    /** Preserve click order even when the network is slow. */
    const write = async () => {
      await previous;
      try {
        await api.post('/notifications', utcDelivery(next));
        confirmed.current = next;
        if (latest.current === next) {
          setStatus('Saved');
        }
      } catch (error) {
        toastError(error);
        if (latest.current === next) {
          latest.current = confirmed.current;
          setDraft(confirmed.current);
          setStatus('Could not save. Previous settings restored.');
        }
      }
    };
    queue.current = write();
  };

  /** @param {string} key - Choice
   * @returns {() => void} A handler that toggles the given preference value
   */
  const toggle = key => () => {
    const values = latest.current.channels;
    edit({
      channels: values.includes(key)
        ? values.filter(value => value !== key)
        : [...values, key],
    });
  };
  return { draft, status, toggle, edit };
};

/** @typedef {ReturnType<typeof usePreferences>} Editor */
/** @typedef {{delivery?:Stored|null,connected?:string[],offline?:string[],dmDisabled?:string[],ineligible?:string[],unconfirmedChats?:string[],checking?:boolean,refresh:()=>Promise<void>,children?:Markup}} Props */

/** @param {{platform:string,name:string,refresh:Props['refresh']}} props - Private channel setup
 * @returns {Markup} Help for the signed-in person */
const Connect = ({ platform, name, refresh }) =>
  html` <div class="stack">
    <strong>Connect ${name}</strong>
    ${
      platform === 'web'
        ? html`<p>
            Ask an owner to turn the dashboard chat on and to let you ask
            questions or post requests.
            ${pageAllowed('/settings') && html`<a href=${href('/settings/messaging')}>Messaging settings</a>`}
          </p>`
        : html`<p>
            ${isAdmin() ? html`Create a link code for yourself in <a href=${href('/people')}>People</a>.` : 'Ask an owner for a link code and the bot name.'}
            Send <code>/link CODE</code> in a private message to the ${name}
            bot. Replace CODE with your link code.
            ${isAdmin() && html`<a href=${href('/integrations/chat')}>Manage bots</a>`}
          </p>`
    }
    <div class="row">
      <${ActionButton} class="small" onClick=${refresh}>Check connection<//>
      <a href=${href('/profile/notifications')}>Close instructions</a>
    </div>
  </div>`;

/** @param {{ready:boolean,disabled:boolean,unavailable:boolean,blocked:boolean,unconfirmed:boolean}} flags - Personal channel status
 * @returns {string} The channel's visible badge */
const channelBadge = ({
  ready,
  disabled,
  unavailable,
  blocked,
  unconfirmed,
}) => {
  if (ready) {
    return 'Connected';
  }
  if (disabled) {
    return 'Private messages disabled';
  }
  if (blocked) {
    return 'Chat access required';
  }
  if (unavailable) {
    return 'Offline';
  }
  return unconfirmed ? 'Confirmation needed' : 'Not connected';
};

/** @param {{editor:Editor,settings:Props}} props - Personal routes
 * @returns {Markup} Destinations with verified connection status */
const Channels = ({ editor, settings }) => {
  const {
    connected = [],
    offline = [],
    dmDisabled = [],
    ineligible = [],
    unconfirmedChats = [],
    refresh,
  } = settings;
  const { draft, toggle } = editor;
  return html`<${PreferenceCard}
    title="Channels"
    description="Private messages are off by default. Choose where to receive a copy of unread notifications."
  >
    ${Object.entries(channels).map(([platform, name]) => {
      const ready = connected.includes(platform);
      const disabled = dmDisabled.includes(platform);
      const unavailable = offline.includes(platform);
      const blocked = ineligible.includes(platform);
      const badge = channelBadge({
        ready,
        disabled,
        unavailable,
        blocked,
        unconfirmed: unconfirmedChats.includes(platform),
      });
      const connect = ![disabled, ready, unavailable, blocked].some(Boolean);
      /** Queue a private test independently of automatic delivery. */
      const test = async () => {
        await api.post('/notifications', { action: 'test', channel: platform });
        toast(`Test queued for ${name}.`, 'ok');
      };
      return html`<${PreferenceRow}
          key=${platform}
          label=${name}
          icon=${platform === 'web' ? html`<${Icon} name="monitor" />` : html`<${IntegrationIcon} kind=${platform} size="small" />`}
          description=${html`
            <${Badge} tone=${ready ? 'ok' : 'neutral'}>${badge}<//>
            ${blocked && html`<div>Check your chat permissions${platform === 'whatsapp' ? ' and membership in the bot’s group' : ''}.</div>`}
          `}
          checked=${draft.channels.includes(platform)}
          onToggle=${disabled && !draft.channels.includes(platform) ? undefined : toggle(platform)}
        >
          ${unavailable && html`<${ActionButton} class="small" onClick=${refresh}>Check connection<//>`}
          ${connect && html`<a href=${href(`/profile/notifications?connect=${platform}`)} aria-label=${`Connect ${name}`}>Connect</a>`}
          ${ready && html`<${ActionButton} class="small" label=${`Send test to ${name}`} onClick=${test}>Send test<//>`}
        <//>
        ${connect && location.value.query.get('connect') === platform && html`<${Connect} platform=${platform} name=${name} refresh=${refresh} />`}`;
    })}
  <//>`;
};

const intervals = [
  { value: '0', label: 'As available' },
  { value: '15', label: '15 minutes' },
  { value: '60', label: 'Hourly' },
  { value: '1440', label: '24 hours' },
];

/** @param {{editor:Editor,platform:string,name:string,kind:string,label:string}} props - One channel setting
 * @returns {Markup} A category or frequency selector */
const Choice = ({ editor: { draft, edit }, platform, name, kind, label }) => {
  /** @type {Subscription} */
  const subscription = draft.byChannel[platform] ?? draft;
  const { kinds, onlyCritical = [], intervalMinutes = 0 } = subscription;
  const frequency = kind === 'interval';
  const enabled = onlyCritical.includes(kind) ? 'Only critical' : 'All';
  const mode = kinds.includes(kind) ? enabled : 'Off';
  /** @param {string} value - New selection */
  const change = value => {
    if (frequency) {
      edit({
        byChannel: {
          ...draft.byChannel,
          [platform]: { kinds, onlyCritical, intervalMinutes: Number(value) },
        },
      });
    } else {
      edit(
        categoryEdit(draft, Object.keys(channels), platform, { kind, value })
      );
    }
  };
  return html`<${SelectField}
    label=${html`<span class="sr-only">${label} for ${name}</span>`}
    value=${frequency ? String(intervalMinutes) : mode}
    options=${frequency ? intervals : ['Off', 'All', 'Only critical']}
    onChange=${change}
  />`;
};

/** @param {{editor:Editor,connected:string[]}} props - Private digest filters
 * @returns {Markup} One column per connected platform, stacked on phones */
const Categories = ({ editor, connected }) => {
  const phone = useMedia('(width < 760px)');
  const available = [
    ['push', 'Browser notifications'],
    ...Object.entries(channels).filter(([id]) => connected.includes(id)),
  ];
  const groups = phone ? available.map(entry => [entry]) : [available];
  const rows = {
    interval: [
      'Summaries',
      'The messaging schedule can delay or silence a category.',
    ],
    ...categories,
  };
  return html`<${PreferenceCard}
    title="Categories"
    description="Choose what each channel receives. Turn on delivery for the channels you use."
  >
    ${groups.map(
      group =>
        html` <${DataTable}
          class="table-wrap delivery-categories"
          caption=${`Categories for ${group.map(([, name]) => name).join(', ')}`}
          columns=${['Category', ...group.map(([, name]) => name)]}
        >
          ${Object.entries(rows)
            .filter(
              ([kind]) =>
                kind !== 'interval' || group.some(([id]) => id !== 'push')
            )
            .map(
              ([kind, [label, hint]]) =>
                html`<tr key=${kind}>
                  <th scope="row">
                    ${label}
                    <div class="small muted">${hint}</div>
                  </th>
                  ${group.map(([platform, name]) => html`<td key=${platform}>${platform !== 'push' || kind !== 'interval' ? html`<${Choice} editor=${editor} platform=${platform} name=${name} kind=${kind} label=${label} />` : null}</td>`)}
                </tr>`
            )}
        <//>`
    )}
    <p>
      Group chats have separate settings under
      ${isAdmin() ? html`<a href=${href('/settings/messaging')}>Settings → Messaging → Notifications</a>` : 'Settings → Messaging → Notifications. Ask an owner to change them'}.
    </p>
  <//>`;
};

/** @param {{editor:Editor}} props - Local schedule
 * @returns {Markup} Quiet interval and exception */
const QuietHours = ({ editor: { draft, edit } }) =>
  html` <${PreferenceCard}
    title="Quiet hours"
    description=${`Times are shown in ${Intl.DateTimeFormat().resolvedOptions().timeZone} and saved in UTC. Local times may shift with daylight saving time.`}
  >
    <${PreferenceRow}
      label="Pause delivery"
      description="Off by default. Unread notifications can arrive when the pause ends."
      checked=${draft.quiet}
      onToggle=${() => edit({ quiet: !draft.quiet })}
    />
    ${
      draft.quiet &&
      html` <div class="row">
          ${['start', 'end'].map(
            key =>
              html`<label class="field"
                >${key === 'start' ? 'From' : 'Until'}
                <input
                  type="time"
                  required
                  value=${key === 'start' ? draft.start : draft.end}
                  onChange=${(/** @type {any} */ e) => edit({ [key]: e.currentTarget.value })}
              /></label>`
          )}
        </div>
        <${PreferenceRow}
          label="Allow critical alerts during quiet hours"
          checked=${draft.allowCritical}
          onToggle=${() => edit({ allowCritical: !draft.allowCritical })}
        />`
    }
  <//>`;

/** @param {Props} settings - Own profile from the notifications API
 * @returns {Markup} Personal delivery editor */
export const DeliverySettings = settings => {
  const editor = usePreferences(settings.delivery);
  return html`<div class="stack">
    <div class="row between delivery-status">
      <span>Changes save automatically.</span
      ><strong role="status">${editor.status}</strong>
    </div>
    ${settings.children}
    ${
      settings.checking
        ? html`<${SkeletonCard} shape="form" label="Checking chat channels" />`
        : html`<${Channels} editor=${editor} settings=${settings} />`
    }
    <${Categories} editor=${editor} connected=${settings.connected ?? []} />
    <${QuietHours} editor=${editor} />
  </div>`;
};
