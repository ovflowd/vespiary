import { useRef, useState } from 'preact/hooks';

import { CopyValue } from '../../components/buttons.mjs';
import { ChannelForm } from '../../components/channels/channel-form.mjs';
import { Modal } from '../../components/dialog.mjs';
import { ProviderAccounts } from '../../components/forms/account-cards.mjs';
import { IntegrationCard } from '../../components/integration-card.mjs';
import { Skeleton } from '../../components/skeleton.mjs';
import { ErrorNotice, Loaded } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { connectedStatus, kindInfo } from '../../lib/integration-kinds.mjs';
import { canSignIn } from '../../lib/login.mjs';
import { href } from '../../lib/router.mjs';
import { settingsPath } from '../../lib/settings-search.mjs';
import { SignIn } from '../accounts/sign-in.mjs';
import { AccountForm as GitAccountForm } from '../git/account-form.mjs';
import { RemoteForm } from '../projects/remote-form.mjs';
import { useIntegrations } from './overview.mjs';
import { GROUP_TITLES } from './sections.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Agent kinds that are a model server on the node, not an account. */
const LOCAL_KINDS = new Set(['ollama', 'mlx']);

/**
 * How to connect a kind whose form is elsewhere: GitHub Actions pools are
 * added in the Runners section once the slots are installed as root, and a
 * local runtime needs only a model. The link to the section closes the
 * dialog, which would otherwise stay open over it on the same page.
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
            Install the runner slots on a node as root, then use
            <strong>Add pool</strong> in the
            <a href=${href('/integrations/runners')} onClick=${onDone}
              >Runners</a
            >
            section. A pool uses a GitHub integration from the Git section or
            its own App or token. The pool's slots, jobs and logs are in the
            Runners section too.
          </p>`
        : html`<p>
            ${kind.label} runs on each node. Set the model it serves with the
            command below or in
            <a href=${href(settingsPath('providers', kind.kind))}
              >Settings → providers</a
            >.
          </p>`
    }
    <${CopyValue} value=${kind.add} />
    <div class="actions">
      <button type="button" onClick=${onDone}>Done</button>
    </div>
  </div>`;

/**
 * @typedef {object} ConnectProps
 * @property {any} kind - The kind picked
 * @property {string[]} channelIds - Chat channel ids already taken
 * @property {() => void} onDone - Closes the dialog once something was added
 * @property {() => void} onCancel - Closes it with nothing added
 * @property {() => void} onAdded - Notes an addition the dialog stays open
 * after, so closing it later still reloads
 */

/**
 * The kind's own form, as its group's page has it. An agent lists the
 * provider's accounts first, with the form behind "Add another account"; an
 * account that signs in through its CLI goes on to the sign-in.
 *
 * @param {ConnectProps} props - The kind, the channel ids and the close
 * handlers
 * @returns {Markup} The form
 */
const ConnectForm = ({ kind, channelIds, onDone, onCancel, onAdded }) => {
  const [account, setAccount] = useState(/** @type {any} */ (null));

  if (account) {
    return html`<${SignIn}
      account=${account}
      onClose=${onDone}
      onDone=${onDone}
    />`;
  }

  if (kind.group === 'ci' || LOCAL_KINDS.has(kind.kind)) {
    return html`<${AddedElsewhere} kind=${kind} onDone=${onCancel} />`;
  }

  if (kind.group === 'agent') {
    return html`<${ProviderAccounts}
      provider=${kind.kind}
      onSignIn=${setAccount}
      onCancel=${onCancel}
      onDone=${(/** @type {any} */ added) => {
        if (added?.authKind === 'cli_login' && canSignIn(added)) {
          onAdded();
          setAccount(added);
        } else {
          onDone();
        }
      }}
    />`;
  }

  if (kind.group === 'git') {
    return html`<${GitAccountForm}
      hostType=${kind.kind === 'git' ? 'generic' : kind.kind}
      onDone=${onDone}
      onCancel=${onCancel}
    />`;
  }

  if (kind.group === 'file') {
    return html`<${RemoteForm}
      kind=${kind.kind}
      onDone=${onDone}
      onCancel=${onCancel}
    />`;
  }

  return html`<${ChannelForm}
    platform=${kind.kind}
    existingIds=${channelIds}
    onDone=${onDone}
    onCancel=${onCancel}
  />`;
};

/**
 * How many integrations there are of each kind.
 *
 * @param {any[]} items - The integrations
 * @returns {Map<string, number>} Counts by `<group>:<kind>`
 */
