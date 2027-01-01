import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { Icon } from '../../components/icons.mjs';
import { Notice } from '../../components/notice.mjs';
import { ActionsCell, RowActions } from '../../components/row-actions.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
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
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { authState } from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';
import { accessText } from '../../lib/token-access.mjs';
import { useRecords } from '../../lib/use-pagination.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { PERMISSION_TEXT, useSwitches } from './allows-field.mjs';
import { ConvertDialog } from './convert-dialog.mjs';
import { CreateTokenDialog } from './create-token-dialog.mjs';
import { EditTokenDialog } from './edit-token-dialog.mjs';
import { scopeId, useNames } from './names.mjs';
import {
  HiddenOrigins,
  OtherHeldRequests,
  TokenActivity,
} from './token-origins.mjs';

/** @import { Resource, Markup } from '../../types.d.ts' */
/** @import { SwitchRow, TokenSwitches } from '../../lib/token-types.d.ts' */
/** @import { TokenUse } from './token-origins.mjs' */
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
 * createdBy?: string | null;
 * used?: TokenUse
 * }} ApiToken
 */

const NOBODY_HINT =
  'It no longer works. Make a new one for what uses it, and revoke this one.';

const CONVERT_HINT =
  'It no longer works. Convert it, or make a new one and revoke this one.';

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
 * @param {any} token - The token
 * @returns {boolean} Whether switches alone say what it may do
 */
const isNarrowed = ({ access, permissions }) =>
  Boolean(access) && !permissions?.includes('owner');

/**
 * What a token lets a program do.
 *
 * @param {any} token - The token
 * @param {SwitchRow[]} [rows] - The switches there are, for a narrowed one
 * @returns {string} In words
 */
export const allowsText = (token, rows) => {
  const { permissions, role, scope } = token;

  if (isNarrowed(token)) {
    return accessText(rows ?? [], token.access);
  }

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
    const hint = token.convertibleTo ? CONVERT_HINT : NOBODY_HINT;

    return html`<${Badge} tone="warn" detail=${hint}>Nobody<//>`;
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
 * What a token allows, with the way to convert an old one where an owner can.
 *
 * @param {{ token: any, rows?: SwitchRow[], onConvert?: (token: any) => void }} props
 * - The token, the switches there are and what converting it opens
 * @returns {Markup} The words and the button
 */
const Allows = ({ token, rows, onConvert }) =>
  html`${
    isNarrowed(token) && !rows
      ? html`<${SkeletonText} count=${1} />`
      : allowsText(token, rows)
  }${
    token.convertibleTo &&
    onConvert &&
    isAdmin() &&
    html` <button
      type="button"
      class="small"
      aria-label=${`Convert ${token.label}`}
      onClick=${() => onConvert(token)}
    >
      Convert
    </button>`
  }`;

/**
 * A person changes the switches of their own tokens, and not of one an MCP
 * client signed in for.
 *
 * @param {any} token - A listed token that still works
 * @returns {boolean} Whether they can be changed here
 */
const editable = ({ person, scope, switches }) =>
  Boolean(switches) &&
  !scope &&
  person?.id === authState.value?.user?.person?.id;

/**
 * What can be done with one token.
 *
 * @param {{ token: any, name: string, onRevoke: (token: any) => Promise<void>, onEdit?: (token: any) => void }} props
 * - The token, what to call it, and the edit and revoke actions
 * @returns {Markup} The buttons, or why there are none
 */
const Actions = ({ token, name, onRevoke, onEdit }) => {
  if (token.revoked || expired(token)) {
    return html`<${Badge}>${token.revoked ? 'Revoked' : 'Expired'}<//>`;
  }

  return html`<${RowActions}>
    ${
      onEdit &&
      editable(token) &&
      html`<${ActionButton}
        class="small icon"
        label=${`Edit ${name}`}
        opensDialog
        onClick=${() => onEdit(token)}
        ><${Icon} name="edit"
      /><//>`
    }
    <${ActionButton}
      class="small icon danger"
      label=${`Revoke ${name}`}
      onClick=${() => onRevoke(token)}
      ><${Icon} name="trash"
    /><//>
  <//>`;
};

