import {
  PreferenceCard,
  PreferenceRow,
} from '../components/preference-card.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { Tabs, TabPanel } from '../components/tabs.mjs';
import { PageHeader, ErrorNotice } from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { actorLabel } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { navigate } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
import { cycleTheme, theme } from '../lib/theme.mjs';
import { DeliverySettings } from './profile/delivery.mjs';

/** @import {Markup} from '../types.d.ts' */

/** @returns {Markup} Preferences scoped by the signed-in session */
const NotificationsTab = () => {
  const { data, error, reload } = useResource(
    signal => api.get('/notifications?limit=1', { signal }),
    [],
    { events: ['messaging.status', 'settings.changed'] }
  );
  if (!authState.value?.user?.person) {
    return html`<p>
      Ask an owner to link your passkey to your person in People to enable
      private delivery.
    </p>`;
  }
  return html`<${ErrorNotice} error=${error} retry=${reload} />
    ${data ? html`<${DeliverySettings} ...${data} refresh=${reload} />` : !error && html`<${SkeletonCard} shape="form" label="Loading delivery settings" />`}`;
};

/** @param {{notifications?:boolean}} props - Profile tab from the URL
 * @returns {Markup} Signed-in person's settings */
export const ProfilePage = ({ notifications }) => {
  const user = authState.value?.user;
  const id = notifications ? 'notifications' : 'general';
  return html`<${PageHeader}
      title="Profile"
      description=${user?.person?.name ?? actorLabel(user?.actor)}
    />
    <${Tabs}
      tabs=${[
        { id: 'general', label: 'General' },
        { id: 'notifications', label: 'Notifications' },
      ]}
      label="Profile"
      value=${id}
      onChange=${(/** @type {string} */ tab) => navigate(tab === 'general' ? '/profile' : '/profile/notifications')}
    />
    <${TabPanel} id=${id}>
      ${
        notifications
          ? html`<${NotificationsTab} key=${user?.person?.id} />`
          : html` <${PreferenceCard} title="Appearance">
              <${PreferenceRow}
                label="Theme"
                description="Applies to this browser."
              >
                <button onClick=${cycleTheme}>
                  Change theme · ${theme.value}
                </button>
              <//>
            <//>`
      }
    <//>`;
};
