import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { AccountForm } from '../../components/forms/account-form.mjs';
import { ProjectForm } from '../../components/forms/project-form.mjs';
import { Icon } from '../../components/icons.mjs';
import { LoginTool } from '../../components/login-tool.mjs';
import { PeoplePanel, useChatPlatforms } from '../../components/people.mjs';
import { api } from '../../lib/api.mjs';
import { AUTH_KIND_LABELS } from '../../lib/constants.mjs';
import { providerLabel } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { canSignIn } from '../../lib/login.mjs';
import { href } from '../../lib/router.mjs';
import { SignIn } from '../accounts/sign-in.mjs';
import { StepFooter, StepSection } from './steps.mjs';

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
          <span>${account.label}</span><${LoginTool} id=${account.provider} />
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
 * @param {{ onChange?: () => void }} props - Rechecks the steps after an add
 * @returns {Markup} The step
 */
export const AccountsStep = ({ onChange }) => {
  const accounts = useResource(signal => api.get('/accounts', { signal }), []);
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
      Add an account for each provider you picked. Add more than one account per
      provider to spread the load across their rate limits.
    </p>
    ${list.length > 0 ? html`<${AddedAccounts} list=${list} onSignIn=${setSigningIn} />` : null}
    <${StepSection}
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
      missing=${list.length > 0 ? null : 'Add an account first, or skip for now and add one later under Integrations → Agents.'}
      skippable=${list.length === 0}
    />
  </div>`;
};

/**
 * Registers projects, listing the ones added so far.
 *
 * @param {{ onChange?: () => void }} props - Rechecks the steps after an add
 * @returns {Markup} The step
 */
export const ProjectStep = ({ onChange }) => {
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
    <${StepSection}
      title=${list.length > 0 ? 'Add another project' : 'Add your first project'}
    >
      <${ProjectForm}
        onDone=${() => {
          void projects.reload();
          onChange?.();
        }}
      />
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
    <${StepSection} title="Everyone so far">
      <${PeoplePanel}
        compact=${true}
        platforms=${platforms}
        chatSetup="/setup/messaging"
      />
    <//>
    <${StepFooter} step="people" nextLabel="Finish" />
  </div>`;
};