/**
 * One token row, with buttons to change and revoke it while it works.
 *
 * @param {{ token: any, names: Map<string,string>, own?: boolean, rows?: SwitchRow[], onRevoke: (token: any) => Promise<void>, onEdit?: (token: any) => void, onConvert?: (token: any) => void, onAllowed?: () => unknown }} props - The
 * token, whether the list is one person's, the switches there are, and the
 * revoke, edit and convert actions
 * @returns {Markup} The table row
 */
export const TokenRow = ({
  token,
  names,
  own,
  rows,
  onRevoke,
  onEdit,
  onConvert,
  onAllowed,
}) => {
  const id = token.job || !token.scope ? null : scopeId(token.scope);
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
    <td class="small" data-label="Allows">
      <${Allows} token=${token} rows=${rows} onConvert=${onConvert} />
    </td>
    <td class="muted small" data-label="Created">
      <${Time} at=${token.createdAt} />
    </td>
    <td class="muted small" data-label="Last used">
      <${TokenActivity} token=${token} onAllowed=${onAllowed} />
    </td>
    <td class="muted small" data-label="Ends">
      ${token.expiresAt ? html`<${Time} at=${token.expiresAt} />` : 'never'}
    </td>
    <${ActionsCell} label="Actions">
      <${Actions}
        token=${token}
        name=${job?.title ?? token.label}
        onRevoke=${onRevoke}
        onEdit=${onEdit}
      />
    <//>
  </tr>`;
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
 * tokens: Resource<{tokens: ApiToken[], reportsUntil?: number}> &
 * {replace: (value: {tokens: ApiToken[]}) => void};
 * list: (ApiToken & {scope: string})[],
 * page: ReturnType<typeof useRecords<ApiToken>>,
 * other: ApiToken[]
 * }} The token resource, filtered list, current page and tokens outside it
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
  const listed = /** @type {any[]} */ (tokens.data?.tokens ?? []);
  const list = listed.filter(
    token => (all || !expired(token)) && (!personId || isOwn(token, personId))
  );
  const page = useRecords(list, '', tokens.loading);
  const visible = new Set(page.items);
  const other = listed.filter(
    token => !visible.has(token) && (!personId || token.person?.id === personId)
  );
  return { tokens, list, page, other };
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
              commands=${['vespiary tokens ls', 'vespiary tokens create --for alice --access jobs:read,approvals:write --label phone', 'vespiary tokens edit <id> --access jobs:read,queue:write']}
            />`
      }
      <button type="button" class="primary" onClick=${onCreate}>
        <${Icon} name="plus" />Create token
      </button>
    </div>
  </div>`;

/** @param {{ until?: number }} props - Until when the guard only reports
 * @returns {Markup | null} What an upgrade leaves open, nothing after it */
const Learning = ({ until }) =>
  until
    ? html`<${Notice} title="The token guard is learning addresses">
        <p>
          Until <${Time} at=${until} /> it only reports a sensitive action from
          an address it does not know yet, so a stolen token works until then.
          Revoke what you do not recognize.
        </p>
      <//>`
    : null;

/**
 * The dialog that changes one token, whichever is open.
 *
 * @param {{ converting: any, editing: any, switches: Resource<TokenSwitches>, onClose: () => void, onDone: () => Promise<void> }}
 * props - The token being converted or edited, the catalogue, how to close and
 * what to do once it changed
 * @returns {Markup} The dialog, if one is open
 */
