import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { Modal, useDialogSubmit } from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { Icon } from '../../components/icons.mjs';
import { ProjectLink } from '../../components/project-link.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import {
  ACTIONS_COLUMN,
  Card,
  DataTable,
  Empty,
  Loaded,
  SectionHeader,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useDraft } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import {
  accountFor,
  JobToolsBadge,
  JobToolsField,
  mappingDraft,
  toolsFor,
  withAccount,
} from './job-tools.mjs';
import { choices } from './shared.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Why an account or profile applies, as people read it. */
const FROM_TEXT = /** @type {Record<string, string>} */ ({
  mapping: 'chosen',
  'host-default': 'default for the host',
  default: 'default',
});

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
    <div class="muted small">${FROM_TEXT[from ?? ''] ?? from}</div>`;
};

/**
 * Sets a project's account, profile and gh/glab access. The gh/glab option
 * follows the account the jobs would clone with, and picking one that gives
 * them another CLI, or none, clears it.
 *
 * @param {{ row: any, data: any, onDone: () => void }} props - The project,
 * GET /git and the close handler
 * @returns {Markup} The form
 */
const MappingForm = ({ row, data, onDone }) => {
  const [draft, set, update] = useDraft(mappingDraft(row, data.accounts));
  const tools = toolsFor(
    accountFor(data.accounts, row.repo, draft.account),
    row.repo
  );
  /** @param {string} value - The account picked, '' for the host's default */
  const pickAccount = value =>
    update(current =>
      withAccount(current, value, { repo: row.repo, accounts: data.accounts })
    );
  const submit = useDialogSubmit(
    () =>
      api.put(`/git/mappings/${encodeURIComponent(row.projectId)}`, {
        account: draft.account || null,
        profile: draft.profile || null,
        tools: draft.tools,
      }),
    onDone
  );

  return html`<${SubmitForm} class="stack" submission=${submit}>
    <${SelectField}
      label="Account (clone and push)"
      value=${draft.account}
      onChange=${pickAccount}
      options=${choices(data.accounts, account => `${account.label} (${account.host})`)}
    />
    <${SelectField}
      label="Profile (commit as)"
      value=${draft.profile}
      onChange=${set('profile')}
      options=${choices(data.profiles, profile => `${profile.name} <${profile.userEmail}>`)}
    />
    <${JobToolsField}
      tools=${tools}
      checked=${draft.tools}
      onChange=${set('tools')}
    />
    <${FormFooter}
      busy=${submit.busy}
      error=${submit.error}
      onCancel=${onDone}
      label="Save"
    />
  <//>`;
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
    <th scope="row">
      <${ProjectLink}
        project=${{ id: row.projectId, name: row.project, sourceKind: row.repo ? 'git' : 'path', source: row.repo ? `https://${row.repo.host}/${row.repo.path}` : '' }}
      />
    </th>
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
    <td>
      <${JobToolsBadge} tools=${row.tools} jobTools=${row.jobTools} />
    </td>
    <${ActionsCell}>
      <button type="button" class="small" onClick=${() => onEdit(row)}>
        <${Icon} name="edit" />Edit
      </button>
      ${row.mapped ? html`<${ActionButton} class="small" onClick=${() => resetMapping(row)}>Use defaults<//>` : null}
    <//>
  </tr>`;

/**
 * Opens the import dialog on the Projects page, where repositories are
 * added. Only an owner may import.
 *
 * @returns {Markup} The link, or nothing
 */
const ImportLink = () =>
  isAdmin()
    ? html`<a class="button primary" href=${href('/projects?import=1')}
        ><${Icon} name="plus" />Import a project</a
      >`
    : null;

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
    <${SectionHeader}
      description="Which account and profile each project's repository uses."
    >
      <${CliCommands}
        commands=${['vespiary git map ls', 'vespiary git map set web --account work --profile bot']}
      />
      <${ImportLink} />
    <//>
    <${Loaded}
      loading=${loading}
      empty=${rows.length === 0}
      fallback=${html`<${Card}
        ><${Empty} title="No projects yet"
          ><p>
            Import a repository on the Projects page, then pick its account and
            profile here.
          </p>
          <div class="row"><${ImportLink} /></div><//
      ><//>`}
    >
      <${DataTable}
        card=${true}
        caption="Repositories"
        columns=${['Project', 'Repository', 'Account', 'Profile', 'Tools', ACTIONS_COLUMN]}
      >
        ${rows.map(row => html`<${ProjectRow} row=${row} data=${data} onEdit=${setEditing} />`)}
      <//>
    <//>
    <${Modal}
      open=${Boolean(editing)}
      title=${`Git for ${editing?.project ?? ''}`}
      onClose=${close}
    >
      ${editing ? html`<${MappingForm} key=${editing.projectId} row=${editing} data=${data} onDone=${close} />` : null}
    <//>
  </div>`;
};
