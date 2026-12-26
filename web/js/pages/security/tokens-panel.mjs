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
import { FormActions } from '../../components/fields/form-actions.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { Icon } from '../../components/icons.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { TokenLabel } from '../../components/token-label.mjs';
import { TruncatedText } from '../../components/truncated-text.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ACTIONS_COLUMN, DataTable } from '../../components/ui/data-table.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { Time } from '../../components/ui/time.mjs';
import { actorText } from '../../lib/actors.mjs';
import { api } from '../../lib/api.mjs';
import { TOKEN_ROLES } from '../../lib/constants.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import {
  createWithDraft,
  draftFields,
  useDraftForm,
} from '../../lib/use-draft-form.mjs';
import { useRecords } from '../../lib/use-pagination.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { scopeId, useNames } from './names.mjs';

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

const SECONDS_PER_HOUR = 3600;

const ROLE_HINTS = /** @type {Record<string, string>} */ ({
  admin: 'Full access, like a passkey session. Store it in a password manager.',
  orchestrator:
    'What the orchestrator agent can do: queue, reply, board, approvals.',
  agent:
    'What a worker can do: post requests, ask for approvals, report progress.',
  observer:
    'Read-only: status, queue, usage, metrics. For dashboards and Prometheus.',
  operator:
    "For a person's own MCP client: steer the queue and answer requests. Each destructive step needs confirmation. No access to settings, accounts or secrets.",
  node: 'For satellite nodes joining this one (vespiary init --join).',
});

const UNKNOWN_HINT =
  'Made before Vespiary recorded who creates tokens. Revoke it if nobody needs it.';

/**
 * Who made a token. Vespiary makes the scoped ones itself, and a machine may
 * depend on a `node` one, so only the others get the hint to revoke them.
 *
 * @param {{ token: any }} props - The token
 * @returns {Markup | null} The name, a badge when unknown, or nothing
 */
const TokenCreator = ({ token }) => {
  if (token.createdBy) {
    const by = `by ${actorText(token.createdBy)}`;

    return html`<${TruncatedText} text=${by}
      ><div class="truncate">${by}</div><//
    >`;
  }

  const unknown =
    token.createdBy === null &&
    !token.scope &&
    token.role !== 'node' &&
    !token.revoked;

  return unknown
    ? html`<div><${Badge} detail=${UNKNOWN_HINT}>Unknown<//></div>`
    : null;
};

/** @param {{expiresAt?:number|null}} token - Listed token
 * @returns {boolean} Whether it stopped working by itself */
const expired = ({ expiresAt }) =>
  typeof expiresAt === 'number' && expiresAt <= Date.now();

/**
 * One token row, with a revoke button unless it no longer works.
 *
 * @param {{ token: any, names: Map<string,string>, onRevoke: (token: any) => Promise<void> }} props - The
 * token and the revoke action
 * @returns {Markup} The table row
 */
