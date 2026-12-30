import { useState } from 'preact/hooks';

import { CopyValue } from '../../components/buttons/copy-value.mjs';
import { ChannelCard } from '../../components/channels/channel-card.mjs';
import { ChannelForm } from '../../components/channels/channel-form.mjs';
import { InlineCode } from '../../components/markdown.mjs';
import { Notice } from '../../components/notice.mjs';
import { TermsStatus } from '../../components/terms.mjs';
import { Card } from '../../components/ui/card.mjs';
import { PageHeader } from '../../components/ui/page-header.mjs';
import { useWindowsByAccount } from '../../components/usage-windows.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { integrationStatus } from '../../lib/integration-kinds.mjs';
import { signsInOnNodes } from '../../lib/login.mjs';
import { useNodes } from '../../lib/provider-hosts.mjs';
import { useAccounts } from '../../lib/resources.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { href, location, navigate } from '../../lib/router.mjs';
import { SECTION_DESCRIPTIONS } from '../../lib/settings-labels.mjs';
import { settingsPath } from '../../lib/settings-search.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import {
  AccountActions,
  AccountSettings,
} from '../accounts/account-settings.mjs';
import { NodeSignIns } from '../accounts/node-sign-ins.mjs';
import { AccountCard } from '../git/account-card.mjs';
import { GitAccountSettings } from '../git/account-settings.mjs';
import {
  EditPermissions,
  testAccount,
  verifyGrants,
} from '../git/accounts-panel.mjs';
import { LoginScope } from '../integrations.mjs';
import { useChannels } from '../messaging.mjs';
import { RemoteSettings } from '../projects/remote-form.mjs';
import { PinAction, useRemotes } from '../projects/remotes-panel.mjs';
import { kindOf, useRunners } from '../runners.mjs';
import { PoolCard } from '../runners/pool-card.mjs';
import { PoolForm } from '../runners/pool-form.mjs';
import {
  IntegrationItem,
  itemStatus,
  offersSignIn,
  RemoveAction,
  runTest,
  SignInAction,
  UsageLine,
} from './card.mjs';
import { Instance } from './loaded-instance.mjs';
import { SignInDialog, useIntegrations } from './overview.mjs';
import { SECTIONS, sectionPath } from './sections.mjs';
import { useDropSettings } from './settings-form.mjs';

/** @import { Markup, Resource } from '../../types.d.ts' */
/** @import { RunnerKind } from '../runners/types.d.ts' */

/**
 * @typedef {object} InstanceProps
 * @property {string} id - The integration's id in its own service
 * @property {() => void} leave - Goes back to the section, once it is removed
 */

/**
 * An entry of Installed, which has an integration's status and users.
 *
 * @param {Resource<any>} list - The integrations of its group
 * @param {string} id - Its id in its own service
 * @returns {any} The integration, or nothing while it loads or without one
 */
const itemOf = (list, id) =>
  list.data?.integrations.find((/** @type {any} */ entry) => entry.ref === id);

/**
 * An integration's card with the form of its own settings beside it.
 *
 * @param {{ card: Markup, children: Markup }} props - The card and the form
 * @returns {Markup} The two
 */
const WithSettings = ({ card, children }) =>
  html`<div class="grid pair">
    ${card}
    <${Card} title="Settings">${children}<//>
  </div>`;

/**
 * What applies to every integration of this kind, with a link to change it.
 *
 * @param {{ section: string, tab?: string }} props - The settings section,
 * and its tab
 * @returns {Markup} The line
 */
const SharedSettings = ({ section, tab }) =>
  html`<p class="muted">
    ${SECTION_DESCRIPTIONS[section]}${' '}
    <a class="nowrap" href=${href(settingsPath(section, tab))}
      >Edit shared settings</a
    >
  </p>`;

/**
 * A provider account.
 *
 * @param {InstanceProps} props - Its id, and the way back
 * @returns {Markup} The page's content
 */
