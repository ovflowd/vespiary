import { useState } from 'preact/hooks';

import { ActionButton, SubmitButton } from '../../components/buttons.mjs';
import { Modal } from '../../components/dialog.mjs';
import { CheckField, SelectField } from '../../components/fields.mjs';
import {
  ACTIONS_COLUMN,
  Badge,
  Card,
  CliHint,
  DataTable,
  Empty,
  FormError,
  Loaded,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useDraft, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { choices } from './shared.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The name of an account or profile by id, with why it applies.
 *
 * @param {{ items: any[], id: string | null, from: string | null, name: (item: any) => string }}
 * props - The accounts or profiles, the chosen id, why, and its name
 * @returns {Markup} The cell
 */
const Chosen = ({ items, id, from, name }) => {
  const item = items.find(entry => entry.id === id);
  if (!item) {
    return html`<span class="muted">none</span>`;
  }

  return html`${name(item)}
    <div class="muted small">${from}</div>`;
};

/**
 * Sets a project's account, profile and gh/glab access.
 *
 * @param {{ row: any, data: any, onDone: () => void }} props - The project,
 * GET /git and the close handler
 * @returns {Markup} The form
 */
const MappingForm = ({ row, data, onDone }) => {
  const [draft, set] = useDraft({
    account: row.mapped && row.accountFrom === 'mapping' ? row.accountId : '',
    profile: row.mapped && row.profileFrom === 'mapping' ? row.profileId : '',
    tools: row.tools,
  });
  const submit = useSubmit(async () => {
    await api.put(`/git/mappings/${encodeURIComponent(row.projectId)}`, {
      account: draft.account || null,
      profile: draft.profile || null,
      tools: draft.tools,
    });
    onDone();
  });

  return html`<form class="stack" onSubmit=${submit.onSubmit}>
    <${SelectField}
      label="Account (clone and push)"
      value=${draft.account}
      onChange=${set('account')}
      options=${choices(data.accounts, account => `${account.label} (${account.host})`)}
    />
    <${SelectField}
      label="Profile (commit as)"
      value=${draft.profile}
      onChange=${set('profile')}
      options=${choices(data.profiles, profile => `${profile.name} <${profile.userEmail}>`)}
    />
    <${CheckField}
      label="Give jobs gh or glab"
      hint="With a token minted for this repository and the job only: needs a GitHub App account, or a GitLab token that can create project access tokens."
      checked=${draft.tools}
      onChange=${set('tools')}
    />
    <${FormError} message=${submit.error} />
    <div class="actions">
      <button type="button" onClick=${onDone}>Cancel</button>
      <${SubmitButton} busy=${submit.busy}>Save<//>
    </div>
  </form>`;
};

/**
 * Removes a project's mapping, so the defaults apply.
 *
 * @param {any} row - The project row
 * @returns {Promise<void>}
 */
const resetMapping = async row => {
  try {
    await api.del(`/git/mappings/${encodeURIComponent(row.projectId)}`);
    toast(`${row.project} uses the defaults again.`, 'ok');
  } catch (error) {
    toastError(error);
  }
};

/**
 * One project row.
 *
 * @param {{ row: any, data: any, onEdit: (row: any) => void }} props - The
 * project, GET /git and the edit handler
 * @returns {Markup} The row
 */
const ProjectRow = ({ row, data, onEdit }) =>
  html`<tr>
    <th scope="row">${row.project}</th>
    <td>
      ${row.repo ? `${row.repo.host}/${row.repo.path}` : html`<span class="muted">local folder</span>`}
    </td>
    <td>
      <${Chosen}
        items=${data.accounts}
        id=${row.accountId}
        from=${row.accountFrom}
        name=${(/** @type {any} */ account) => account.label}
      />
    </td>
    <td>
      <${Chosen}
        items=${data.profiles}
        id=${row.profileId}
        from=${row.profileFrom}
        name=${(/** @type {any} */ profile) => profile.name}
      />
    </td>
    <td>${row.tools ? html`<${Badge} tone="ok">gh/glab<//>` : null}</td>
    <td class="actions-cell">
      <div class="row-actions">
        <button type="button" class="small" onClick=${() => onEdit(row)}>
          Edit
        </button>
        ${row.mapped ? html`<${ActionButton} class="small" onClick=${() => resetMapping(row)}>Use defaults<//>` : null}
      </div>
    </td>
  </tr>`;

/**
 * Which account and profile each project's repository uses.
 *
 * @param {{ data: any, loading: boolean, reload: () => Promise<void> }} props
 * - GET /git, whether it loads, and a reload
 * @returns {Markup} The panel
 */
export const ProjectsPanel = ({ data, loading, reload }) => {
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  /** @type {any[]} */
  const rows = data?.projects ?? [];
  /** Closes the dialog and reloads. */
  const close = () => {
    setEditing(null);
    void reload();
  };

  return html`<div class="stack">
    <${Loaded}
      loading=${loading}
      empty=${rows.length === 0}
      fallback=${html`<${Card}><${Empty} title="No projects">Add a project first.<//><//>`}
    >
      <${DataTable}
        class="card flush table-wrap"
        caption="Repositories"
        columns=${['Project', 'Repository', 'Account', 'Profile', 'Tools', ACTIONS_COLUMN]}
      >
        ${rows.map(row => html`<${ProjectRow} row=${row} data=${data} onEdit=${setEditing} />`)}
      <//>
    <//>
    <${CliHint}
      cli="vespiary git map set web --account work --profile bot --tools"
    />
    <${Modal}
      open=${Boolean(editing)}
      title=${`Git for ${editing?.project ?? ''}`}
      onClose=${close}
    >
      ${editing ? html`<${MappingForm} row=${editing} data=${data} onDone=${close} />` : null}
    <//>
  </div>`;
};
