import { useState } from 'preact/hooks';

import { accountState } from '../../components/account-status.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { AccountForm } from '../../components/forms/account-form.mjs';
import { Icon } from '../../components/icons.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { providerLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { canRun } from '../../lib/provider-hosts.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { nodeLogins } from './node-sign-ins.mjs';
import { SignIn } from './sign-in/dialog.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Holds back a sign-in until the account's terms were reviewed.
 *
 * @param {{ account: any, review: () => Promise<boolean>, onAccepted: () => void, onClose: () => void }} props
 * The account, what shows its terms, and the accepted and close handlers
 * @returns {Markup} The notice and its buttons
 */
const ReviewFirst = ({ account, review, onAccepted, onClose }) => {
  const [error, setError] = useState(/** @type {Error | null} */ (null));
  /** Shows the terms, and goes on once they are accepted. */
  const accept = async () => {
    setError(null);
    try {
      const accepted = await review();
      if (accepted) {
        onAccepted();
      }
    } catch (caught) {
      setError(/** @type {Error} */ (caught));
    }
  };

  return html`<div class="stack">
    <p>Review the provider’s terms for ${account.label} first.</p>
    <${ErrorNotice} error=${error} />
    <${FormActions}>
      <button type="button" onClick=${onClose}>Close</button>
      <button type="button" class="primary" onClick=${accept}>
        Review terms
      </button>
    <//>
  </div>`;
};

/**
 * The sign-in on the lead node that comes before the other one.
 *
 * @param {{ account: any, lead: string, onClose: () => void, onDone: () => void }} props
 * The account, the lead node's name, and the close and done handlers
 * @returns {Markup} Why, and the sign-in
 */
const HereFirst = ({ account, lead, onClose, onDone }) => {
  const provider = providerLabel(account.provider);

  return html`<div class="stack">
    <p>
      First sign the account “${account.label}” in on ${lead}, which runs
      ${' '}${provider} jobs too.
    </p>
    <p class="muted small">
      If you stop here, ${lead} can hold its ${provider} jobs until the account
      is signed in or removed.
    </p>
    <${SignIn}
      key=${`lead-${account.id}`}
      account=${account}
      onClose=${onClose}
      onDone=${onDone}
    />
  </div>`;
};

/**
 * @param {any} list - GET /providers, once loaded
 * @param {string} id - The provider
 * @returns {boolean} Whether this node's jobs need the login too: unknown
 * counts as needed, as the careful order harms nothing
 */
const neededHere = (list, id) =>
  list?.providers?.find((/** @type {any} */ item) => item.id === id)?.login
    ?.needed !== false;

/**
 * Signs one account in on the node. Its terms come first, and where the lead
 * node runs the provider too and the account has no login there, that one:
 * the lead node's jobs would wait for it.
 *
 * @param {{ account: any, node: any, lead: string, review?: () => Promise<boolean>, onClose: () => void, onSigned: () => void }} props
 * The account, the node, the lead node's name, outstanding terms, and the
 * close and signed-in handlers
 * @returns {Markup} The next step
 */
const ForAccount = ({ account, node, lead, review, onClose, onSigned }) => {
  // As the account was picked: the sign-in on the lead node changes it.
  const [unsigned] = useState(() => accountState(account).action === 'login');
  const [reviewed, setReviewed] = useState(false);
  const [here, setHere] = useState(false);
  const status = useResource(
    signal =>
      unsigned ? api.get('/providers', { signal }) : Promise.resolve(null),
    [account.id]
  );

  if (review && !reviewed) {
    return html`<${ReviewFirst}
      ...${{ account, review, onClose }}
      onAccepted=${() => setReviewed(true)}
    />`;
  }

  if (unsigned && !here) {
    if (status.loading && !status.data) {
      return html`<${SkeletonCard} shape="form" />`;
    }

    if (neededHere(status.data, account.provider)) {
      return html`<${HereFirst}
        ...${{ account, lead, onClose }}
        onDone=${() => setHere(true)}
      />`;
    }
  }

  return html`<div class="stack">
    <p class="muted small">
      ${here ? `The account is signed in on ${lead}. Now sign it in on ${node.name}. ` : ''}Jobs
      of ${providerLabel(account.provider)} on ${node.name} then use the account
      ${' '}“${account.label}”.
    </p>
    <${SignIn}
      key=${`node-${account.id}`}
      account=${account}
      node=${node}
      onClose=${onClose}
      onDone=${onSigned}
    />
  </div>`;
};

/**
 * @param {{ accounts: any[], node: any, cluster: any, onPick: (account: any) => void }} props
 * The provider's accounts, the node, the cluster and what takes the choice
 * @returns {Markup} The accounts to choose from, with their state on the node
 */
