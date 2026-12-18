import { useState } from 'preact/hooks';

import { ChannelForm } from '../../components/channels/channel-form.mjs';
import { Modal } from '../../components/dialog.mjs';
import { AccountForm } from '../../components/forms/account-form.mjs';
import { CliHint, ErrorNotice, Loaded } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { canSignIn } from '../../lib/login.mjs';
import { href } from '../../lib/router.mjs';
import { SignIn } from '../accounts/sign-in.mjs';
import { AccountForm as GitAccountForm } from '../git/account-form.mjs';
import { RemoteForm } from '../projects/remote-form.mjs';
import { GROUP_TITLES } from './sections.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Agent kinds that are a model server on the node, not an account. */
const LOCAL_KINDS = new Set(['ollama', 'mlx']);

/**
 * How to connect a kind whose form is elsewhere: GitHub Actions pools are
 * added on the Runners page once the slots are installed as root, and a
 * local runtime needs only a model.
 *
 * @param {{ kind: any, onDone: () => void }} props - The kind and the close
 * handler
 * @returns {Markup} The instructions
 */
const AddedElsewhere = ({ kind, onDone }) =>
  html`<div class="stack">
    ${
      kind.group === 'ci'
        ? html`<p>
            Install the runner slots on a node as root, then add the pool with
            <strong>Add pool</strong> on the
            <a href=${href('/runners')}>Runners</a> page, where it picks a
            GitHub integration from the Git section or takes an App or token of
            its own. Its slots, jobs and logs are there too.
          </p>`
        : html`<p>
            ${kind.label} runs on each node. Set the model it serves, here or
            under
            <a href=${href('/settings/providers')}>Settings → providers</a>.
          </p>`
    }
    <${CliHint} cli=${kind.add} />
    <div class="actions">
      <button type="button" onClick=${onDone}>Done</button>
    </div>
  </div>`;

/**
 * @typedef {object} ConnectProps
 * @property {any} kind - The kind picked
 * @property {string[]} channelIds - Chat channel ids already taken
 * @property {() => void} onDone - Closes the dialog and reloads
 */

/**
 * The kind's own form, as its group's page has it; an account that signs in
 * through its CLI goes on to the sign-in.
 *
 * @param {ConnectProps} props - The kind, the channel ids and the close
 * handler
 * @returns {Markup} The form
 */
const ConnectForm = ({ kind, channelIds, onDone }) => {
  const [account, setAccount] = useState(/** @type {any} */ (null));

  if (account) {
    return html`<${SignIn}
      account=${account}
      onClose=${onDone}
      onDone=${onDone}
    />`;
  }

  if (kind.group === 'ci' || LOCAL_KINDS.has(kind.kind)) {
    return html`<${AddedElsewhere} kind=${kind} onDone=${onDone} />`;
  }

  if (kind.group === 'agent') {
    return html`<${AccountForm}
      provider=${kind.kind}
      onCancel=${onDone}
      onDone=${(/** @type {any} */ added) =>
        added?.authKind === 'cli_login' && canSignIn(added)
          ? setAccount(added)
          : onDone()}
    />`;
  }

  if (kind.group === 'git') {
    return html`<${GitAccountForm}
      hostType=${kind.kind === 'git' ? 'generic' : kind.kind}
      onDone=${onDone}
    />`;
  }

  if (kind.group === 'file') {
    return html`<${RemoteForm}
      kind=${kind.kind}
      onDone=${onDone}
      onCancel=${onDone}
    />`;
  }

  return html`<${ChannelForm}
    platform=${kind.kind}
    existingIds=${channelIds}
    onDone=${onDone}
    onCancel=${onDone}
  />`;
};

/**
 * Every kind by group, as buttons.
 *
 * @param {{ kinds: any[], onPick: (kind: any) => void }} props - The kinds
 * and what picking one does
 * @returns {Markup} The picker
 */
const KindList = ({ kinds, onPick }) =>
  html`<div class="stack">
    ${Object.entries(GROUP_TITLES).map(
      ([group, title]) =>
        html`<section class="stack" aria-label=${title}>
          <h3>${title}</h3>
          <div class="row">
            ${kinds
              .filter(kind => kind.group === group)
              .map(
                kind =>
                  html`<button type="button" onClick=${() => onPick(kind)}>
                    ${kind.label}
                  </button>`
              )}
          </div>
        </section>`
    )}
    <${CliHint} cli="vespiary integrations kinds" />
  </div>`;

/**
 * @typedef {object} AddProps
 * @property {boolean} open - Whether the dialog is open
 * @property {string[]} channelIds - Chat channel ids already taken
 * @property {() => void} onClose - Closes it, reloading what it changed
 */

/**
 * "Add integration": a picker of every kind, then that kind's own form.
 *
 * @param {AddProps} props - Whether it is open, the channel ids and the
 * close handler
 * @returns {Markup} The dialog
 */
export const AddIntegration = ({ open, channelIds, onClose }) => {
  const kinds = useResource(
    signal => api.get('/integrations/kinds', { signal }),
    []
  );
  const [kind, setKind] = useState(/** @type {any} */ (null));
  /** Closes the dialog and starts over at the picker. */
  const close = () => {
    setKind(null);
    onClose();
  };

  return html`<${Modal}
    open=${open}
    title=${kind ? `Connect ${kind.label}` : 'Add an integration'}
    onClose=${close}
    wide=${true}
  >
    <${ErrorNotice} error=${kinds.error} retry=${kinds.reload} />
    <${Loaded} loading=${kinds.loading} empty=${false} fallback=${null}>
      ${
        kind
          ? html`<${ConnectForm}
              kind=${kind}
              channelIds=${channelIds}
              onDone=${close}
            />`
          : html`<${KindList}
              kinds=${kinds.data?.kinds ?? []}
              onPick=${setKind}
            />`
      }
    <//>
  <//>`;
};
