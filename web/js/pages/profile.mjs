import {
  PeoplePanel,
  PersonCard,
  useChatPlatforms,
} from '../components/people.mjs';
import {
  PreferenceCard,
  PreferenceRow,
} from '../components/preference-card.mjs';
import {
  PasskeyDetails,
  SessionsTable,
} from '../components/sessions-table.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { Tabs, TabPanel } from '../components/tabs.mjs';
import { PageHeader, ErrorNotice } from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { actorLabel } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { navigate } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
import { cycleTheme, theme } from '../lib/theme.mjs';
import { DeliverySettings } from './profile/delivery.mjs';
import { SessionsPanel } from './security/sessions-panel.mjs';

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

/** @param {{id:string}} props - Signed-in owner
 * @returns {Markup} The same editable detail as the People directory */
const OwnerProfile = ({ id }) => {
  const platforms = useChatPlatforms();
  return html`<${PeoplePanel} selected=${id} platforms=${platforms} compact />`;
};

/** @param {{sessions?:boolean}} props - Selected profile tab
 * @returns {Markup} Personal records without directory or admin access */
const MemberProfile = ({ sessions }) => {
  const { data, error, reload } = useResource(
    signal => api.get('/auth/profile', { signal }),
    []
  );
  if (error) {
    return html`<${ErrorNotice} error=${error} retry=${reload} />`;
  }
  if (!data) {
    return html`<${SkeletonCard} shape="form" label="Loading profile" />`;
  }
  if (sessions) {
    return html`<${SessionsTable}
      sessions=${data.sessions}
      passkeys=${data.passkeys}
    />`;
  }
  return html`<${PersonCard} person=${data.person} me access=${data} />
    <${PreferenceCard} title="Dashboard passkeys">
      ${data.passkeys.map((/** @type {any} */ key) => html`<${PasskeyDetails} key=${key.id} passkey=${key} />`)}
      <p class="muted small">
        Ask an owner to manage your passkeys and sessions.
      </p>
    <//>`;
};

/** @param {{personId?:string,sessions:boolean}} props - The signed-in person's records
 * @returns {Markup} Their People card or sessions with role-appropriate actions */
const ProfileRecords = ({ personId, sessions }) => {
  if (!personId) {
    return null;
  }
  if (!isAdmin()) {
    return html`<${MemberProfile} sessions=${sessions} />`;
  }
  return sessions
    ? html`<${SessionsPanel} personId=${personId} />`
    : html`<${OwnerProfile} id=${personId} />`;
};

/** @param {{notifications?:boolean,sessions?:boolean}} props - Profile tab from the URL
 * @returns {Markup} Signed-in person's settings */
export const ProfilePage = ({ notifications, sessions }) => {
  const user = authState.value?.user;
  const person = user?.person;
  const personId = person?.id;
  let id = 'general';
  if (notifications) {
    id = 'notifications';
  } else if (sessions && person) {
    id = 'sessions';
  }
  return html`<${PageHeader}
      title="Profile"
      description=${person?.name ?? actorLabel(user?.actor)}
    />
    <${Tabs}
      tabs=${[
        { id: 'general', label: 'General' },
        { id: 'notifications', label: 'Notifications' },
        ...(person ? [{ id: 'sessions', label: 'Sessions' }] : []),
      ]}
      label="Profile"
      value=${id}
      onChange=${(/** @type {string} */ tab) => navigate(tab === 'general' ? '/profile' : `/profile/${tab}`)}
    />
    <${TabPanel} id=${id}>
      ${
        notifications
          ? html`<${NotificationsTab} key=${personId} />`
          : html`<div class="stack">
              <h2 class="sr-only">
                ${id === 'sessions' ? 'Sessions' : 'Person profile'}
              </h2>
              <${ProfileRecords}
                key=${personId}
                personId=${personId}
                sessions=${id === 'sessions'}
              />
              ${
                id === 'general' &&
                html`<${PreferenceCard} title="Appearance">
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
            </div>`
      }
    <//>`;
};
