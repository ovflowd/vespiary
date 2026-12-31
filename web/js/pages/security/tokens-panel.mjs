import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { SecretOnce } from '../../components/buttons/secret-once.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import {
  confirmAction,
  DialogActions,
  Modal,
} from '../../components/dialog.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { Fieldset } from '../../components/fields/fieldset.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { Icon } from '../../components/icons.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { Snippet } from '../../components/snippet.mjs';
import { TokenLabel } from '../../components/token-label.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ACTIONS_COLUMN, DataTable } from '../../components/ui/data-table.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { TOKEN_PERMISSIONS } from '../../lib/constants.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin, may } from '../../lib/rights.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import {
  createWithDraft,
  draftFields,
  useDraftForm,
} from '../../lib/use-draft-form.mjs';
import { useRecords } from '../../lib/use-pagination.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { scopeId, useNames } from './names.mjs';

/** @import { Right } from '../../types.d.ts' */

/** @import { Resource, Markup } from '../../types.d.ts' */
/**
 * @typedef {{
 * id: string;
 * label: string;
 * role: string;
 * scope: string | null;
 * createdAt: number;
 * lastUsedAt: number | null;
 * expiresAt: number | null;
 * revoked: boolean;
 * job?: {id: string; title: string; state: string};
 * createdBy?: string | null
 * }} ApiToken
 */

const SECONDS_PER_DAY = 86400;

/** How long a new token may live, in days. */
const LIFETIMES = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: 'A year' },
  { value: 'never', label: 'Never' },
];

/** What each permission lets a program do, in the order the form shows. */
const PERMISSION_TEXT = /** @type {Record<string, string>} */ ({
  ask: 'talk to the orchestrator',
  request: 'ask for work',
  queue: 'run the queue',
  approve: 'decide approvals',
  steer: 'answer jobs',
  operate: 'run machines and queues',
  manage: 'manage projects and people',
  own: 'choose admins and delete projects',
  owner: 'everything an owner can do',
});

const NOBODY_HINT =
  'It no longer works. Make a new one for what uses it, and revoke this one.';

/**
 * Whether a token has a role that somebody chose for it, as all did before
 * they acted as their person. Vespiary makes the scoped ones and those of
 * machines itself.
 *
 * @param {any} token - The token
 * @returns {boolean} True for an old one
 */
const isOld = ({ permissions, retired, role, scope }) =>
  retired || (!permissions && !scope && role !== 'node');

/**
 * What a token lets a program do.
 *
 * @param {any} token - The token
 * @returns {string} In words
 */
export const allowsText = token => {
  const { permissions, role, scope } = token;

  if (permissions) {
    const texts = Object.keys(PERMISSION_TEXT).flatMap(name =>
      permissions.includes(name) ? [PERMISSION_TEXT[name]] : []
    );

    return sentenceCase(texts.join(', ') || 'only reads');
  }

  if (scope?.startsWith('oauth:')) {
    return `MCP client, ${role}`;
  }

  return isOld(token) ? `Old token, ${role}` : sentenceCase(role);
};

/**
 * Whose a token is. Vespiary makes some itself, for jobs and machines; an old
 * one without a person is nobody's. One with a list was somebody's, who is
 * gone.
 *
 * @param {{ token: any }} props - The token
 * @returns {Markup} The person, Vespiary, or a warning
 */
const Holder = ({ token }) => {
  const { permissions, person, revoked } = token;

  if (person) {
    return html`<${UserLink} personId=${person.id} name=${person.name} />`;
  }

  if (isOld(token) && !revoked) {
    return html`<${Badge} tone="warn" detail=${NOBODY_HINT}>Nobody<//>`;
  }

  if (permissions) {
    return html`<span class="muted">Removed person</span>`;
  }

  return html`<span class="muted"
    >${isOld(token) ? 'Nobody' : 'Vespiary'}</span
  >`;
};

/** @param {{expiresAt?:number|null}} token - Listed token
 * @returns {boolean} Whether it stopped working by itself */
const expired = ({ expiresAt }) =>
  typeof expiresAt === 'number' && expiresAt <= Date.now();