const AgentInstance = ({ id, leave }) => {
  const list = useIntegrations('agent');
  const accounts = useAccounts();
  const windows = useWindowsByAccount();
  const [signing, setSigning] = useState(false);
  const item = itemOf(list, id);
  const account = accounts.data?.accounts.find(
    (/** @type {any} */ entry) => entry.id === id
  );
  /** Reloads the account and its status. */
  const reload = async () => {
    await Promise.all([accounts.reload(), list.reload()]);
  };

  return html`<${Instance}
    id=${id}
    resources=${[list, accounts]}
    found=${Boolean(item && account)}
  >
    ${() =>
      html`${isAdmin() && item.signIn ? html`<${LoginScope} />` : null}
        <${WithSettings}
          card=${html`<${IntegrationItem}
            item=${item}
            windows=${windows.get(id)}
            reload=${reload}
            onSignIn=${() => setSigning(true)}
            onRemoved=${leave}
            more=${html`<${AccountActions} account=${account} reload=${reload} />`}
          />`}
        >
          <${AccountSettings} account=${account} reload=${reload} />
        <//>
        ${signsInOnNodes(account) && offersSignIn(item) ? html`<${NodeSignIns} account=${account} />` : null}
        <${SharedSettings} section="providers" tab=${item.kind} />
        <${SignInDialog}
          item=${signing ? item : null}
          onClose=${() => setSigning(false)}
          onDone=${reload}
        />`}
  <//>`;
};

/**
 * A Git account's sign-in, beside its test on its own page. One with managed
 * permissions signs in again through Edit permissions.
 *
 * @param {{ item: any, managed: boolean, onSignIn: () => void }} props - The
 * account as an integration, whether its permissions are managed, and what
 * opens its sign-in
 * @returns {Markup} The button, or nothing
 */
const GitSignInAction = ({ item, managed, onSignIn }) =>
  managed ? null : html`<${SignInAction} item=${item} onSignIn=${onSignIn} />`;

/**
 * What uses a Git account, and its terms.
 *
 * @param {{ item: any, reload: () => void }} props - The account as an
 * integration, and a reload
 * @returns {Markup} The lines
 */
const GitFacts = ({ item, reload }) =>
  html`<div>
    <${UsageLine} item=${item} />
    <${TermsStatus} item=${item} reload=${reload} />
  </div>`;

/**
 * Who commits are from and who signs them, unless a profile says otherwise.
 *
 * @returns {Markup} The line
 */
const SharedAuthor = () =>
  html`<p class="muted">
    Commits without a profile use the same${' '}
    <a href=${href(settingsPath('executor', 'gitUser'))}>author</a> and${' '}
    <a href=${href(settingsPath('executor', 'signing'))}>signing key</a> for
    every Git account.
  </p>`;

/**
 * The status Installed shows, with the last test's words where they fit it: an
 * account whose token expired since keeps its last good test.
 *
 * @param {any} item - The account as an integration
 * @param {any} account - The account
 * @returns {ReturnType<typeof itemStatus> & { detail?: string }} The status
 */
const accountStatus = (item, { lastCheck }) => ({
  ...itemStatus(item),
  detail:
    (item.status === 'failing') === (lastCheck?.status === 'fail')
      ? lastCheck?.detail
      : undefined,
});

/**
 * The Git accounts, read again when one of them changes.
 *
 * @returns {ReturnType<typeof useResource<any>>} The accounts
 */
const useGitAccounts = () =>
  useResource(signal => api.get('/git/accounts', { signal }), [], {
    events: ['git.updated'],
  });

/**
 * A Git account.
 *
 * @param {InstanceProps} props - Its id, and the way back
 * @returns {Markup} The page's content
 */