export const TokenRow = ({ token, names, onRevoke }) => {
  const id = token.job ? null : scopeId(token.scope);
  const job = id ? { id, title: names.get(id) ?? 'Job' } : token.job;
  return html`<tr>
    <th data-label="Label" scope="row">
      <${TokenLabel} token=${{ ...token, job }} />
    </th>
    <td data-label="Role">
      <${Badge}
        plain=${true}
        tone=${token.role === 'admin' ? 'warn' : 'neutral'}
        >${sentenceCase(token.role)}<//
      >
    </td>
    <td class="muted small" data-label="Created">
      <${Time} at=${token.createdAt} />
      <${TokenCreator} token=${token} />
    </td>
    <td class="muted small" data-label="Last used">
      <${Time} at=${token.lastUsedAt} />
    </td>
    <td class="muted small" data-label="Expires">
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
      Use it as <code>Authorization: Bearer …</code>, or with the CLI:
      <code
        >VESPIARY_URL=${cliAddress(window.location.origin)} VESPIARY_TOKEN=…
        vespiary status</code
      >.
    </p>
    <${FormActions}>
      <button type="submit" class="primary">Done</button>
    <//>`;

/** @typedef {{ label: string, role: string, ttl: string }} TokenDraft */

/**
 * Label, role and lifetime of a new token.
 *
 * @param
 * {{ draft: TokenDraft, set: (key: keyof TokenDraft) => (value: string) => void, onCancel: () => void }}
 * props - Field values, a setter factory, and the cancel handler
 * @returns {Markup} The fields and dialog buttons
 */
const TokenFields = ({ draft, set, onCancel }) =>
  html`<${TextField}
      label="Label"
      value=${draft.label}
      onInput=${set('label')}
      required=${true}
      placeholder="grafana"
    />
    <${SelectField}
      label="Role"
      value=${draft.role}
      onChange=${set('role')}
      options=${TOKEN_ROLES.map(role => ({ value: role, label: sentenceCase(role) }))}
      hint=${ROLE_HINTS[draft.role]}
    />
    <${TextField}
      label="Expires after (hours)"
      type="number"
      value=${draft.ttl}
      onInput=${set('ttl')}
      placeholder="never"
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
  const initial = { label: '', role: 'observer', ttl: '' };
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
      const result = await createWithDraft(edits, values => {
        const hours = Number(values.ttl);
        return api.post('/tokens', {
          label: values.label.trim(),
          role: values.role,
          ...(hours > 0
            ? { ttlSec: Math.round(hours * SECONDS_PER_HOUR) }
            : {}),
        });
      });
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
    title=${created ? 'Token created' : 'Create an API token'}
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

/**
 * @param {boolean} all - Whether to list those that no longer work too
 * @returns {{
 * tokens: Resource<{tokens: ApiToken[]}> & {replace: (value: {tokens:
 * ApiToken[]}) => void};
 * list: (ApiToken & {scope: string})[]
 * }} The token resource and entries visible under the current filter
 */
const useTokens = all => {
  const tokens = useResource(
    signal =>
      all
        ? api.get('/tokens?all=1', { signal })
        : api.get('/tokens', { signal }),
    [all]
  );
  const list = /** @type {any[]} */ (tokens.data?.tokens ?? []).filter(
    token => all || !expired(token)
  );
  return { tokens, list };
};

/**
 * API tokens for scripts, MCP clients and other nodes.
 *
 * @returns {Markup} The panel
 */
export const TokensPanel = () => {
  const [showRevoked, setShowRevoked] = useState(false);
  const { tokens, list } = useTokens(showRevoked);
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
    <div class="row between">
      <${CheckField}
        label="Show revoked and expired tokens"
        checked=${showRevoked}
        onChange=${setShowRevoked}
      />
      <div class="row">
        <${CliCommands}
          commands=${['vespiary tokens ls', 'vespiary tokens create --role observer --label grafana']}
        />
        <button type="button" class="primary" onClick=${() => setOpen(true)}>
          <${Icon} name="plus" />Create token
        </button>
      </div>
    </div>
    <${ErrorNotice} error=${tokens.error} retry=${tokens.reload} />
    <${Loaded}
      empty=${!tokens.loading && list.length === 0}
      fallback=${html`<${Card}><${Empty} title="No API tokens yet">Tokens let scripts, MCP clients and other nodes reach this API.<//><//>`}
    >
      ${anchor}<${DataTable}
        busy=${tokens.loading}
        footer=${footer}
        class="card flush table-wrap people-table tokens-table"
        caption="API tokens"
        columns=${['Label', 'Role', 'Created', 'Last used', 'Expires', ACTIONS_COLUMN]}
      >
        ${items.map(token => html`<${TokenRow} token=${token} names=${names} onRevoke=${revoke} />`)}
      <//>
    <//>
    <${CreateTokenDialog}
      open=${open}
      onClose=${() => setOpen(false)}
      onCreated=${tokens.reload}
    />
  </div>`;
};
