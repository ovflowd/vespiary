import { useRef, useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Icon } from '../../components/icons.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import {
  PreferenceCard,
  PreferenceRow,
} from '../../components/preference-card.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { api } from '../../lib/api.mjs';
import { categories, localDelivery, utcDelivery } from '../../lib/delivery.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin, pageAllowed } from '../../lib/rights.mjs';
import { href, location } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';

/** @import {Preferences,Stored} from '../../lib/delivery.mjs' */
/** @import {Markup} from '../../types.d.ts' */

const channels = {
  web: 'Dashboard chat',
  telegram: 'Telegram',
  discord: 'Discord',
};

/** Serialize writes and restore the last confirmed draft on failure.
 * @param {Stored|null} [delivery] - Existing personal settings
 * @returns {{
 * draft: Preferences;
 * status: string;
 * toggle: (field: "channels" | "kinds" | "onlyCritical", key: string) => ()
 * => void;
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

  /** @param {'channels'|'kinds'|'onlyCritical'} field - List
   * @param {string} key - Choice
   * @returns {() => void} A handler that toggles the given preference value
   */
  const toggle = (field, key) => () => {
    const values = latest.current[field];
    edit({
      [field]: values.includes(key)
        ? values.filter(value => value !== key)
        : [...values, key],
    });
  };
  return { draft, status, toggle, edit };
};

/** @typedef {ReturnType<typeof usePreferences>} Editor */
/** @typedef {{delivery?:Stored|null,connected?:string[],offline?:string[],unconfirmedChats?:string[],refresh:()=>Promise<void>,children?:Markup}} Props */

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

/** @param {{editor:Editor,settings:Props}} props - Personal routes
 * @returns {Markup} Destinations with verified connection status */
const Channels = ({ editor, settings }) => {
  const {
    connected = [],
    offline = [],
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
      const unavailable = offline.includes(platform);
      const missing = unconfirmedChats.includes(platform)
        ? 'Confirmation needed'
        : 'Not connected';
      const status = unavailable ? 'Offline' : missing;
      /** Queue a private test independently of automatic delivery. */
      const test = async () => {
        await api.post('/notifications', { action: 'test', channel: platform });
        toast(`Test queued for ${name}.`, 'ok');
      };
      return html`<${PreferenceRow}
          key=${platform}
          label=${name}
          icon=${platform === 'web' ? html`<${Icon} name="monitor" />` : html`<${IntegrationIcon} kind=${platform} size="small" />`}
          description=${html`<${Badge} tone=${ready ? 'ok' : 'neutral'}>${ready ? 'Connected' : status}<//>`}
          checked=${draft.channels.includes(platform)}
          onToggle=${toggle('channels', platform)}
        >
          ${unavailable && html`<${ActionButton} class="small" onClick=${refresh}>Check connection<//>`}
          ${!ready && !unavailable && html`<a href=${href(`/profile/notifications?connect=${platform}`)} aria-label=${`Connect ${name}`}>Connect</a>`}
          ${ready && html`<${ActionButton} class="small" label=${`Send test to ${name}`} onClick=${test}>Send test<//>`}
        <//>
        ${!ready && !unavailable && location.value.query.get('connect') === platform && html`<${Connect} platform=${platform} name=${name} refresh=${refresh} />`}`;
    })}
  <//>`;
};

/** @param {{editor:Editor}} props - Private digest filters
 * @returns {Markup} Severity and category controls */
const Categories = ({ editor: { draft, toggle } }) =>
  html` <${PreferenceCard}
    title="Categories"
    description="Approvals and requests start on. Select “Only critical” to skip lower-severity messages in a category."
  >
    ${Object.entries(categories).map(
      ([key, [label, description]]) =>
        html` <${PreferenceRow}
          key=${key}
          label=${label}
          description=${description}
          checked=${draft.kinds.includes(key)}
          onToggle=${toggle('kinds', key)}
        >
          <label class="check small"
            ><input
              type="checkbox"
              aria-label=${`Only critical for ${label}`}
              checked=${draft.onlyCritical.includes(key)}
              disabled=${!draft.kinds.includes(key)}
              onChange=${toggle('onlyCritical', key)}
            />
            Only critical</label
          >
        <//>`
    )}
  <//>`;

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
    <${Channels} editor=${editor} settings=${settings} />
    <${Categories} editor=${editor} />
    <${QuietHours} editor=${editor} />
  </div>`;
};