export const countByKind = items => {
  /** @type {Map<string, number>} */
  const counts = new Map();

  for (const item of items) {
    const key = `${item.group}:${item.kind}`;

    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return counts;
};

/**
 * @typedef {object} KindListProps
 * @property {any[]} kinds - The kinds the server offers
 * @property {Map<string, number> | null} counts - Integrations by
 * `<group>:<kind>`, or null when the list did not load
 * @property {string | null} group - Only this group's kinds, or null for
 * every group
 * @property {(kind: any) => void} onPick - What picking one does
 */

/**
 * Every kind by group, or one group's, as cards to pick, each saying whether
 * one is connected already.
 *
 * @param {KindListProps} props - The kinds, the counts, the group and the
 * pick handler
 * @returns {Markup} The picker
 */
const KindList = ({ kinds, counts, group: only, onPick }) =>
  html`<div class="stack">
    ${Object.entries(GROUP_TITLES)
      .filter(([group]) => !only || group === only)
      .map(
        ([group, title]) =>
          html`<section class="stack" aria-label=${title}>
            <h3>${title}</h3>
            <div class="integration-grid picker">
              ${kinds
                .filter(kind => kind.group === group)
                .map(kind => {
                  const info = kindInfo(kind.kind, kind.group);
                  const count = counts?.get(`${group}:${kind.kind}`) ?? 0;

                  return html`<${IntegrationCard}
                    kind=${kind.kind}
                    group=${kind.group}
                    name=${kind.label}
                    description=${info.description}
                    tags=${[info.tag]}
                    status=${counts ? connectedStatus(count) : null}
                    onPick=${() => onPick(kind)}
                  />`;
                })}
            </div>
          </section>`
      )}
  </div>`;

/**
 * @typedef {object} AddBodyProps
 * @property {any} kind - The kind picked, or null to pick one
 * @property {string | null} group - Only this group's kinds, or null
 * @property {(kind: any) => void} onPick - Picks a kind
 * @property {() => void} onDone - Closes the dialog once something was added
 * @property {() => void} onCancel - Closes it with nothing added
 * @property {() => void} onAdded - Notes an addition it stays open after
 */

/**
 * The open dialog: the kinds to pick from, then the one picked's form. It
 * mounts only while the dialog is open, so the kinds and the integrations
 * there are load then and not with the page.
 *
 * @param {AddBodyProps} props - The kind picked, the pick and close handlers
 * @returns {Markup} The picker or the form
 */
const AddBody = ({ kind, group, onPick, onDone, onCancel, onAdded }) => {
  const kinds = useResource(
    signal => api.get('/integrations/kinds', { signal }),
    []
  );
  const list = useIntegrations(null);
  /** @type {any[] | undefined} */
  const items = list.data?.integrations;
  const channelIds = (items ?? [])
    .filter(item => item.group === 'chat')
    .map(item => item.ref);

  return html`<${ErrorNotice} error=${kinds.error} retry=${kinds.reload} />
    <${ErrorNotice} error=${list.error} retry=${list.reload} />
    <${Loaded}
      loading=${kinds.loading || list.loading}
      skeleton=${html`<${Skeleton} grid="integration-grid picker" />`}
      empty=${false}
      fallback=${null}
    >
      ${
        kind
          ? html`<${ConnectForm}
              kind=${kind}
              channelIds=${channelIds}
              onDone=${onDone}
              onCancel=${onCancel}
              onAdded=${onAdded}
            />`
          : html`<${KindList}
              kinds=${kinds.data?.kinds ?? []}
              counts=${items ? countByKind(items) : null}
              group=${group}
              onPick=${onPick}
            />`
      }
    <//>`;
};

/**
 * @typedef {object} AddProps
 * @property {boolean} open - Whether the dialog is open
 * @property {string | null} [group] - Only this group's kinds, as an empty
 * group's Connect opens it
 * @property {(changed: boolean) => void} onClose - Closes it, saying
 * whether anything was added
 */

/**
 * "Add integration": a picker of every kind, or one group's, then that kind's
 * own form.
 *
 * @param {AddProps} props - Whether it is open, its group and the close
 * handler
 * @returns {Markup} The dialog
 */
export const AddIntegration = ({ open, group = null, onClose }) => {
  const [kind, setKind] = useState(/** @type {any} */ (null));
  const added = useRef(false);
  /** Closes the dialog and starts over at the picker. */
  const close = () => {
    const changed = added.current;
    added.current = false;
    setKind(null);
    onClose(changed);
  };
  /** Closes the dialog after an addition. */
  const done = () => {
    added.current = true;
    close();
  };
  /** Notes an addition the dialog stays open after. */
  const markAdded = () => {
    added.current = true;
  };

  return html`<${Modal}
    open=${open}
    title=${kind ? `Connect ${kind.label}` : 'Add an integration'}
    onClose=${close}
    wide=${true}
  >
    <${AddBody}
      kind=${kind}
      group=${group}
      onPick=${setKind}
      onDone=${done}
      onCancel=${close}
      onAdded=${markAdded}
    />
  <//>`;
};