const PickAccount = ({ accounts, node, cluster, onPick }) =>
  html`<div class="stack">
    <p>Which account should ${node.name} use?</p>
    <ul class="setup-list" aria-label="Accounts">
      ${accounts.map(account => {
        const state = nodeLogins(cluster, account).find(
          login => login.node.id === node.id
        );

        return html`<li key=${account.id} class="row between">
          <span class="name-and-line">
            <strong>${account.label}</strong>
            ${state?.text ? html`<span class="muted small">${state.text}</span>` : null}
          </span>
          <button
            type="button"
            class="small"
            aria-label=${`Use ${account.label}`}
            onClick=${() => onPick(account)}
          >
            <${Icon} name="login" />Use
          </button>
        </li>`;
      })}
    </ul>
  </div>`;

/**
 * Why a new account is needed, and in which order it is signed in.
 *
 * @param {{ needed: boolean, provider: string, lead: string, node: any }} props
 * Whether the lead node needs this login too
 * @returns {Markup} The explanation
 */
const WhyAccount = ({ needed, provider, lead, node }) =>
  needed
    ? html`<p>
        ${node.name} needs an account for this. ${lead} also runs
        ${' '}${providerLabel(provider)} jobs, and uses an account instead of
        its own login once there is one. So sign the new account in on ${lead}
        ${' '}first, then on ${node.name}.
      </p>`
    : html`<p>
        ${node.name} needs an account for this. Add it, then sign it in on
        ${' '}${node.name}. The login stays on ${node.name}.
      </p>`;

/**
 * The members share the account store, not the logins: an account added here
 * replaces their CLI's own login too.
 *
 * @param {{ cluster: any, provider: string }} props - GET /cluster/status and
 * the provider
 * @returns {Markup} The warning, or nothing without a member that runs it
 */
const MembersToo = ({ cluster, provider }) => {
  const names = cluster.nodes
    .filter(
      (/** @type {any} */ node) =>
        node.id !== cluster.nodeId &&
        node.role !== 'satellite' &&
        canRun(node, provider)
    )
    .map((/** @type {any} */ node) => node.name);

  return names.length > 0
    ? html`<p>
        ${names.join(', ')} ${names.length > 1 ? 'share' : 'shares'} the
        accounts. Sign the new one in there too, from that node’s own dashboard,
        or its ${providerLabel(provider)} jobs can wait.
      </p>`
    : null;
};

/**
 * Says why an account is needed, then adds it.
 *
 * @param {{ provider: string, node: any, lead: string, cluster: any, onClose: () => void, onAdded: (account: any) => void }} props
 * The provider, the node, the lead node's name, GET /cluster/status, and the
 * close and added handlers
 * @returns {Markup} The explanation and the form
 */
const NewAccount = ({ provider, node, lead, cluster, onClose, onAdded }) => {
  const status = useResource(
    signal => api.get('/providers', { signal }),
    [provider]
  );

  if (status.loading && !status.data) {
    return html`<${SkeletonCard} shape="form" />`;
  }

  const needed = neededHere(status.data, provider);

  return html`<div class="stack">
    <${ErrorNotice} error=${status.error} retry=${status.reload} />
    <${WhyAccount} ...${{ needed, provider, lead, node }} />
    <${MembersToo} ...${{ cluster, provider }} />
    <${AccountForm}
      provider=${provider}
      authKind="cli_login"
      onCancel=${onClose}
      onDone=${onAdded}
    />
  </div>`;
};

/**
 * Signs an agent in on another node from here: with the provider's account,
 * one of several, or a new one.
 *
 * @param {{ node: any, provider: string, cluster: any, accounts: any[], reviews?: Map<string, (() => Promise<boolean>) | undefined>, onClose: () => void, onSigned: () => void, onAdded: () => void }} props
 * The node, the provider, GET /cluster/status, every account, outstanding
 * terms, and the close, signed-in and account-added handlers
 * @returns {Markup} The dialog body
 */
export const NodeAgentSignIn = props => {
  const { node, provider, cluster, accounts, onClose } = props;
  // As they were when the dialog opened: adding one must not skip a step.
  const [own] = useState(() =>
    accounts.filter(
      account =>
        account.provider === provider &&
        account.authKind === 'cli_login' &&
        account.enabled
    )
  );
  const [picked, setPicked] = useState(own.length === 1 ? own[0] : null);
  const found = cluster.nodes.find(
    (/** @type {any} */ item) => item.id === cluster.nodeId
  );
  const lead = found?.name ?? 'this node';

  if (picked) {
    return html`<${ForAccount}
      ...${{ node, lead, onClose }}
      account=${picked}
      review=${props.reviews?.get(picked.id)}
      onSigned=${props.onSigned}
    />`;
  }

  if (own.length > 1) {
    return html`<${PickAccount}
      ...${{ node, cluster }}
      accounts=${own}
      onPick=${setPicked}
    />`;
  }

  return html`<${NewAccount}
    ...${{ provider, node, lead, cluster, onClose }}
    onAdded=${(/** @type {any} */ account) => {
      props.onAdded();
      setPicked(account);
    }}
  />`;
};
