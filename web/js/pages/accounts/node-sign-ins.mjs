import { useEffect, useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { InlineCode } from '../../components/markdown.mjs';
import { RowActions } from '../../components/row-actions.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { canRun } from '../../lib/provider-hosts.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { unreachable } from '../nodes/reach.mjs';
import { SignIn } from './sign-in/dialog.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** How often the nodes reload: a satellite reports this often. */
const REFRESH_MS = 15_000;

/**
 * An account's login on another node.
 *
 * @typedef {object} NodeLogin
 * @property {any} node - The node (a /cluster/status entry)
 * @property {boolean} blocked - Whether it cannot be signed in on from here
 * @property {boolean} [signedIn] - Whether it is signed in there, left out
 * when the node does not say
 * @property {string | null} text - Its state, or why it is blocked
 */

/**
 * What a node says of its login for an account. Nobody checked the report's
 * shape, and it only has the accounts that were signed in from here.
 *
 * @param {any} node - The node
 * @param {string} id - The account
 * @returns {Pick<NodeLogin, 'signedIn' | 'text'>} Its state in words, null for
 * a node that reports no logins
 */
const reported = (node, id) => {
  const logins = node.stats?.logins;

  if (!Array.isArray(logins)) {
    return { text: null };
  }

  const login = logins.find(entry => entry?.id === id);
  const signedIn = login?.signedIn === true;

  if (login?.problem && typeof login.problem === 'string') {
    const problem = `${node.name} says: ${login.problem}`;

    // Without a login, the node may only have failed to look at it.
    return { signedIn, text: signedIn ? `Signed in. ${problem}` : problem };
  }

  if (signedIn) {
    return { signedIn, text: 'Signed in' };
  }

  return {
    signedIn,
    text: login ? 'Not signed in' : 'Not signed in from here',
  };
};

/**
 * What an account's page says of its login on every other node that runs jobs
 * of its provider.
 *
 * @param {any} cluster - GET /cluster/status, or nothing before it is loaded
 * @param {any} account - The account
 * @param {string[]} [done] - The nodes a sign-in just worked on, which may not
 * have reported it yet
 * @returns {NodeLogin[]} The logins, in the nodes' order
 */
export const nodeLogins = (cluster, account, done = []) => {
  /** @type {any[]} */
  const nodes = cluster?.nodes ?? [];

  return nodes
    .filter(
      node => node.id !== cluster.nodeId && canRun(node, account.provider)
    )
    .map(node => {
      const reason = unreachable(
        node,
        cluster.nodeId,
        'account.login',
        'sign-ins'
      );

      if (reason) {
        return { node, blocked: true, text: reason };
      }

      const state = done.includes(node.id)
        ? { signedIn: true, text: 'Signed in' }
        : reported(node, account.id);

      return { node, blocked: false, ...state };
    });
};

/**
 * One node: its name, what is known of the login there, and its sign-in.
 *
 * @param {{ login: NodeLogin, onSignIn: () => void }} props - The login, and
 * what opens its sign-in
 * @returns {Markup} The list item
 */
const NodeItem = ({ login: { node, blocked, signedIn, text }, onSignIn }) => {
  const label = signedIn ? 'Sign in again' : 'Sign in';

  return html`<li class="row between">
    <span class="name-and-line">
      <strong>${node.name}</strong>
      ${text ? html`<span class="muted small"><${InlineCode} text=${text} /></span>` : null}
    </span>
    ${
      blocked
        ? null
        : html`<${RowActions}>
            <button
              type="button"
              class="small"
              aria-label=${`${label} on ${node.name}`}
              onClick=${onSignIn}
            >
              <${Icon} name="login" />${label}
            </button>
          <//>`
    }
  </li>`;
};

/**
 * An account's logins on the other nodes that run its provider, each with a
 * sign-in that runs there.
 *
 * @param {{ account: any }} props - An entry of GET /accounts
 * @returns {Markup} The card, or nothing without such a node, and the dialog
 */
export const NodeSignIns = ({ account }) => {
  const cluster = useResource(
    signal => api.get('/cluster/status', { signal }),
    [],
    { events: ['node.*'], intervalMs: REFRESH_MS }
  );
  const [signing, setSigning] = useState(/** @type {any} */ (null));
  const [done, setDone] = useState(/** @type {string[]} */ ([]));
  const logins = nodeLogins(cluster.data, account, done);
  // Once a node reports the login itself, only its report counts.
  useEffect(() => {
    const said = new Set(
      nodeLogins(cluster.data, account)
        .filter(login => login.signedIn)
        .map(login => login.node.id)
    );
    setDone(ids => ids.filter(id => !said.has(id)));
  }, [cluster.data]);

  return html`<${ErrorNotice} error=${cluster.error} retry=${cluster.reload} />
    ${
      logins.length > 0
        ? html`<${Card} title="Other nodes">
            <p class="muted">
              Each node needs a login of its own for this account.
            </p>
            <ul class="setup-list" aria-label="Other nodes">
              ${logins.map(
                login =>
                  html`<${NodeItem}
                    key=${login.node.id}
                    login=${login}
                    onSignIn=${() => setSigning(login.node)}
                  />`
              )}
            </ul>
          <//>`
        : null
    }
    <${Modal}
      open=${Boolean(signing)}
      title=${`Sign ${account.label} in on ${signing?.name ?? ''}`}
      onClose=${() => setSigning(null)}
      focusTitle=${true}
    >
      ${signing ? html`<${SignIn} account=${account} node=${signing} onClose=${() => setSigning(null)} onDone=${() => setDone(ids => [...ids, signing.id])} />` : null}
    <//>`;
};
