import { useEffect, useState } from 'preact/hooks';

import { accountState, needsSignIn } from '../../components/account-status.mjs';
import { AgentIcon } from '../../components/agent-label.mjs';
import { Modal } from '../../components/dialog.mjs';
import { AccountForm } from '../../components/forms/account-form.mjs';
import { Icon } from '../../components/icons.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { LoginTool } from '../../components/login-tool.mjs';
import { PeoplePanel, useChatPlatforms } from '../../components/people.mjs';
import { ProjectLink } from '../../components/project-link.mjs';
import { SkeletonRow } from '../../components/skeleton.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { api } from '../../lib/api.mjs';
import { AUTH_KIND_LABELS } from '../../lib/constants.mjs';
import { useClearDraft, useDraftValue } from '../../lib/draft-scope.mjs';
import { providerLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { canSignIn } from '../../lib/login.mjs';
import { accountIcon, sourceIcon } from '../../lib/project-sources.mjs';
import { useAccounts, useProjects } from '../../lib/resources.mjs';
import { href } from '../../lib/router.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { SignIn } from '../accounts/sign-in/dialog.mjs';
import { AccountForm as GitAccountForm } from '../git/account-form.mjs';
import { DeviceSignIn } from '../git/device-sign-in.mjs';
import { ProjectWithAccount } from '../projects/import-dialog.mjs';
import { StepFooter, StepSection } from './steps.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A saved account and its sign-in state.
 *
 * @param {{ account:any, icon:string, detail:string, children:Markup }} props - Account identity and status
 * @returns {Markup} The row
 */
const AccountItem = ({ account, icon, detail, children }) =>
  html`<li class="row between">
    <span class="with-icon"
      >${account.provider ? html`<${AgentIcon} agent=${{ provider: account.provider, accountId: account.id }} />` : html`<${IntegrationIcon} kind=${icon} size="small" />`}
      <span class="name-and-line"
        ><strong>${account.label}</strong
        ><span class="muted small">${detail}</span></span
      ></span
    >
    ${children}
  </li>`;

/**
 * Only device credentials can renew through the wizard.
 *
 * @param {{ account: any, onRenew: (account: any) => void }} props - Host account and sign-in opener
 * @returns {Markup} The account and any sign-in action
 */
const GitItem = ({ account, onRenew }) => {
  const login = account.username ?? account.lastCheck?.login;
  const expired = account.expiresAt && account.expiresAt <= Date.now();
  const failed = account.lastCheck?.status === 'fail';
  let issue = failed && 'Check failed';
  if (expired) {
    issue = 'Expired';
  } else if (account.hasSecret === false) {
    issue = 'Missing credential';
  }
  const canRenew = needsSignIn({
    ...account,
    status: issue ? 'failing' : 'ok',
    signIn:
      account.method === 'cli' ||
      (account.method === 'oauth' && Boolean(account.clientId)),
  });
  return html`<${AccountItem}
    account=${account}
    icon=${accountIcon(account)}
    detail=${login ? `${login} · ${account.host}` : account.host}
  >
    <span class="row"
      ><${Badge} tone=${issue ? 'warn' : 'ok'}>${issue || 'Connected'}<//>
      ${canRenew ? html`<button type="button" class="small" onClick=${() => onRenew(account)}><${Icon} name="login" />Sign in</button>` : null}</span
    >
  <//>`;
};

/**
 * Git credentials are optional, even when adding a provider account.
 *
 * @returns {Markup} Connected hosts and the add dialog
 */
const GitAccounts = () => {
  const git = useResource(signal => api.get('/git/accounts', { signal }), []);
  const [adding, setAdding] = useState(false);
  const [renew, setRenew] = useState(/** @type {any} */ (null));
  /** Closes the dialog after adding a credential. */
  const done = () => {
    setAdding(false);
    setRenew(null);
    void git.reload();
  };
  return html`<${StepSection} title="Git accounts">
    <div class="stack">
      <p>
        Connect a Git account to access private repositories and push branches.
      </p>
      <${ErrorNotice} error=${git.error} retry=${git.reload} />
      ${
        git.data?.accounts.length
          ? html`<ul class="setup-list">
              ${git.data.accounts.map((/** @type {any} */ account) => html`<${GitItem} key=${account.id} account=${account} onRenew=${setRenew} />`)}
            </ul>`
          : null
      }
      <div class="row">
        <button type="button" onClick=${() => setAdding(true)}>
          <${Icon} name="plus" />Add Git account
        </button>
      </div>
    </div>
    <${Modal}
      open=${Boolean(renew)}
      title=${`Sign in to ${renew?.label ?? ''}`}
      onClose=${() => setRenew(null)}
    >
      ${renew && html`<${DeviceSignIn} account=${renew} onDone=${done} />`}
    <//>
    <${Modal}
      open=${adding}
      title="Add Git account"
      onClose=${() => setAdding(false)}
    >
      ${adding && html`<${GitAccountForm} onDone=${done} onCancel=${() => setAdding(false)} />`}
    <//>
  <//>`;
};

/**
 * Only a matching CLI home proves a saved account is signed in. The
 * provider's default home can belong to someone else.
 *
 * @param {{list:any[], onSignIn:(account:any)=>void, completed:string[]}} props - Accounts and sign-ins this visit
 * @returns {Markup} The provider accounts
 */
const AddedAccounts = ({ list, onSignIn, completed }) => {
  const providers = useResource(
    signal => api.get('/providers', { signal }),
    []
  );
  return html`<ul class="setup-list">
    ${list.map(account => {
      const connected =
        account.secret?.set ||
        completed.includes(account.id) ||
        providers.data?.providers.some(
          (/** @type {any} */ provider) =>
            provider.id === account.provider &&
            provider.detected?.authenticated &&
            provider.login?.account?.id === account.id
        );
      const kind =
        account.authKind === 'cli_login'
          ? 'CLI login'
          : AUTH_KIND_LABELS[account.authKind];
      const health = { ...account, connected };
      const state = accountState(health);
      let status = null;
      if (state.text === 'disabled') {
        status = html`<${Badge}>Disabled<//>`;
      } else if (state.text === 'ok') {
        status = html`<${Badge} tone="ok">Connected<//>`;
      } else if (needsSignIn(health, state) && !providers.loading) {
        status = html`<${LoginTool} id=${account.provider}
          ><button
            type="button"
            class="small"
            onClick=${() => onSignIn(account)}
          >
            <${Icon} name="login" />Sign in
          </button><//
        >`;
      } else if (state.text === 'failing' || state.text === 'cooldown') {
        status = html`<${Badge} tone=${state.tone}>${state.text}<//>`;
      }
      return html`<${AccountItem}
        key=${account.id}
        account=${account}
        icon=${account.provider}
        detail=${`${providerLabel(account.provider)} · ${kind}`}
      >
        ${status}
      <//>`;
    })}
  </ul>`;
};

/**
 * Adds provider accounts, listing the ones added so far. A new CLI-login
 * account opens the sign-in right away, so a headless server needs no shell.
 *
 * @param {{ onChange?: () => void }} props - Rechecks the steps after an add
 * @returns {Markup} The step
 */
export const AccountsStep = ({ onChange }) => {
  const accounts = useAccounts();
  const [completed, setCompleted] = useState(/** @type {string[]} */ ([]));
  const [signingIn, setSigningIn] = useState(/** @type {any} */ (null));
  /** @type {any[]} */
  const list = accounts.data?.accounts ?? [];
  /** @param {any} account - The account just added */
  const added = account => {
    void accounts.reload();
    onChange?.();
    if (account?.authKind === 'cli_login' && canSignIn(account)) {
      setSigningIn(account);
    }
  };

  return html`<div class="stack">
    <p>
      Add an account for each provider you picked. Multiple accounts let agents
      share the load across rate limits.
    </p>
    <${ErrorNotice} error=${accounts.error} retry=${accounts.reload} />
    ${list.length > 0 ? html`<${AddedAccounts} list=${list} completed=${completed} onSignIn=${setSigningIn} />` : null}
    <${StepSection}
      title=${list.length > 0 ? 'Add another account' : 'Add an account'}
    >
      <${AccountForm} onDone=${added} />
    <//>
    <${GitAccounts} />
    <${Modal}
      open=${Boolean(signingIn)}
      title=${`Sign in to ${signingIn?.label ?? ''}`}
      onClose=${() => setSigningIn(null)}
    >
      ${signingIn ? html`<${SignIn} account=${signingIn} onDone=${() => setCompleted(ids => [...ids, signingIn.id])} onClose=${() => setSigningIn(null)} />` : null}
    <//>
    <${StepFooter}
      step="accounts"
      missing=${list.length > 0 ? null : 'Add an account first, or skip for now and add one later under Integrations → Agents.'}
      skippable=${list.length === 0}
    />
  </div>`;
};

/**
 * The projects added so far.
 *
 * @param {{ list: any[], accounts?: any[] }} props - The projects and the Git accounts their icons follow
 * @returns {Markup} The list, or nothing while there are none
 */
const ProjectList = ({ list, accounts }) =>
  list.length > 0 &&
  html`<ul class="setup-list setup-projects">
    ${list.map(
      project =>
        html`<li key=${project.id} class="row between">
          <strong
            ><${ProjectLink}
              project=${project}
              icon=${sourceIcon(project, accounts)}
          /></strong>
          <code class="small">${project.source}</code>
        </li>`
    )}
  </ul>`;

/**
 * Registers projects, listing the ones added so far.
 *
 * @param {{ onChange?: () => void }} props - Rechecks the steps after an add
 * @returns {Markup} The step
 */
export const ProjectStep = ({ onChange }) => {
  const [adding, setAdding] = useDraftValue('adding', false);
  const clear = useClearDraft();
  const git = useResource(signal => api.get('/git/accounts', { signal }), []);
  const projects = useProjects();
  /** @type {any[]} */
  const list = projects.data?.projects ?? [];
  // The first project's form stays open when one is added elsewhere.
  useEffect(() => {
    if (projects.data && !list.length) {
      setAdding(true);
    }
  }, [projects.data]);

  return html`<div class="stack">
    <${ErrorNotice} error=${projects.error} retry=${projects.reload} />
    <${ErrorNotice} error=${git.error} retry=${git.reload} />
    <${Loaded} loading=${projects.loading} skeleton=${html`<${SkeletonRow} />`}>
      <${ProjectList} list=${list} accounts=${git.data?.accounts} />
      ${
        list.length > 0 && !adding
          ? html`<div class="row">
              <button type="button" onClick=${() => setAdding(true)}>
                <${Icon} name="plus" />Add project
              </button>
            </div>`
          : html` <${StepSection}
              title=${list.length ? 'Add another project' : 'Add your first project'}
            >
              <${ProjectWithAccount}
                accounts=${git.data?.accounts ?? []}
                onCancel=${
                  list.length
                    ? () => {
                        clear();
                        setAdding(false);
                      }
                    : undefined
                }
                onDone=${() => {
                  setAdding(false);
                  void projects.reload();
                  onChange?.();
                }}
              />
            <//>`
      }
    <//>
    <${StepFooter}
      step="project"
      missing=${list.length > 0 ? null : 'Register a project first, or skip for now and add one later on the Projects page.'}
      skippable=${list.length === 0}
    />
  </div>`;
};

/**
 * How to link a chat account in the People step: with a link code, or, with
 * no chat channel set up, back to the step that adds one.
 *
 * @param {{ platforms: string[] | null }} props - The platforms with a chat
 * channel, null while unknown
 * @returns {Markup} The sentence
 */
export const LinkAdvice = ({ platforms }) =>
  platforms?.length === 0
    ? html`There is no chat channel yet, so there is no chat account to link.
        <a href=${href('/setup/messaging')}>Add a chat channel</a> first, or
        link accounts later.`
    : html`Then press <em>Link code</em> on your own card and send
        <code>/link CODE</code> in a private message to the bot, to link your
        chat account. Who can sign in links theirs from their profile.`;

/**
 * Adds the people who talk to Vespiary.
 *
 * @returns {Markup} The step
 */
export const PeopleStep = () => {
  const platforms = useChatPlatforms();

  return html`<div class="stack">
    <p>
      Your passkey made you the <strong>owner</strong>. Add anyone else who
      should talk to Vespiary, or invite them to the dashboard.
      <${LinkAdvice} platforms=${platforms} />
    </p>
    <${StepSection} title="Everyone so far">
      <${PeoplePanel} compact=${true} platforms=${platforms} />
    <//>
    <${StepFooter} step="people" nextLabel="Finish" />
  </div>`;
};
