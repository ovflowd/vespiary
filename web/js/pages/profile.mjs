import { useState } from 'preact/hooks';

import {
  PeoplePanel,
  PersonCard,
  useChatPlatforms,
} from '../components/people.mjs';
import { LinkCodeDialog } from '../components/people/link-code.mjs';
import {
  PreferenceCard,
  PreferenceRow,
} from '../components/preference-card.mjs';
import {
  PasskeyDetails,
  SessionsTable,
} from '../components/sessions-table.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { TabBar } from '../components/tab-bar.mjs';
import { TabPanel } from '../components/tabs.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { api } from '../lib/api.mjs';
import { THEMES } from '../lib/constants.mjs';
import { actorLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { navigate } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
import { humanize } from '../lib/settings-labels.mjs';
import { setTheme, theme } from '../lib/theme.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { DeliverySettings } from './profile/delivery.mjs';
import { LinkedAccounts } from './profile/git-links.mjs';
import { GitTab } from './profile/git.mjs';
import { BrowserPush } from './profile/push.mjs';
import { SessionsPanel } from './system/sessions-panel.mjs';
import { TokensPanel } from './system/tokens-panel.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @import {LinkCode} from '../components/people/link-code.mjs' */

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
  const browser = html`<${BrowserPush} />`;
  const waiting = error
    ? browser
    : html`<${SkeletonCard} shape="form" label="Loading delivery settings" />`;
  return html`<${ErrorNotice} error=${error} retry=${reload} />
    ${data ? html`<${DeliverySettings} ...${data} refresh=${reload}>${browser}<//>` : waiting}`;
};

/** @returns {Markup} Theme setting for this browser */
const BrowserPreferences = () =>
  html`<section class="access">
    <h3 class="access-title">This browser</h3>
    <${PreferenceRow} label="Theme">
      <div class="policy-segments" role="group" aria-label="Theme">
        ${THEMES.map(value => html`<button type="button" class="small" aria-pressed=${theme.value === value} onClick=${() => setTheme(value)}>${humanize(value)}</button>`)}
      </div>
    <//>
  </section>`;

/** @param {{id:string}} props - Signed-in owner
 * @returns {Markup} The same editable detail as the People directory */
const OwnerProfile = ({ id }) => {
  const platforms = useChatPlatforms();
  return html`<${PeoplePanel}
    selected=${id}
    platforms=${platforms}
    preferences=${html`<${BrowserPreferences} />`}
    own=${html`<${LinkedAccounts} />`}
    compact
  />`;
};

/** @param {{sessions?:boolean}} props - Selected profile tab
 * @returns {Markup} Personal records without directory or admin access */
const MemberProfile = ({ sessions }) => {
  const { data, error, reload } = useResource(
    signal => api.get('/auth/profile', { signal }),
    [],
    {
      events: ['changed.person', 'changed.group', 'changed.auth'],
      intervalMs: 60_000,
    }
  );
  const platforms = useChatPlatforms();
  const [linkCode, setLinkCode] = useState(/** @type {?LinkCode} */ (null));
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
  return html`<${PersonCard}
      person=${data.person}
      me
      access=${data}
      platforms=${platforms}
      onLinkCode=${setLinkCode}
      preferences=${html`<${BrowserPreferences} />`}
      own=${html`<${LinkedAccounts} />`}
    />
    <${LinkCodeDialog}
      linkCode=${linkCode}
      onClose=${() => {
        setLinkCode(null);
        void reload();
      }}
    />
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
    return html`<${PreferenceCard} title="Profile"
      ><${BrowserPreferences}
    /><//>`;
  }
  if (!isAdmin()) {
    return html`<${MemberProfile} sessions=${sessions} />`;
  }
  return sessions
    ? html`<${SessionsPanel} personId=${personId} />`
    : html`<${OwnerProfile} id=${personId} />`;
};

/** The tabs only somebody on People has, and what they are called. */
const PERSON_TABS = [
  { id: 'sessions', label: 'Sessions' },
  { id: 'tokens', label: 'API tokens' },
  { id: 'git', label: 'Git' },
];

/** @param {{id:string,personId?:string}} props - The open tab and whose profile
 * @returns {Markup} What the tab shows. Its heading is for screen readers only: the tab names it */
const TabContent = ({ id, personId }) => {
  if (id === 'notifications') {
    return html`<${NotificationsTab} />`;
  }
  if (id === 'git') {
    return html`<${GitTab} />`;
  }
  const tab = PERSON_TABS.find(item => item.id === id);
  return html`<div class="stack">
    <h2 class="sr-only">${tab?.label ?? 'Person profile'}</h2>
    ${
      id === 'tokens'
        ? html`<${TokensPanel} personId=${personId} />`
        : html`<${ProfileRecords}
            personId=${personId}
            sessions=${id === 'sessions'}
          />`
    }
  </div>`;
};

/** @param {{notifications?:boolean,sessions?:boolean,tokens?:boolean,git?:boolean}} props - Profile tab from the URL
 * @returns {Markup} Signed-in person's settings */
export const ProfilePage = ({ notifications, sessions, tokens, git }) => {
  const user = authState.value?.user;
  const person = user?.person;
  const personId = person?.id;
  const open = new Set([
    sessions && 'sessions',
    tokens && 'tokens',
    git && 'git',
  ]);
  const personTabs = person ? PERSON_TABS : [];
  const tab = personTabs.find(item => open.has(item.id));
  const id = notifications ? 'notifications' : (tab?.id ?? 'general');
  return html`<${PageHeader}
      title="Profile"
      description=${person?.name ?? actorLabel(user?.actor)}
    />
    <${TabBar}
      tabs=${[
        { id: 'general', label: 'General' },
        { id: 'notifications', label: 'Notifications' },
        // Git is listed once jobs can use it. Until then it opens by its address.
        ...personTabs.filter(item => item.id !== 'git' || id === 'git'),
      ]}
      label="Profile"
      value=${id}
      onChange=${(/** @type {string} */ next) => navigate(next === 'general' ? '/profile' : `/profile/${next}`)}
    />
    <${TabPanel} id=${id} class="stack">
      <${TabContent} key=${personId} id=${id} personId=${personId} />
    <//>`;
};