/**
 * One token row, with a revoke button unless it no longer works.
 *
 * @param {{ token: any, names: Map<string,string>, own?: boolean, onRevoke: (token: any) => Promise<void> }} props - The
 * token, whether the list is one person's, and the revoke action
 * @returns {Markup} The table row
 */
export const TokenRow = ({ token, names, own, onRevoke }) => {
  const id = token.job ? null : scopeId(token.scope);
  const job = id ? { id, title: names.get(id) ?? 'Job' } : token.job;
  return html`<tr>
    <th data-label="Label" scope="row">
      <${TokenLabel} token=${{ ...token, job }} />
    </th>
    ${
      own
        ? null
        : html`<td class="small" data-label="Whose">
            <${Holder} token=${token} />
          </td>`
    }
    <td class="small" data-label="Allows">${allowsText(token)}</td>
    <td class="muted small" data-label="Created">
      <${Time} at=${token.createdAt} />
    </td>
    <td class="muted small" data-label="Last used">
      <${Time} at=${token.lastUsedAt} />
    </td>
    <td class="muted small" data-label="Ends">
      ${token.expiresAt ? html`<${Time} at=${token.expiresAt} />` : 'never'}
    </td>
    <${ActionsCell} label="Actions">
      ${token.revoked || expired(token) ? html`<${Badge}>${token.revoked ? 'Revoked' : 'Expired'}<//>` : html`<${ActionButton} class="small icon danger" label=${`Revoke ${job?.title ?? token.label}`} onClick=${() => onRevoke(token)}><${Icon} name="trash" /><//>`}
    <//>
  </tr>`;
};

/**
 * The CLI takes plain HTTP from 127.0.0.1 and not from the name `localhost`,
 * which can resolve elsewhere.
 *
 * @param {string} origin - Where the dashboard is open
 * @returns {string} The address a command on this machine uses
 */
export const cliAddress = origin => {
  const url = new URL(origin);
  if (url.hostname !== 'localhost') {
    return origin;
  }
  url.hostname = '127.0.0.1';
  return url.origin;
};

/**
 * A just created token, with how to use it.
 *
 * @param {{ token: string }} props - The token value
 * @returns {Markup} The token and usage
 */
const CreatedToken = ({ token }) =>
  html`<${SecretOnce} value=${token} />
    <p class="small">
      Programs send it as <code>Authorization: Bearer …</code>. For the CLI on
      another machine, save it there in <code>~/.config/vespiary-token</code>,
      then:
    </p>
    <${Snippet}
      text=${`export VESPIARY_URL=${cliAddress(window.location.origin)}\nexport VESPIARY_TOKEN="$(cat ~/.config/vespiary-token)"\nvespiary status`}
      label="Copy commands"
      compact
      caption="How the CLI uses the token"
    />
    <${FormActions}>
      <button type="submit" class="primary">Done</button>
    <//>`;

/** @typedef {{ label: string, permissions: string[], days: string }} TokenDraft */

/**
 * What a new token reads. Without everything an owner can do, it does not
 * open what only owners do.
 *
 * @param {string[]} permissions - The permissions ticked
 * @returns {string} The sentence
 */
const readsText = permissions => {
  const what =
    isAdmin() && !permissions.includes('owner')
      ? "what everybody on the dashboard can read, not the owners' pages"
      : 'what you can read, but not your private notes';

  return permissions.length > 0
    ? `It also reads ${what}.`
    : `With nothing ticked, it only reads ${what}.`;
};

/**
 * What a new token may do: ticks for what its person may, and for an owner
 * one for everything. Talking to the orchestrator is left out, as no program
 * can do that with a token yet.
 *
 * @param {{ value: string[], onChange: (permissions: string[]) => void }} props
 * - The permissions ticked, and what to do with a change
 * @returns {Markup} The fieldset
 */
const AllowsField = ({ value, onChange }) => {
  const full = value.includes('owner');
  const offered = TOKEN_PERMISSIONS.filter(name =>
    name === 'owner'
      ? isAdmin()
      : name !== 'ask' && may(/** @type {Right} */ (name))
  );

  return html`<${Fieldset} legend="It may">
    ${offered.map(
      name =>
        html`<${CheckField}
          key=${name}
          label=${sentenceCase(PERMISSION_TEXT[name] ?? name)}
          checked=${full || value.includes(name)}
          disabled=${full && name !== 'owner'}
          onChange=${(/** @type {boolean} */ on) => onChange(on ? [...value, name] : value.filter(item => item !== name))}
          hint=${name === 'owner' ? 'Except what always needs your passkey: access for others, new tokens, Git accounts, landing, and approving new MCP servers and skills.' : undefined}
        />`
    )}
    <p class="muted small">
      ${readsText(value)} MCP clients follow this list and your current project
      permissions. They can never approve anything.
    </p>
  <//>`;
};

/**
 * Label, permissions and lifetime of a new token.
 *
 * @param
 * {{ draft: TokenDraft, set: (key: keyof TokenDraft) => (value: any) => void, onCancel: () => void }}
 * props - Field values, a setter factory, and the cancel handler
 * @returns {Markup} The fields and dialog buttons
 */
const TokenFields = ({ draft, set, onCancel }) =>
  html`<${TextField}
      label="What is it for?"
      value=${draft.label}
      onInput=${set('label')}
      required=${true}
      maxLength=${100}
      placeholder="home-assistant"
    />
    <${AllowsField} value=${draft.permissions} onChange=${set('permissions')} />
    <${SelectField}
      label="Ends after"
      value=${draft.days}
      onChange=${set('days')}
      options=${LIFETIMES}
      hint=${draft.days === 'never' ? 'Revoke it yourself once nothing uses it.' : 'You are told a week before.'}
    />
    <${DialogActions}
      onCancel=${onCancel}
      label="Create"
      disabled=${!draft.label.trim()}
    />`;

/**
 * Creates an API token, then shows it once.
 *
 * @param
 * {{ open: boolean, onClose: () => void, onCreated: () => Promise<void> }}
 * props - Whether the dialog is open, its close handler, and what to do after a
 * token was created
 * @returns {Markup} The dialog
 */
const CreateTokenDialog = ({ open, onClose, onCreated }) => {
  /** @type {TokenDraft} */
  const initial = { label: '', permissions: [], days: '90' };
  const edits = useDraftForm({
    key: 'token-create',
    serverValue: initial,
    fields: draftFields(initial),
  });
  const { values: draft, set } = edits;
  const [created, setCreated] = useState(/** @type {any} */ (null));
  /** Closes the dialog and forgets the shown token. */
  const close = () => {
    onClose();
    setCreated(null);
  };
  /** Creates the token, or closes once it is shown. */
  const submit = async () => {
    if (created) {
      close();

      return;
    }

    try {
      const result = await createWithDraft(edits, values =>
        api.post('/tokens', {
          label: values.label.trim(),
          permissions: values.permissions.includes('owner')
            ? ['owner']
            : values.permissions,
          ttlSec:
            values.days === 'never'
              ? null
              : Number(values.days) * SECONDS_PER_DAY,
        })
      );
      if (result) {
        setCreated(result);
        await onCreated();
      }
    } catch (error) {
      toastError(error);
    }
  };

  return html`<${Modal}
    open=${open}
    title=${created ? 'Token created' : 'Create a token'}
    onClose=${close}
    onSubmit=${submit}
  >
    ${
      created
        ? html`<${CreatedToken} token=${created.token} />`
        : html`<${TokenFields} draft=${draft} set=${set} onCancel=${onClose} />`
    }
  <//>`;
};

/**
 * Revokes a token after a confirmation.
 *
 * @param {any} token - The token
 * @returns {Promise<boolean>} False when the user backed out
 */
const revokeToken = async token => {
  const ok = await confirmAction({
    title: `Revoke token “${token.label}”?`,
    body: 'Anything using it loses access immediately.',
    confirmLabel: 'Revoke',
    danger: true,
  });
  if (ok) {
    await api.del(`/tokens/${encodeURIComponent(token.id)}`);
    toast('Token revoked.', 'ok');
  }

  return ok;
};

/** @param {boolean} all - Whether to list those that no longer work too
 * @param {string} [personId] - Whose own tokens, for a profile
 * @returns {{
 * tokens: Resource<{tokens: ApiToken[]}> & {replace: (value: {tokens:
 * ApiToken[]}) => void};
 * list: (ApiToken & {scope: string})[]
 * }} The token resource and entries visible under the current filter
 */
const useTokens = (all, personId) => {
  const tokens = useResource(
    signal =>
      all
        ? api.get('/tokens?all=1', { signal })
        : api.get('/tokens', { signal }),
    [all],
    { events: ['changed.token', 'changed.person'], intervalMs: 60_000 }
  );
  const list = /** @type {any[]} */ (tokens.data?.tokens ?? []).filter(
    token => (all || !expired(token)) && (!personId || isOwn(token, personId))
  );
  return { tokens, list };
};

/**
 * What stands above the list: its one filter, and how to make a token.
 *
 * @param {{ own: boolean, showRevoked: boolean, onShowRevoked: (on: boolean) => void, onCreate: () => void }}
 * props - Whether the list is one person's, the filter and what to do
 * @returns {Markup} The row
 */
const Toolbar = ({ own, showRevoked, onShowRevoked, onCreate }) =>
  html`<div class="row between">
    <${CheckField}
      label="Show revoked and expired tokens"
      checked=${showRevoked}
      onChange=${onShowRevoked}
    />
    <div class="row">
      ${
        own
          ? null
          : html`<${CliCommands}
              commands=${['vespiary tokens ls', 'vespiary tokens create --for alice --allow approve --label phone']}
            />`
      }
      <button type="button" class="primary" onClick=${onCreate}>
        <${Icon} name="plus" />Create token
      </button>
    </div>
  </div>`;

/**
 * API tokens: everybody's, or one person's own.
 *
 * @param {{ personId?: string }} [props] - Limit the profile to its own tokens
 * @returns {Markup} The panel
 */
export const TokensPanel = ({ personId } = {}) => {
  const [showRevoked, setShowRevoked] = useState(false);
  const { tokens, list } = useTokens(showRevoked, personId);
  const [open, setOpen] = useState(false);
  const { items, anchor, footer } = useRecords(list, '', tokens.loading);
  const names = useNames(
    list.map(token => (token.job ? null : scopeId(token.scope)))
  );

  /** @param {any} token - The token to revoke after a confirmation */
  const revoke = async token => {
    const revoked = await revokeToken(token);
    if (revoked) {
      await tokens.reload();
    }
  };

  return html`<div class="stack">
    <${Toolbar}
      own=${Boolean(personId)}
      showRevoked=${showRevoked}
      onShowRevoked=${setShowRevoked}
      onCreate=${() => setOpen(true)}
    />
    <${ErrorNotice} error=${tokens.error} retry=${tokens.reload} />
    <${Loaded}
      empty=${!tokens.loading && list.length === 0}
      fallback=${html`<${Card}><${Empty} title=${personId ? 'You have no tokens' : 'No API tokens yet'}>A token lets a program act as you, with only what you allow it.<//><//>`}
    >
      ${anchor}<${DataTable}
        busy=${tokens.loading}
        footer=${footer}
        class="card flush table-wrap people-table tokens-table"
        caption="API tokens"
        columns=${['Label', ...(personId ? [] : ['Whose']), 'Allows', 'Created', 'Last used', 'Ends', ACTIONS_COLUMN]}
      >
        ${items.map(token => html`<${TokenRow} token=${token} names=${names} own=${Boolean(personId)} onRevoke=${revoke} />`)}
      <//>
    <//>
    <${CreateTokenDialog}
      open=${open}
      onClose=${() => setOpen(false)}
      onCreated=${tokens.reload}
    />
  </div>`;
};

/**
 * Whether a token is a person's own, not one of the machines and MCP clients
 * they let in.
 *
 * @param {any} token - The token
 * @param {string} personId - The person
 * @returns {boolean} True when it is
 */
const isOwn = ({ person, scope, role }, personId) =>
  person?.id === personId && !scope && role !== 'node';
