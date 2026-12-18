import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { AccountForm } from '../../components/forms/account-form.mjs';
import { ProjectForm } from '../../components/forms/project-form.mjs';
import { Icon } from '../../components/icons.mjs';
import { Notice } from '../../components/notice.mjs';
import { PeoplePanel, useChatPlatforms } from '../../components/people.mjs';
import { Card } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { AUTH_KIND_LABELS } from '../../lib/constants.mjs';
import { providerLabel } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { canSignIn } from '../../lib/login.mjs';
import { href } from '../../lib/router.mjs';
import { SignIn } from '../accounts/sign-in.mjs';
import { StepFooter } from './steps.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The accounts added so far, with "Sign in" on the ones the node can sign in.
 *
 * @param {{ list: any[], onSignIn: (account: any) => void }} props - The
 * accounts and the sign-in opener
 * @returns {Markup} The list
 */
const AddedAccounts = ({ list, onSignIn }) =>
  html`<ul class="bar-list">
    ${list.map(
      account =>
        html`<li class="row between">
          <span>${account.label}</span>
          <span class="row">
            <span class="muted small"
              >${providerLabel(account.provider)} ·
              ${AUTH_KIND_LABELS[account.authKind]}</span
            >
            ${
              canSignIn(account)
                ? html`<button
                    type="button"
                    class="small"
                    onClick=${() => onSignIn(account)}
                  >
                    <${Icon} name="login" />Sign in
                  </button>`
                : null
            }
          </span>
        </li>`
    )}
  </ul>`;

/**
 * Adds provider accounts, listing the ones added so far. A new CLI-login
 * account opens the sign-in right away, so a headless server needs no shell.
 *
 * @returns {Markup} The step
 */
export const AccountsStep = () => {
  const accounts = useResource(signal => api.get('/accounts', { signal }), []);
  const [signingIn, setSigningIn] = useState(/** @type {any} */ (null));
  /** @type {any[]} */
  const list = accounts.data?.accounts ?? [];
  /** @param {any} account - The account just added */
  const added = account => {
    void accounts.reload();
    if (account?.authKind === 'cli_login' && canSignIn(account)) {
      setSigningIn(account);
    }
  };

  return html`<div class="stack">
    <p>
      Add an account for each provider you picked. Add more than one account per
      provider to spread the load across their rate limits.
    </p>
    ${list.length > 0 ? html`<${AddedAccounts} list=${list} onSignIn=${setSigningIn} />` : null}
    <${Card}
      title=${list.length > 0 ? 'Add another account' : 'Add an account'}
    >
      <${AccountForm} onDone=${added} />
    <//>
    <${Modal}
      open=${Boolean(signingIn)}
      title=${`Sign ${signingIn?.label ?? ''} in`}
      onClose=${() => setSigningIn(null)}
    >
      ${signingIn ? html`<${SignIn} account=${signingIn} onClose=${() => setSigningIn(null)} />` : null}
    <//>
    <${StepFooter}
      step="accounts"
      canContinue=${list.length > 0}
      skippable=${true}
    />
  </div>`;
};

/**
 * Registers projects, listing the ones added so far.
 *
 * @returns {Markup} The step
 */
export const ProjectStep = () => {
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  /** @type {any[]} */
  const list = projects.data?.projects ?? [];

  return html`<div class="stack">
    <p>
      A project is a git repository (cloned on each node) or a folder on the
      node. Every job runs in its own worktree of it, on its own branch.
    </p>
    ${
      list.length > 0
        ? html`<ul class="bar-list">
            ${list.map(project => html`<li class="row between"><strong>${project.name}</strong><code class="small">${project.source}</code></li>`)}
          </ul>`
        : null
    }
    <${Card}
      title=${list.length > 0 ? 'Add another project' : 'Add your first project'}
    >
      <${ProjectForm} onDone=${() => void projects.reload()} />
    <//>
    <${StepFooter}
      step="project"
      canContinue=${list.length > 0}
      skippable=${true}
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
    : html`Then press <em>Link code</em> and send <code>/link CODE</code> from
        the chat app to prove the chat account is yours.`;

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
    <${PeoplePanel}
      compact=${true}
      platforms=${platforms}
      chatSetup="/setup/messaging"
    />
    <${StepFooter} step="people" nextLabel="Finish" />
  </div>`;
};

/**
 * Where to go once setup is done.
 *
 * @returns {Markup} The step
 */
export const DoneStep = () =>
  html`<div class="stack">
    <${Notice} tone="ok" title="Vespiary is ready">
      <p>
        The orchestrator picks up messages from chat and from the Requests page.
        Queue work yourself from the Queue page.
      </p>
    <//>
    <ul class="nav">
      <li><a href=${href('/')}>Overview</a></li>
      <li><a href=${href('/queue')}>Queue a job</a></li>
      <li>
        <a href=${href('/people')}
          >Add a passkey on another device, or invite someone</a
        >
      </li>
      <li><a href=${href('/settings')}>Change settings</a></li>
    </ul>
    <p class="muted small">
      You can also script all of this:
      <code>vespiary init --non-interactive …</code> does the same setup in one
      command, and every page has a matching <code>vespiary</code> subcommand.
    </p>
  </div>`;