const GitInstance = ({ id, leave }) => {
  const list = useIntegrations('git');
  const accounts = useGitAccounts();
  const [dialog, setDialog] = useState(
    /** @type {null | 'permissions' | 'sign-in'} */ (null)
  );
  const item = itemOf(list, id);
  const account = accounts.data?.accounts.find(
    (/** @type {any} */ entry) => entry.id === id
  );
  /** Reloads the account and what uses it. */
  const reload = async () => {
    await Promise.all([accounts.reload(), list.reload()]);
  };
  /** Closes the open dialog and reloads. */
  const close = () => {
    setDialog(null);
    void reload();
  };

  return html`<${Instance}
    id=${id}
    resources=${[list, accounts]}
    found=${Boolean(item && account)}
  >
    ${() =>
      html`<${WithSettings}
          card=${html`<${AccountCard}
            account=${account}
            status=${accountStatus(item, account)}
            onTest=${testAccount}
            onVerify=${() => verifyGrants(account, reload)}
            onEdit=${() => setDialog('permissions')}
            actions=${html`<${GitSignInAction}
              item=${item}
              managed=${Boolean(account.connection)}
              onSignIn=${() => setDialog('sign-in')}
            />`}
            menu=${html`<${RemoveAction}
              item=${item}
              reload=${reload}
              onRemoved=${leave}
            />`}
          >
            <${GitFacts} item=${item} reload=${reload} />
          <//>`}
        >
          <${GitAccountSettings} account=${account} reload=${reload} />
        <//>
        <${SharedAuthor} />
        <${EditPermissions}
          account=${dialog === 'permissions' ? account : null}
          onClose=${close}
        />
        <${SignInDialog}
          item=${dialog === 'sign-in' ? item : null}
          onClose=${() => setDialog(null)}
          onDone=${reload}
        />`}
  <//>`;
};

/**
 * A file remote, whose host key is pinned here too.
 *
 * @param {InstanceProps} props - Its id, and the way back
 * @returns {Markup} The page's content
 */
const FileInstance = ({ id, leave }) => {
  const list = useIntegrations('file');
  const remotes = useRemotes();
  const item = itemOf(list, id);
  const remote = remotes.data?.remotes.find(
    (/** @type {any} */ entry) => entry.id === id
  );
  /** Reloads the remote and its status. */
  const reload = async () => {
    await Promise.all([remotes.reload(), list.reload()]);
  };

  return html`<${Instance}
    id=${id}
    resources=${[list, remotes]}
    found=${Boolean(item && remote)}
  >
    ${() =>
      html`<${WithSettings}
        card=${html`<${IntegrationItem}
          item=${item}
          reload=${reload}
          onSignIn=${() => {}}
          onRemoved=${leave}
          step=${remote.kind === 'smb' ? null : html`<${PinAction} remote=${remote} reload=${reload} />`}
        />`}
      >
        <${RemoteSettings} remote=${remote} reload=${reload} />
      <//>`}
  <//>`;
};

/**
 * What keeps a pool from working: what Installed says about a GitHub pool, and
 * slots its node does not have yet, with the command that adds them.
 *
 * @param
 * {{ pool: any, node?: string, kind: RunnerKind, item: any }}
 * props - The pool, its node's name, its kind, and a GitHub pool as an
 * integration
 * @returns {Markup} The notices, or nothing for a pool that works
 */