const ChangeDialogs = ({ converting, editing, switches, onClose, onDone }) =>
  html`${
    converting &&
    html`<${ConvertDialog}
      key=${converting.id}
      token=${converting}
      switches=${switches}
      onClose=${onClose}
      onConverted=${onDone}
    />`
  }${
    editing &&
    html`<${EditTokenDialog}
      key=${editing.id}
      token=${editing}
      switches=${switches}
      onClose=${onClose}
      onSaved=${onDone}
    />`
  }`;

/**
 * The tokens in their table.
 *
 * @param {{ page: ReturnType<typeof useRecords<ApiToken>>, loading: boolean, own: boolean, rows?: SwitchRow[], onAllowed: () => unknown, onRevoke: (token: any) => Promise<void>, onEdit: (token: any) => void, onConvert: (token: any) => void }}
 * props - The tokens, whether the list is one person's, the switches there are
 * and what the rows can do
 * @returns {Markup} The table
 */
const TokenTable = ({ page, loading, own, rows, ...actions }) => {
  const { items, anchor, footer } = page;
  const names = useNames(
    items.map(token =>
      token.job || !token.scope ? null : scopeId(token.scope)
    )
  );

  return html`${anchor}<${DataTable}
      busy=${loading}
      footer=${footer}
      class="card flush table-wrap people-table tokens-table"
      caption="API tokens"
      columns=${['Label', ...(own ? [] : ['Whose']), 'Allows', 'Created', 'Last used', 'Ends', ACTIONS_COLUMN]}
    >
      ${items.map(
        token =>
          html`<${TokenRow}
            key=${token.id}
            ...${actions}
            token=${token}
            names=${names}
            own=${own}
            rows=${rows}
          />`
      )}
    <//>`;
};

/**
 * API tokens: everybody's, or one person's own.
 *
 * @param {{ personId?: string }} [props] - Limit the profile to its own tokens
 * @returns {Markup} The panel
 */
export const TokensPanel = ({ personId } = {}) => {
  const [showRevoked, setShowRevoked] = useState(false);
  const { tokens, list, page, other } = useTokens(showRevoked, personId);
  const [open, setOpen] = useState(false);
  const [converting, setConverting] = useState(/** @type {any} */ (null));
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  const switches = useSwitches();

  /** @param {any} token - The token to revoke after a confirmation */
  const revoke = async token => {
    const revoked = await revokeToken(token);
    if (revoked) {
      await tokens.reload();
    }
  };
  /** Closes whichever of the dialogs that change a token is open. */
  const done = () => {
    setConverting(null);
    setEditing(null);
  };

  return html`<div class="stack">
    <${Toolbar}
      own=${Boolean(personId)}
      showRevoked=${showRevoked}
      onShowRevoked=${setShowRevoked}
      onCreate=${() => setOpen(true)}
    />
    <${ErrorNotice} error=${tokens.error} retry=${tokens.reload} />
    <${OtherHeldRequests} list=${other} onAllowed=${tokens.reload} />
    <${Learning} until=${tokens.data?.reportsUntil} />
    <${ErrorNotice} error=${switches.error} retry=${switches.reload} />
    <${HiddenOrigins} list=${list} />
    <${Loaded}
      empty=${!tokens.loading && list.length === 0}
      fallback=${html`<${Card}><${Empty} title=${personId ? 'You have no tokens' : 'No API tokens yet'}>A token lets a program act as you, with only what you allow it.<//><//>`}
    >
      <${TokenTable}
        page=${page}
        onAllowed=${tokens.reload}
        loading=${tokens.loading}
        own=${Boolean(personId)}
        rows=${switches.data?.rows}
        onRevoke=${revoke}
        onEdit=${setEditing}
        onConvert=${setConverting}
      />
    <//>
    <${CreateTokenDialog}
      open=${open}
      switches=${switches}
      onClose=${() => setOpen(false)}
      onCreated=${tokens.reload}
    />
    <${ChangeDialogs}
      converting=${converting}
      editing=${editing}
      switches=${switches}
      onClose=${done}
      onDone=${tokens.reload}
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