const PoolProblems = ({ pool, node, kind, item }) =>
  html`${
    item?.status === 'failing'
      ? html`<${Notice}
          tone="danger"
          title=${integrationStatus(item.status).label}
        >
          <p><${InlineCode} text=${item.detail} /></p>
        <//>`
      : null
  }
  ${
    pool.status?.state === 'not-installed'
      ? html`<${Notice}
          title=${`Install the ${kind.unit}s on ${node ?? 'its node'} first`}
        >
          <p>Run this there as root:</p>
          <div class="copy-command">
            <${CopyValue}
              value=${`sudo vespiary install runners --kind ${pool.kind}`}
            />
          </div>
        <//>`
      : null
  }`;

/**
 * A runner pool of any kind. A GitHub pool is an integration too, which has
 * the test of its credential.
 *
 * @param {InstanceProps} props - Its id, and the way back
 * @returns {Markup} The page's content
 */
const PoolInstance = ({ id, leave }) => {
  const runners = useRunners();
  const list = useIntegrations('ci');
  const item = itemOf(list, id);
  const kinds = runners.data?.kinds ?? [];
  const pool = runners.data?.pools.find(
    (/** @type {any} */ entry) => entry.id === id
  );
  const kind = kindOf(kinds, pool?.kind);
  const node = useNodes()?.find(entry => entry.id === pool?.nodeId)?.name;
  /** Reloads the pool and its status. */
  const reload = async () => {
    await Promise.all([runners.reload(), list.reload()]);
  };

  return html`<${Instance}
    id=${id}
    resources=${[runners, list]}
    found=${Boolean(pool)}
  >
    ${() =>
      html`<${PoolProblems}
          pool=${pool}
          node=${node}
          kind=${kind}
          item=${item}
        />
        <${PoolCard}
          pool=${pool}
          node=${node}
          kind=${kind}
          reload=${reload}
          onTest=${item && (() => runTest(item, reload))}
          onRemoved=${leave}
        />
        ${
          kind.unknown
            ? null
            : html`<${Card} title="Settings">
                <${PoolForm} pool=${pool} kinds=${kinds} onDone=${reload} />
              <//>`
        }
        <${SharedSettings} section="runners" />`}
  <//>`;
};

/**
 * A chat channel. The dashboard's own chat is built in and has no page.
 *
 * @param {InstanceProps} props - Its id, and the way back
 * @returns {Markup} The page's content
 */
const ChannelInstance = ({ id, leave }) => {
  const messaging = useChannels();
  const list = useIntegrations('chat');
  const item = itemOf(list, id);
  const channel = messaging.data?.channels.find(
    (/** @type {any} */ entry) => entry.id === id && entry.platform !== 'web'
  );

  return html`<${Instance}
    id=${id}
    resources=${[messaging, list]}
    found=${Boolean(channel)}
  >
    ${() =>
      html`<${WithSettings}
          card=${html`<${ChannelCard}
            channel=${channel}
            onChanged=${messaging.reload}
            onRemoved=${leave}
          >
            ${item ? html`<${TermsStatus} item=${item} reload=${list.reload} />` : null}
          <//>`}
        >
          <${ChannelForm}
            channel=${channel}
            existingIds=${[]}
            onDone=${messaging.reload}
          />
        <//>
        <${SharedSettings} section="messaging" />`}
  <//>`;
};

/** What each section's integrations show on their own page. */
const INSTANCES =
  /** @type {Record<string, (props: InstanceProps) => Markup>} */ ({
    agents: AgentInstance,
    git: GitInstance,
    files: FileInstance,
    runners: PoolInstance,
    chat: ChannelInstance,
  });

/**
 * One integration's own page: its card, its settings and a link to those it
 * shares with others of its kind.
 *
 * @param {{ section: string, id: string }} props - Its section, and its id
 * there
 * @returns {Markup} The page
 */
export const IntegrationPage = ({ section, id }) => {
  const known = Object.hasOwn(INSTANCES, section);
  const back = known ? sectionPath(section) : '/integrations';
  const label = SECTIONS.find(entry => entry.id === section)?.label;
  const { path } = location.value;
  const dropSettings = useDropSettings();
  /** Goes back to the section, unless another page was opened meanwhile. */
  const leave = () => {
    dropSettings(id);
    if (location.peek().path === path) {
      navigate(back, { replace: true });
    }
  };

  return html`<${PageHeader} title="Integration" />
    <div class="stack">
      <a href=${href(back)}>← Back to ${known ? label : 'Integrations'}</a>
      ${
        known
          ? html`<${INSTANCES[section]} key=${id} id=${id} leave=${leave} />`
          : html`<${Instance} id=${id} resources=${[]} found=${false} />`
      }
    </div>`;
};
